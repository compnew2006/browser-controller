/**
 * The per-minute tool-call budget: the number, the window, the refusal
 * message and the pattern that reads it back — in one place, so the daemon
 * that refuses and the batch that backs off cannot drift apart
 * (docs/lessons.md law 4: co-locate policy with the thing it describes).
 *
 * The budget bounds resources, not permissions. It exists so that a runaway
 * client — an infinite click/type loop — cannot peg the extension's per-tab
 * mutex and freeze the page: a refused call never reaches the extension, so
 * the page is left alone. The paired client is already trusted with the
 * browser's permissions (SECURITY.md); the limiter is not a trust boundary.
 */

/**
 * The default budget: 600 calls per window (≈10 calls/sec).
 *
 * 600 was measured, not guessed (spec 012, T083–T086): the 216-page sweep
 * costs 2314 calls. At the old 120/min the same sweep was refused 19 times
 * and took 19.3 min; at 600/min it ran with no refusal at all in 3.9 min.
 * 120/min was generous for ordinary agent use, but it cut into a real
 * workload. Set BC_RATE_LIMIT_PER_MIN=0 to disable the limiter.
 */
export const DEFAULT_RATE_LIMIT_PER_MIN = 600;

/**
 * The window the budget is spent in: a fixed 60 s, not a sliding one. Fixed
 * is cheaper, and a burst that straddles two windows is harmless for a local
 * dev tool. Because the window is fixed, a client that paces itself at
 * exactly the budget can still cross a boundary — the budget is a ceiling,
 * not a promise. Overridable with BC_RATE_LIMIT_WINDOW_MS (tests use a
 * short window so they need not wait a minute).
 */
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * The refusal, word for word. The daemon sends it with the registered
 * RATE_LIMITED code; the batch reads the seconds out of it with
 * {@link RATE_LIMITED_PATTERN} and waits that long before it retries a step.
 */
export function rateLimitMessage(perMin: number, retryInSec: number): string {
  return `Rate limit exceeded (${perMin} calls/min). Retry in ~${retryInSec}s.`;
}

/**
 * The same refusal, read back. Group 1 is the seconds to the window reset.
 */
export const RATE_LIMITED_PATTERN = /Rate limit exceeded.*Retry in ~(\d+)s/;
