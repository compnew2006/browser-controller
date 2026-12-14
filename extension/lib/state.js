/**
 * Per-tab state + concurrency instances (extracted from background.js —
 * architecture item: the 2000+ line service worker is now a set of focused ES
 * modules; this one owns ALL mutable cross-handler state so every other
 * module stays stateless-in-itself).
 *
 *   - network buffers are per-tab (capped PER_TAB_CAP). They remain in-memory
 *     debug aids: Chrome can recycle the worker at any moment, and the agent
 *     can always re-read after the page makes new requests. (Console messages
 *     are not buffered here: Chrome keeps them, see lib/browser-log.js.)
 *   - tabLocks, task input shields + fallbackByTab ARE durably persisted to chrome.storage.session
 *     (MV3 lifetime): a recycle used to silently drop lock ownership (an
 *     agent's exclusivity guarantee) and smart-selector fallbacks. session
 *     storage is wiped when the browser closes, which is exactly the right
 *     lifetime for both. See loadSessionState/persistSessionState.
 *   - A module that owns its own durable per-tab state (lib/user-control.js)
 *     registers a persisted section instead of being imported here: this file
 *     stores its opaque blob in the same payload and hands it back on load,
 *     so the dependency stays one-way (owner -> state) and acyclic.
 */
import { TabMutexMap, TabLockMap, TabControlMap } from './tab-concurrency.js';
import { unpinCdp } from './cdp-session.js';
import { TASK_ID_PATTERN } from './generated-contract.js';

export const PER_TAB_CAP = 200;
// Response cap for unbounded result tools (browser_evaluate). browser_text
// caps at maxLength (default 5000), but evaluate returned arbitrarily large
// payloads — JSON.stringify(document.body.innerHTML) came back in full.
export const MAX_RESULT_CHARS = 100_000;

/** @type {Map<number, Array<object>>} */
export const networkByTab = new Map();
/**
 * browser_logs bodies: tabId -> { bodies (lib/response-bodies.js),
 * unsubscribe (CDP events; null once stopped) }. In memory, like the buffers.
 * @type {Map<number, {bodies: object, unsubscribe: (() => void) | null}>}
 */
export const bodyCaptureByTab = new Map();
/**
 * browser_mock rules: tabId -> { rules, off, send }. off and send are set while the tab's Fetch
 * interception is attached (lib/cdp-session.js subscription). Owned by handlers/mock.js.
 * @type {Map<number, {rules: object[], off?: () => void, send?: Function}>}
 */
export const mockByTab = new Map();
/** CDP pin reason of a response-body capture (handlers/logs.js starts and pins it). */
export const BODY_CAPTURE_PIN = 'network-bodies';
/**
 * Smart-selector fallbacks (plan tasks 2–4). Map<tabId, Map<ref, fallback>>.
 * Populated at snapshot time; consumed by click/type when a ref no longer
 * resolves. Never sent to the agent — it keeps payloads token-cheap.
 * @type {Map<number, Map<string, object>>}
 */
export const fallbackByTab = new Map();
/**
 * The highest ref number each tab's documents have shown the agent (Map<tabId, n>). Refs are
 * per document, so a new document's counter starts above this (lib/page-dom.js
 * PAGE_DOM_INSTALL): a ref from an earlier page can never name an element of this one.
 * Kept across navigations (the next document needs it); dropped with the tab.
 */
export const refHighWaterByTab = new Map();
/** The counter base a new document of this tab starts from. */
export function refBaseFor(tabId) {
  return refHighWaterByTab.get(tabId) || 0;
}
/** Record the refs a page result showed (`highest`: their largest number); persisted when it moves up. */
export function noteRefsShown(tabId, highest) {
  if (!(highest > (refHighWaterByTab.get(tabId) || 0))) return;
  refHighWaterByTab.set(tabId, highest);
  persistSessionState();
}
/**
 * Tabs whose page stopped answering chrome.scripting (frozen main thread, a
 * giant document). Map<tabId, sinceMs>. While a tab is here every page call
 * first probes it with a short timeout and fails fast with TAB_WEDGED instead
 * of queueing behind executeScript calls that can never be aborted.
 * Cleared when the tab starts a new navigation or is closed.
 */
export const wedgedTabs = new Map();

// --- Per-tab mutex (task 2.1) + per-agent tab locks (task 2.2) ------------
// Pure, unit-tested primitives in lib/tab-concurrency.js.
export const tabMutex = new TabMutexMap();
export const windowCaptureMutex = new TabMutexMap();
/** sessionId -> agent name, recorded by the router on each call (names the owner in TAB_LOCKED). */
export const sessionAgentNames = new Map();
export const tabLocks = new TabLockMap({ nameOf: (sessionId) => sessionAgentNames.get(sessionId) });
// Which agent is acting on a tab (in-flight + a short linger). In-memory only:
// it is a live indicator for the popup, not a guarantee, so a worker recycle
// may drop it harmlessly. Not exclusive — see TabControlMap.
export const tabControl = new TabControlMap();
/** Task-scoped page shields that must survive service-worker suspension. Map<tabId, Map<sessionId+taskId, lease>>. */
export const taskLockShields = new Map();
const TASK_ID_RE = new RegExp(`^${TASK_ID_PATTERN}$`, 'u');

/**
 * Tabs replaced by another tab (Map<oldTabId, newTabId>): a frozen tab that browser_navigate
 * swapped out, or a tab Chrome replaced (discard, prerender). A tab id is never reused, so an
 * entry does not go stale. Kept to MAX_REPLACED_TABS entries; in memory, so a worker restart
 * forgets them and the old id then fails TAB_NOT_FOUND.
 */
const replacedTabs = new Map();
const MAX_REPLACED_TABS = 200;

/**
 * The tab that `tabId` was replaced by, following a chain (replaced twice: the last tab).
 * Undefined when the tab was never replaced.
 */
export function replacementOf(tabId) {
  let id = tabId;
  for (let hops = 0; replacedTabs.has(id) && hops < MAX_REPLACED_TABS; hops++) id = replacedTabs.get(id);
  return id === tabId ? undefined : id;
}

/**
 * A tab was replaced by a new one in the same place. The new tab takes over the old one's lock,
 * control and wedge mark, so the owning session keeps it and the popup does not list it as free.
 */
export function followReplacedTab(fromTabId, toTabId) {
  replacedTabs.set(fromTabId, toTabId);
  if (replacedTabs.size > MAX_REPLACED_TABS) replacedTabs.delete(replacedTabs.keys().next().value);
  wedgedTabs.delete(fromTabId);
  const grant = tabLocks.grantOf(fromTabId);
  // An unlock noted for the old tab follows it to the replacement, unless the
  // lock itself moves there (ownership continues; the release/lock pair below
  // would otherwise leave a spurious unlock note behind).
  const wasUnlocked = pendingRestoreContext?.unlockedTabIds.has(fromTabId);
  if (grant) {
    tabLocks.release(fromTabId);
    tabLocks.lock(toTabId, grant.sessionId, { agentName: grant.agentName, since: grant.since });
    pendingRestoreContext?.unlockedTabIds.delete(fromTabId);
  } else if (wasUnlocked && pendingRestoreContext) {
    notePendingRestore(pendingRestoreContext.unlockedTabIds, toTabId);
  }
  if (pendingRestoreContext) {
    if (pendingRestoreContext.replacedTabs.size >= MAX_PENDING_RESTORE_ENTRIES
      && !pendingRestoreContext.replacedTabs.has(fromTabId)) pendingRestoreContext.stale = true;
    else pendingRestoreContext.replacedTabs.set(fromTabId, toTabId);
  }
  tabControl.move(fromTabId, toTabId);
  notifyPersistedSections('moveTab', fromTabId, toTabId);
  persistSessionState();
}

// The daemon instance (hello.instanceId) this worker last adopted. Locks are
// only valid for the daemon that granted them; connection.js
// adoptDaemonInstance() compares against this and releases the stale ones.
let adoptedDaemonInstance = null;
export function getAdoptedDaemonInstance() {
  return adoptedDaemonInstance;
}
export function setAdoptedDaemonInstance(instanceId) {
  if (!sessionStateLoaded) liveInstanceAdopted = true;
  adoptedDaemonInstance = instanceId;
}

export function getTabBuffer(map, tabId) {
  let arr = map.get(tabId);
  if (!arr) {
    arr = [];
    map.set(tabId, arr);
  }
  return arr;
}

// --- Session-owned tab settings ---------------------------------------------
// browser_mock rules ('mock'), browser_emulate overrides ('emulation') and browser_logs
// response bodies ('bodies') outlive the call that set them. The session that set one last
// owns it: its release (releaseSession) clears it, and a closed tab forgets it. Another
// session's setting is never touched. Ownership is per tab and kind, so the last setter wins.
/** @type {Map<number, Map<string, string>>} tabId -> kind -> sessionId */
const settingOwners = new Map();

/** `sessionId` set `kind` on `tabId`. An anonymous caller (no session) clears the claim: nobody owns it. */
export function claimTabSetting(tabId, kind, sessionId) {
  let kinds = settingOwners.get(tabId);
  if (!kinds) {
    kinds = new Map();
    settingOwners.set(tabId, kinds);
  }
  if (sessionId) kinds.set(kind, sessionId);
  else kinds.delete(kind);
}

/** The session that owns `kind` on `tabId`, or undefined. */
export function tabSettingOwner(tabId, kind) {
  return settingOwners.get(tabId)?.get(kind);
}

/** Every session id that owns a tab setting. */
export function sessionSettingOwners() {
  const owners = new Set();
  for (const kinds of settingOwners.values()) for (const owner of kinds.values()) owners.add(owner);
  return owners;
}

/**
 * Take every setting `sessionId` owns, forgetting its claims. Returns [{tabId, kind}] for the
 * caller to clear. Synchronous, like TabLockMap.releaseByOwner.
 * @returns {Array<{tabId: number, kind: string}>}
 */
export function releaseSessionSettings(sessionId) {
  const released = [];
  if (!sessionId) return released;
  for (const [tabId, kinds] of settingOwners) {
    for (const [kind, owner] of kinds) {
      if (owner !== sessionId) continue;
      kinds.delete(kind);
      released.push({ tabId, kind });
    }
    if (!kinds.size) settingOwners.delete(tabId);
  }
  return released;
}

/**
 * Stop a tab's response-body capture: its listener, its bodies and its pin on the debugger
 * session (the session may then detach when idle).
 */
export function releaseBodyCapture(tabId) {
  bodyCaptureByTab.get(tabId)?.unsubscribe?.();
  bodyCaptureByTab.delete(tabId);
  unpinCdp(tabId, BODY_CAPTURE_PIN);
}

// --- MV3 session persistence (architecture item) ---------------------------

const SESSION_STATE_KEY = "bcSessionState";
/**
 * A worker woken by a tab event can run listeners before loadSessionState() has read
 * storage. Writing then would overwrite the stored locks with the empty in-memory state
 * (X3). Until the load completes, a persist is deferred and flushed right after the load,
 * and a tab closed meanwhile is not restored from storage.
 */
let sessionStateLoaded = false;
/** True once a storage read has failed and until one succeeds: locks are unknown, not empty (F4-3). */
let sessionStateLoadFailed = false;
let persistDeferred = false;
let loadRetryTimer = null;
const LOAD_RETRY_DELAYS_MS = [100, 300, 900, 2_700];
const BACKGROUND_RETRY_MS = 15_000;
/** @type {Set<number>} */
const closedBeforeLoad = new Set();

/**
 * Decisions made while the stored state was not (yet) read. A late load must merge with them,
 * never overwrite them: a daemon instance adopted on empty state stays adopted, and a lock
 * released meanwhile is not resurrected from storage. Cleared when a load is applied.
 */
let liveInstanceAdopted = false;
let locksClearedBeforeLoad = false;
/** @type {Set<string>} */
const sessionsReleasedBeforeLoad = new Set();
/** @type {Set<number>} */
const tabsUnlockedBeforeLoad = new Set();
/**
 * Restore context for section blobs whose owner has not registered yet (see
 * registerPersistedSection). Built at load from the pre-load decisions above,
 * then kept current — closed/replaced/unlocked/released — until every blob
 * is claimed, so a section registering late cannot resurrect state for a tab
 * or session that has since gone. Null when no blob is unclaimed.
 */
let pendingRestoreContext = null;
const MAX_PENDING_RESTORE_ENTRIES = 1_000;

/** Note one fact in the pending restore context; overflow fails closed (stale: restore nothing). */
function notePendingRestore(set, value) {
  if (!pendingRestoreContext || set.has(value)) return;
  if (set.size >= MAX_PENDING_RESTORE_ENTRIES) pendingRestoreContext.stale = true;
  else set.add(value);
}
{
  // Record releases that happen before the load, and keep the pending restore
  // context current after it. They go through the lock map's own methods
  // (router, popup, connection), so the record is made there instead of in every caller.
  const record = (name, onCall) => {
    const original = tabLocks[name].bind(tabLocks);
    tabLocks[name] = (...args) => {
      onCall(...args);
      return original(...args);
    };
  };
  record('releaseByOwner', (sessionId) => {
    if (!sessionStateLoaded) sessionsReleasedBeforeLoad.add(sessionId);
    if (pendingRestoreContext) notePendingRestore(pendingRestoreContext.releasedSessionIds, sessionId);
  });
  const noteUnlocked = (tabId) => {
    if (!sessionStateLoaded) tabsUnlockedBeforeLoad.add(tabId);
    if (pendingRestoreContext) notePendingRestore(pendingRestoreContext.unlockedTabIds, tabId);
  };
  record('unlock', noteUnlocked);
  record('release', noteUnlocked);
  record('unlockAll', () => {
    if (!sessionStateLoaded) locksClearedBeforeLoad = true;
    if (pendingRestoreContext) pendingRestoreContext.stale = true;
  });
  // Re-locking a tab re-owns it: an earlier unlock no longer bars its restore.
  record('lock', (tabId) => { pendingRestoreContext?.unlockedTabIds.delete(tabId); });
}

/**
 * Durable state owned by another module, stored as one opaque blob per key in
 * the session payload: { serialize(), restore(raw, context), moveTab?, dropTab? }.
 * The owner registers itself on import and calls persistSessionState() after
 * its own mutations; this file never imports the owner. A blob whose owner has
 * not registered yet (module not imported when the load ran) is kept verbatim
 * across persists and handed over the moment the owner registers, so an
 * import-order change cannot silently drop it. `context` tells restore what
 * was decided before the load finished and, for a late registration, since:
 * { closedTabIds, releasedSessionIds, unlockedTabIds, replacedTabs, stale } —
 * stale means the stored locks belonged to a previous daemon instance (or
 * were all cleared since), so session-owned records must not come back
 * either; replacedTabs maps a stored tabId to the tab that replaced it; a
 * tab in closedTabIds/unlockedTabIds or a session in releasedSessionIds no
 * longer owns anything the blob describes. The context is kept current
 * (bounded, failing closed to stale) until every blob is claimed.
 */
const persistedSections = new Map();
const storedSectionBlobs = new Map();
/** Payload keys this file owns; every other key is a registered section's blob. */
const OWN_STATE_KEYS = new Set(['locks', 'taskShields', 'daemonInstance', 'fallbacks', 'refHighWater']);

/** Once every stored blob has a registered owner, stop tracking restore facts. */
function clearPendingRestoreIfClaimed() {
  for (const key of storedSectionBlobs.keys()) {
    if (!persistedSections.has(key)) return;
  }
  pendingRestoreContext = null;
}

export function registerPersistedSection(key, section) {
  persistedSections.set(key, section);
  if (storedSectionBlobs.has(key) && pendingRestoreContext) {
    restorePersistedSection(key, storedSectionBlobs.get(key), pendingRestoreContext);
    // Restore may have filtered the blob; write the cleaned state back.
    persistSessionState();
  }
  clearPendingRestoreIfClaimed();
}

function restorePersistedSection(key, raw, context) {
  try {
    persistedSections.get(key)?.restore(raw, context);
  } catch (error) {
    console.warn(`[BrowserController] Restoring the saved ${key} state failed; starting without it:`, error?.message ?? error);
  }
}

/** Tell every registered section a tab moved or closed; one section's failure must not stop the rest. */
function notifyPersistedSections(hook, ...args) {
  for (const section of persistedSections.values()) {
    try { section[hook]?.(...args); } catch { /* the section owns its failure; tab lifecycle continues */ }
  }
}

/**
 * Persist lock ownership + smart-selector fallbacks to chrome.storage.session.
 * Called after every mutation (cheap: the payload is small). Failures are
 * swallowed — persistence is a best-effort durability upgrade, never a
 * correctness gate on the mutation itself.
 */
export function persistSessionState() {
  if (!sessionStateLoaded) {
    persistDeferred = true;
    return;
  }
  try {
    const fallbacks = {};
    for (const [tabId, map] of fallbackByTab) {
      fallbacks[tabId] = Object.fromEntries(map);
    }
    const sections = {};
    for (const [key, blob] of storedSectionBlobs) {
      if (!persistedSections.has(key)) sections[key] = blob;
    }
    for (const [key, section] of persistedSections) {
      try {
        sections[key] = section.serialize();
      } catch (error) {
        warnPersistFailure(error);
        if (storedSectionBlobs.has(key)) sections[key] = storedSectionBlobs.get(key);
      }
    }
    chrome.storage.session.set({
      [SESSION_STATE_KEY]: {
        locks: tabLocks.snapshot(),
        taskShields: [...taskLockShields].map(([tabId, leases]) => [tabId, [...leases.values()]]),
        daemonInstance: adoptedDaemonInstance,
        fallbacks,
        refHighWater: Object.fromEntries(refHighWaterByTab),
        ...sections,
      },
    }).catch(warnPersistFailure);
  } catch (error) { warnPersistFailure(error); }
}

/** A failed write is not fatal (the in-memory state still serves), but it must be visible (F4-3). */
function warnPersistFailure(error) {
  console.warn('[BrowserController] Persisting tab-lock state failed; a worker recycle may lose it:', error?.message ?? error);
}

/**
 * True while the stored locks could not be read. The router then refuses tool calls: with the
 * ownership unknown, serving them could ignore another agent's lock (F4-3).
 */
export function isSessionStateUnavailable() {
  return sessionStateLoadFailed;
}

/**
 * True once the stored session state (locks and every registered section,
 * user-control exclusions included) has been read and applied. Listeners
 * registered before the load finishes — webRequest capture above all — must
 * fail closed until this is true: their in-memory guards are empty, not
 * permissive, in that gap.
 */
export function isSessionStateLoaded() {
  return sessionStateLoaded;
}

let sessionStateLoadInFlight = null; // the one load concurrent callers join

/**
 * Restore locks + fallbacks after a service-worker recycle. Must complete
 * BEFORE the WS connect (so the shield sweep honors restored owners) and
 * before any tool call (so lock routing sees the real ownership).
 *
 * A failed storage read is retried with a bounded backoff (`retryDelaysMs`), then every
 * BACKGROUND_RETRY_MS. Until a read succeeds the state is not marked loaded: persisting stays
 * deferred (it would overwrite the stored locks with an empty map) and the state reports
 * itself unavailable.
 *
 * Concurrent calls join the in-flight load instead of re-applying stored
 * state over decisions made since; a call after it settles re-reads.
 */
export function loadSessionState(options = {}) {
  if (sessionStateLoadInFlight) return sessionStateLoadInFlight;
  const load = runLoadSessionState(options);
  sessionStateLoadInFlight = load;
  const clear = () => { if (sessionStateLoadInFlight === load) sessionStateLoadInFlight = null; };
  load.then(clear, clear);
  return load;
}

/**
 * Resolves true once the stored state is in memory, starting the load when
 * nothing has yet (a popup message can wake the worker before the boot
 * path reaches it) and joining one in flight. False when the read failed
 * and ownership is unknown: deciders must refuse, not act on the empty
 * recycle-window map that once let unlock-all drop a live takeover (I-1).
 */
export function whenSessionStateLoaded() {
  if (sessionStateLoaded) return Promise.resolve(true);
  return loadSessionState().then(() => sessionStateLoaded);
}

async function runLoadSessionState({ retryDelaysMs = LOAD_RETRY_DELAYS_MS } = {}) {
  if (loadRetryTimer) {
    clearTimeout(loadRetryTimer);
    loadRetryTimer = null;
  }
  let stored;
  for (let attempt = 0; ; attempt++) {
    try {
      stored = await chrome.storage.session.get(SESSION_STATE_KEY);
      break;
    } catch (error) {
      sessionStateLoadFailed = true;
      console.warn('[BrowserController] Reading the saved tab-lock state failed:', error?.message ?? error);
      if (attempt >= retryDelaysMs.length) {
        scheduleBackgroundLoad();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
  try {
    applyStoredState(stored?.[SESSION_STATE_KEY]);
  } catch { /* a corrupt payload — start empty, as before */ }
  sessionStateLoadFailed = false;
  sessionStateLoaded = true;
  closedBeforeLoad.clear();
  // A live decision changed what the stored state said: write the merged result back.
  // Section blobs too: restore may have filtered stored records (closed tab,
  // released session, stale daemon, corrupt entry), and the cleaned state
  // must replace the stored one or the next recycle resurrects them.
  if (liveInstanceAdopted || locksClearedBeforeLoad || sessionsReleasedBeforeLoad.size || tabsUnlockedBeforeLoad.size
    || storedSectionBlobs.size) {
    persistDeferred = true;
  }
  liveInstanceAdopted = false;
  locksClearedBeforeLoad = false;
  sessionsReleasedBeforeLoad.clear();
  tabsUnlockedBeforeLoad.clear();
  if (persistDeferred) {
    persistDeferred = false;
    persistSessionState();
  }
}

function scheduleBackgroundLoad() {
  loadRetryTimer = setTimeout(() => {
    loadRetryTimer = null;
    loadSessionState({ retryDelaysMs: [] });
  }, BACKGROUND_RETRY_MS);
  loadRetryTimer.unref?.();
}

function applyStoredState(state) {
  // Section blobs mirror the latest payload read: one a later payload no
  // longer carries must not be written back by the next persist.
  storedSectionBlobs.clear();
  if (!state || typeof state !== 'object') {
    pendingRestoreContext = null; // no blobs, nothing to restore late
    return;
  }
  // The live instance wins. When it differs from the stored one, the stored locks belong to the
  // old daemon: drop them, as adoptDaemonInstance() does on an instance change.
  const storedInstance = typeof state.daemonInstance === 'string' ? state.daemonInstance : null;
  if (!liveInstanceAdopted && storedInstance) adoptedDaemonInstance = storedInstance;
  const staleLocks = locksClearedBeforeLoad || (liveInstanceAdopted && storedInstance !== adoptedDaemonInstance);
  // Registered sections get their blob back with the pre-load decisions; blobs
  // with no registered owner yet are kept for registerPersistedSection, and
  // the context stays pending — kept current by the lifecycle hooks — until
  // they are claimed. A repeat load merges the facts already noted: a tab
  // closed or a session released since the first load stays gone.
  for (const [key, blob] of Object.entries(state)) {
    if (!OWN_STATE_KEYS.has(key)) storedSectionBlobs.set(key, blob);
  }
  const previous = pendingRestoreContext;
  pendingRestoreContext = {
    closedTabIds: new Set([...(previous?.closedTabIds ?? []), ...closedBeforeLoad]),
    releasedSessionIds: new Set([...(previous?.releasedSessionIds ?? []), ...sessionsReleasedBeforeLoad]),
    unlockedTabIds: new Set([...(previous?.unlockedTabIds ?? []), ...tabsUnlockedBeforeLoad]),
    replacedTabs: new Map(replacedTabs),
    stale: staleLocks || (previous?.stale ?? false),
  };
  for (const key of persistedSections.keys()) {
    if (storedSectionBlobs.has(key)) restorePersistedSection(key, storedSectionBlobs.get(key), pendingRestoreContext);
  }
  clearPendingRestoreIfClaimed();
  if (!staleLocks && Array.isArray(state.taskShields)) {
    for (const entry of state.taskShields) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [tabId, storedLeases] = entry;
      if (!Number.isInteger(tabId) || closedBeforeLoad.has(tabId) || !Array.isArray(storedLeases)) continue;
      const leases = new Map();
      for (const lease of storedLeases) {
        if (!lease || typeof lease.sessionId !== 'string' || !lease.sessionId
          || typeof lease.taskId !== 'string' || !TASK_ID_RE.test(lease.taskId)
          || sessionsReleasedBeforeLoad.has(lease.sessionId)) continue;
        leases.set(`${lease.sessionId}\u0000${lease.taskId}`, { sessionId: lease.sessionId, taskId: lease.taskId });
      }
      if (leases.size) taskLockShields.set(tabId, leases);
    }
  }
  if (Array.isArray(state.locks) && !staleLocks) {
    for (const { tabId, sessionId, agentName, since } of state.locks) {
      // The tab closed, or was unlocked or released, before its lock was read.
      if (closedBeforeLoad.has(tabId) || tabsUnlockedBeforeLoad.has(tabId)) continue;
      if (sessionsReleasedBeforeLoad.has(sessionId)) continue; // its session ended meanwhile
      // lock() refuses to steal: a stale entry for a tab another live session
      // re-locked is impossible here (we're the only instance), but the guard
      // costs nothing.
      try {
        tabLocks.lock(tabId, sessionId, { agentName: agentName ?? undefined, since: typeof since === 'number' ? since : undefined });
      } catch {}
    }
  }
  if (state.refHighWater && typeof state.refHighWater === "object") {
    for (const [tabId, n] of Object.entries(state.refHighWater)) {
      if (Number.isInteger(n) && n > 0 && !closedBeforeLoad.has(Number(tabId))) refHighWaterByTab.set(Number(tabId), n);
    }
  }
  if (state.fallbacks && typeof state.fallbacks === "object") {
    for (const [tabId, entries] of Object.entries(state.fallbacks)) {
      if (entries && typeof entries === "object" && !closedBeforeLoad.has(Number(tabId))) {
        fallbackByTab.set(Number(tabId), new Map(Object.entries(entries)));
      }
    }
  }
}

/** Invalidate document-bound refs without releasing the tab's durable lock. */
export function dropDocumentState(tabId) {
  wedgedTabs.delete(tabId);
  fallbackByTab.delete(tabId);
}

/**
 * Drop one tab's durable state (tab closed). Its mock rules go with it: the listener is
 * unsubscribed, so nothing keeps answering on a dead tab (X15).
 */
export function dropTabState(tabId) {
  wedgedTabs.delete(tabId);
  networkByTab.delete(tabId);
  bodyCaptureByTab.get(tabId)?.unsubscribe?.();
  bodyCaptureByTab.delete(tabId);
  fallbackByTab.delete(tabId);
  refHighWaterByTab.delete(tabId);
  const mock = mockByTab.get(tabId);
  mockByTab.delete(tabId);
  mock?.off?.();
  settingOwners.delete(tabId);
  tabLocks.release(tabId);
  tabControl.release(tabId);
  notifyPersistedSections('dropTab', tabId);
  if (pendingRestoreContext) notePendingRestore(pendingRestoreContext.closedTabIds, tabId);
  if (!sessionStateLoaded) closedBeforeLoad.add(tabId);
}
