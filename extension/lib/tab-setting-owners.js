/**
 * Session-owned tab settings: browser_mock rules ('mock'), browser_emulate
 * overrides ('emulation') and browser_logs response bodies ('bodies') outlive
 * the call that set them. The session that set one last owns it: its release
 * (releaseSession) clears it, and a closed tab forgets it. Another session's
 * setting is never touched. Ownership is per tab and kind, so the last setter
 * wins. Extracted from lib/state.js (600-line boundary); state.js re-exports
 * the claim/owner/release names and drops a tab's claims from dropTabState.
 */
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

/** Forget every setting claim on a closed tab. */
export function dropTabSettingOwners(tabId) {
  settingOwners.delete(tabId);
}
