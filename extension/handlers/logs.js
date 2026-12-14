/**
 * browser_logs: what a tab's page logged and what it requested, as lines.
 *   console  the page's console calls and uncaught errors (Runtime replay, lib/browser-log.js)
 *   network  the tab's requests (webRequest buffer, lib/network-capture.js), no debugger needed
 *   requestId  one request in full; bodies (CDP Network, opt-in) add the response body
 *
 * User control suspends observation (design 2026-12-14): body capture
 * neither fetches nor stores bodies from the human window and resumes after
 * Done (suspend, not teardown — starting/stopping it mid-window is refused),
 * the network buffer stores nothing from the window (events.js), and the
 * console replay withholds entries timestamped inside it, so the first
 * browser_logs after Done cannot read the human step back. The finished
 * windows persist in chrome.storage.session (lib/user-control.js), so the
 * exclusion also holds after a worker recycle; network entries are also
 * filtered at read time, so one stored by a pre-load capture race in an
 * older worker stays withheld.
 */
import { resolveTab } from '../lib/page-exec.js';
import { networkByTab, bodyCaptureByTab, getTabBuffer, isSessionStateLoaded, whenSessionStateLoaded, PER_TAB_CAP, BODY_CAPTURE_PIN } from '../lib/state.js';
import { withCdp, subscribeCdpEvents, pinCdp, unpinCdp, isCdpPinned } from '../lib/cdp-session.js';
import { collectPageConsole } from '../lib/browser-log.js';
import { listView } from '../lib/network-capture.js';
import { createBodyCapture, MAX_BODIES } from '../lib/response-bodies.js';
import { observationExclusionSince, userControlFor, wasUserControlledAt } from '../lib/user-control.js';
import { assertNotUserControlled } from '../lib/user-control-gate.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** The latest console entries the filters look through (Chrome keeps more). */
const CONSOLE_SCAN = 200;
const URL_MAX = 120;
const STACK_LINES = 3;
const STACK_LINE_MAX = 160;
const ERROR_LEVELS = new Set(['error']);
const TYPE_NAMES = { xmlhttprequest: 'xhr', main_frame: 'document', sub_frame: 'frame' };
const FRAME = /^\s*at\s/;

const REQUEST_ID = /^r?\d+$/;

function checkParams({ kind, filter, limit, clear, bodies, requestId, since, all }) {
  if (kind !== undefined && kind !== 'console' && kind !== 'network') throw new Error('INVALID_ARGUMENT: kind must be "console" or "network"');
  if (filter !== undefined && typeof filter !== 'string') throw new Error('INVALID_ARGUMENT: filter must be a string');
  if (limit !== undefined && limit !== null && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT)) {
    throw new Error(`INVALID_ARGUMENT: limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  if (bodies !== undefined && typeof bodies !== 'boolean') throw new Error('INVALID_ARGUMENT: bodies must be true or false');
  if (all !== undefined && typeof all !== 'boolean') throw new Error('INVALID_ARGUMENT: all must be true or false');
  if (since !== undefined && !(typeof since === 'string' && REQUEST_ID.test(since))) {
    throw new Error('INVALID_ARGUMENT: since is a request id from an earlier list, e.g. "r123"');
  }
  if (requestId != null) {
    if (kind === 'console') throw new Error('INVALID_ARGUMENT: requestId reads one network request: leave kind out or use "network"');
    if (clear) throw new Error('INVALID_ARGUMENT: clear cannot be combined with requestId');
    if (since !== undefined || all !== undefined) throw new Error('INVALID_ARGUMENT: requestId reads one request: since and all do not apply');
  } else if (kind === 'console') {
    // The console replay is the current document's already: there is nothing older to widen to.
    const misplaced = ['bodies', 'since', 'all'].find((name) => ({ bodies, since, all })[name] !== undefined);
    if (misplaced) throw new Error(`INVALID_ARGUMENT: ${misplaced} applies to network requests: leave kind out or use "network"`);
  }
}

/** Run fn(send) on the tab's debugger; an attach failure is DEBUGGER_UNAVAILABLE (errors from fn pass through). */
async function withDebugger(tabId, fn) {
  let attached = false;
  try {
    return await withCdp(tabId, (send) => { attached = true; return fn(send); });
  } catch (err) {
    if (attached || err?.code === 'USER_IN_CONTROL') throw err;
    throw new Error(`DEBUGGER_UNAVAILABLE: cannot attach the debugger to tab ${tabId} (${err?.message || err}).`, { cause: err });
  }
}

/** Is the tab's body capture still running? Its session detaching (banner closed) ends it. */
function bodyCaptureActive(tabId) {
  const cap = bodyCaptureByTab.get(tabId);
  if (!cap?.unsubscribe) return false;
  if (isCdpPinned(tabId, BODY_CAPTURE_PIN)) return true;
  cap.unsubscribe();
  cap.unsubscribe = null;
  return false;
}

/**
 * Network domain on the tab's debugger session, bodies read as responses finish, session
 * pinned so it is not idle-detached. Network.disable is never sent on stop: browser_emulate's
 * throttling shares the domain.
 */
async function startBodyCapture(tabId) {
  if (bodyCaptureActive(tabId)) return;
  await withDebugger(tabId, async (send) => {
    let cap = bodyCaptureByTab.get(tabId);
    if (!cap) {
      cap = {
        bodies: createBodyCapture({
          getBody: (requestId) => send('Network.getResponseBody', { requestId }),
          suspended: () => !!userControlFor(tabId),
          excludedAt: (timestamp) => wasUserControlledAt(tabId, timestamp),
          loaded: isSessionStateLoaded,
        }),
        unsubscribe: null,
      };
      bodyCaptureByTab.set(tabId, cap);
    }
    cap.unsubscribe = subscribeCdpEvents(tabId, (method, p) => {
      if (method.startsWith('Network.')) cap.bodies.onEvent(method, p);
    });
    try {
      await send('Network.enable', {});
      // A zombie setup gated on Network.enable while the user took control
      // must not leave a live (unclaimed) capture behind the freeze.
      assertNotUserControlled(tabId);
    } catch (err) {
      cap.unsubscribe();
      cap.unsubscribe = null;
      throw err;
    }
    pinCdp(tabId, BODY_CAPTURE_PIN);
  });
}

function stopBodyCapture(tabId) {
  const cap = bodyCaptureByTab.get(tabId);
  if (cap?.unsubscribe) {
    cap.unsubscribe();
    cap.unsubscribe = null;
  }
  unpinCdp(tabId, BODY_CAPTURE_PIN);
}

const captureState = (tabId) => ({ active: bodyCaptureActive(tabId), bodies: bodyCaptureByTab.get(tabId)?.bodies.size ?? 0 });

// --- console lines -----------------------------------------------------------

const clock = (ts) => new Date(ts).toTimeString().slice(0, 8);

/** `error 12:01:02 message (src:line)`, then continuation lines and, for errors, up to STACK_LINES frames. */
function consoleLines(m) {
  const [first, ...rest] = String(m.text).split('\n');
  const time = typeof m.timestamp === 'number' ? ` ${clock(m.timestamp)}` : '';
  const where = m.source ? ` (${m.source})` : '';
  const lines = [`${m.level}${time} ${first}${where}`];
  const more = rest.filter((l) => l.trim());
  if (m.level !== 'error') return [...lines, ...more.map((l) => `    ${l.trim()}`)];
  const frames = m.stack?.length ? m.stack : more.filter((l) => FRAME.test(l));
  lines.push(...more.filter((l) => !FRAME.test(l)).map((l) => `    ${l.trim()}`));
  lines.push(...frames.slice(0, STACK_LINES).map((f) => `  ${f.trim().slice(0, STACK_LINE_MAX)}`));
  return lines;
}

// --- network lines ----------------------------------------------------------

const errorName = (error) => String(error).replace(/^net::/, '');
const typeName = (type) => TYPE_NAMES[type] || type || 'other';
const shortUrl = (url) => (url.length > URL_MAX ? `${url.slice(0, URL_MAX - 1)}…` : url);

/** Response size from its Content-Length header (decimal kB, as Chrome's network panel shows). */
function sizeOf(entry) {
  const header = entry.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-length');
  const n = Number(header?.value);
  if (!header || !Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${n}B`;
  return n < 1_000_000 ? `${(n / 1000).toFixed(1)}kB` : `${(n / 1_000_000).toFixed(1)}MB`;
}

/** `r17 GET 200 xhr 1.2kB 120ms https://…`: failed requests show their error instead of the status. */
function networkLine(r) {
  const outcome = r.error ? errorName(r.error) : (r.status ?? '-');
  const parts = [`r${r.id}`, r.method || 'GET', outcome, typeName(r.type)];
  const size = sizeOf(r);
  if (size) parts.push(size);
  if (typeof r.durationMs === 'number') parts.push(`${r.durationMs}ms`);
  parts.push(shortUrl(String(r.url)));
  return parts.join(' ');
}

const isFailed = (r) => !!r.error || (typeof r.status === 'number' && r.status >= 400);

/** When a request started (its entry is stored when it ends); an entry without a time counts as the newest. */
const startOf = (r) => (typeof r.timestamp === 'number' ? r.timestamp - (typeof r.durationMs === 'number' ? r.durationMs : 0) : Infinity);

/**
 * Where the current page's requests begin in a tab's buffer: the start of its last document
 * request (type main_frame), or -Infinity when the buffer holds none (cleared, or evicted).
 * A request that started before it belongs to an earlier page, even when it ended later.
 */
function pageStartOf(buf) {
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i].type !== 'main_frame') continue;
    const start = startOf(buf[i]);
    return Number.isFinite(start) ? start : -Infinity;
  }
  return -Infinity;
}

/**
 * The entries after request `since` (an id from an earlier list): later in the buffer, which is
 * in the order requests ended. An id no longer kept falls back to the ids that came after it.
 */
function afterRequest(buf, since) {
  const id = since.replace(/^r/, '');
  const at = buf.findIndex((r) => r.id === id);
  return at === -1 ? buf.filter((r) => Number(r.id) > Number(id)) : buf.slice(at + 1);
}

// --- one request in full ----------------------------------------------------

const headerLine = (h) => `  ${h.name}: ${h.value}`;

function payloadLine(p) {
  if (p.kind === 'form') {
    const pairs = Object.entries(p.fields).flatMap(([key, values]) => values.map((v) => `${key}=${v}`));
    return `payload (form): ${pairs.join('&')}`;
  }
  if (p.kind === 'raw') {
    const files = p.files ? `, ${p.files} file part(s) not read` : '';
    return `payload (${p.size} bytes${p.truncated ? ', preview cut' : ''}${files}): ${p.preview}`;
  }
  if (p.kind === 'binary') return `payload: binary, ${p.size} bytes (not shown)`;
  return `payload: ${p.files} file part(s), not read`;
}

function bodyLines(b) {
  if (b.unavailable) return [`response body: ${b.unavailable}`];
  if (b.tooLarge) return ['response body: over 5 MB, not read'];
  if (b.binary) return [`response body: binary, ${b.length} bytes (not shown)`];
  if (b.error) return [`response body: unavailable (${b.error})`];
  if (b.text === undefined) return ['response body: none'];
  const shown = b.truncated ? ` of ${b.length}` : '';
  const redacted = b.redacted ? ', secrets redacted' : '';
  return [`response body (${b.text.length}${shown} chars${redacted}):`, b.text];
}

/** The body of a captured request, or why there is none. */
function responseBodyOf(capture, entry) {
  const body = capture?.bodies.find(entry);
  if (body) return body;
  if (!capture) return { unavailable: 'capture is off: call browser_logs with bodies:true, then repeat the request' };
  return { unavailable: `not captured: only document, xhr and fetch responses that start while capture is on are kept (the newest ${MAX_BODIES})` };
}

/**
 * May this buffered entry be shown? Read-time backstop for the capture
 * guards: an entry that started or completed inside a user-control window,
 * or whose start cannot be established (no duration) and which completed
 * after a window had begun, is withheld — however it reached the buffer.
 */
function entryExcluded(tabId, r) {
  if (wasUserControlledAt(tabId, startOf(r)) || wasUserControlledAt(tabId, r.timestamp)) return true;
  if (typeof r.durationMs === 'number' || !Number.isFinite(r.timestamp)) return false;
  const since = observationExclusionSince(tabId);
  return since !== null && r.timestamp >= since;
}

async function requestDetail(tabId, requestId, bodies) {
  const id = String(requestId).replace(/^r/, '');
  const hit = [...getTabBuffer(networkByTab, tabId)].reverse().find((r) => r.id === id && !entryExcluded(tabId, r));
  if (!hit) throw new Error(`NOT_FOUND: request ${requestId} (only the latest ${PER_TAB_CAP} requests of a tab are kept; list them first)`);
  if (bodies === true) await startBodyCapture(tabId);
  const capture = bodyCaptureByTab.get(tabId);
  const responseBody = hit.error ? undefined : responseBodyOf(capture, hit);
  const request = { ...hit, ...(responseBody ? { responseBody } : {}) };
  const lines = [`r${hit.id} ${hit.method || 'GET'} ${hit.url}`];
  lines.push(hit.error ? `error: ${errorName(hit.error)}` : `status: ${hit.status ?? '-'}`);
  lines.push(`type: ${typeName(hit.type)}`);
  if (typeof hit.durationMs === 'number') lines.push(`timing: ${hit.durationMs}ms`);
  if (hit.requestHeaders?.length) lines.push('request headers:', ...hit.requestHeaders.map(headerLine));
  if (hit.responseHeaders?.length) lines.push('response headers:', ...hit.responseHeaders.map(headerLine));
  if (hit.requestBody) lines.push(payloadLine(hit.requestBody));
  if (responseBody) lines.push(...bodyLines(responseBody));
  const state = capture || bodies !== undefined ? { bodyCapture: captureState(tabId) } : {};
  return { success: true, text: lines.join('\n'), request, ...state };
}

// --- the handler ------------------------------------------------------------

/**
 * One section: `console (N):` with N entries, then its lines, then a note when the limit cut
 * older ones and one for the matching requests of earlier pages (`earlier`, network only).
 */
function section(name, rows, hidden, limit, earlier = 0) {
  const lines = rows.flat();
  const note = hidden > 0 ? [`… ${hidden} older not shown (limit ${limit}; raise limit or narrow with filter)`] : [];
  const past = earlier > 0 ? [`… ${earlier} from earlier pages not shown (all: true lists them)`] : [];
  return [`${name} (${rows.length}):`, ...lines, ...note, ...past];
}

export async function handleLogs(params = {}) {
  const { tabId, kind, filter = '', errors = false, clear = false, requestId, bodies, since, all } = params;
  const limit = params.limit ?? DEFAULT_LIMIT;
  checkParams({ kind, filter, limit, clear, bodies, requestId, since, all });
  // Exclusions must be restored before anything is read or captured: in the
  // pre-load gap the guards are empty, not permissive. A failed read refuses
  // like the router does, rather than serving unfiltered observation.
  if (!await whenSessionStateLoaded()) {
    throw new Error('STATE_UNAVAILABLE: the saved tab-lock state could not be read yet, so tab ownership is unknown. Retry in a few seconds.');
  }
  await resolveTab(tabId);
  // Reading, starting, and stopping capture are agent acts on the tab; the
  // router gate refuses new calls, this stops a zombie's later steps.
  assertNotUserControlled(tabId);
  if (requestId != null) return requestDetail(tabId, requestId, bodies);

  if (bodies === true) await startBodyCapture(tabId);
  else if (bodies === false) stopBodyCapture(tabId);

  const needle = filter.toLowerCase();
  const want = { console: !kind || kind === 'console', network: !kind || kind === 'network' };
  const sections = [];
  const out = {};

  if (want.console) {
    const all = await withDebugger(tabId, (send) => collectPageConsole(
      send,
      (fn) => subscribeCdpEvents(tabId, fn),
      { clear, levels: errors ? ERROR_LEVELS : null, max: CONSOLE_SCAN },
    ));
    const matched = all
      .filter((m) => !wasUserControlledAt(tabId, m.timestamp))
      .filter((m) => !needle || m.text.toLowerCase().includes(needle));
    const picked = matched.slice(-limit);
    sections.push(section('console', picked.map((m) => consoleLines(m)), matched.length - picked.length, limit));
    out.messages = picked;
  }

  if (want.network) {
    const capture = bodyCaptureByTab.get(tabId);
    // The current page by default: the agent already holds what earlier reads returned.
    const buf = getTabBuffer(networkByTab, tabId);
    const pageStart = all === true ? -Infinity : pageStartOf(buf);
    const fits = (r) => (!needle || String(r.url).toLowerCase().includes(needle)) && (!errors || isFailed(r));
    const candidates = (since === undefined ? [...buf] : afterRequest(buf, since))
      .filter((r) => !entryExcluded(tabId, r))
      .filter(fits);
    const matched = candidates.filter((r) => startOf(r) >= pageStart);
    const picked = matched.slice(-limit);
    sections.push(section('network', picked.map((r) => [networkLine(r)]), matched.length - picked.length, limit, candidates.length - matched.length));
    out.requests = picked.map((r) => {
      const hasBody = capture?.bodies.size ? capture.bodies.find(r)?.text !== undefined : false;
      return { ...listView(r, { fullUrls: true }), ...(hasBody ? { hasBody: true } : {}) };
    });
    if (clear) {
      networkByTab.set(tabId, []);
      bodyCaptureByTab.get(tabId)?.bodies.clear();
    }
  }

  const notes = [];
  if (bodies === true) notes.push(`response bodies: capture on for tab ${tabId}. Repeat the request, then read its body: browser_logs { tabId, requestId }.`);
  else if (bodies === false) notes.push(`response bodies: capture off for tab ${tabId}.`);
  const state = bodies !== undefined || bodyCaptureByTab.has(tabId) ? { bodyCapture: captureState(tabId) } : {};
  return { success: true, text: [...sections.flat(), ...notes].join('\n'), ...out, ...state };
}
