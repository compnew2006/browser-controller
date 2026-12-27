/**
 * Why the last input-shield install on a tab failed, in Chrome's own words.
 * The mouse-movement lock fails closed, so this reason is the only diagnosis
 * the caller gets; swallowing it left a bare MOUSE_MOVEMENT_LOCK_UNAVAILABLE
 * with no cause and no remedy (field report: a profile with the lock on
 * refused every command, another profile with it off worked).
 */
const failures = new Map();

export function noteShieldFailure(tabId, reason) {
  failures.set(tabId, String(reason || 'unknown error'));
}

export function clearShieldFailure(tabId) {
  failures.delete(tabId);
}

export function shieldInstallFailure(tabId, aliasId = null) {
  return failures.get(tabId) ?? (aliasId != null ? failures.get(aliasId) : null) ?? null;
}

const FIXES = 'The mouse-movement lock is on in this Chrome profile and refuses to run unshielded. '
  + 'Fix: reload the Browser Controller extension in this profile (chrome://extensions), '
  + 'grant it site access if Chrome withheld it, use a regular web tab (protected pages such as chrome:// or the Web Store cannot take a shield), '
  + 'or turn the mouse-movement lock off in the extension settings.';

/** The fail-closed refusal, with the recorded cause and the actionable fixes. */
export function shieldUnavailableMessage(tabId, what = 'the input shield', consequence = 'the tool action was not sent', aliasId = null) {
  const reason = shieldInstallFailure(tabId, aliasId);
  return `MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not install ${what}`
    + (reason ? ` (${reason})` : '')
    + `, so ${consequence}. ${FIXES}`;
}

/** Same refusal when the caller already knows the cause (timeout, wedged, dialog). */
export function shieldRefusalMessage(reason) {
  return `MOUSE_MOVEMENT_LOCK_UNAVAILABLE: could not install the input shield (${reason}), so the tool action was not sent. ${FIXES}`;
}
