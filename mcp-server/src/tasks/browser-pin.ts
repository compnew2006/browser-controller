/**
 * Pin a resuming session to the browser profile that owned a user-control
 * takeover, before its tab is re-read or any step continues.
 *
 * Tab ids are only unique inside one Chrome profile: after a daemon
 * restart a fresh session routes to the primary browser, and a numeric
 * tab id that exists there too would read — and then run the remaining
 * steps on — the wrong profile's page. The takeover record carries the
 * owning `browserId` (attached by the daemon from the sending
 * connection); selecting it through `browser_tabs {browser}` pins this
 * session to that profile and refuses (`NOT_CONNECTED`) when it is not
 * connected, before anything is read or marked finished.
 *
 * A legacy record with no `browserId` cannot name its profile. A manual
 * resume (`requireKnownBrowser`) then refuses while several browsers are
 * connected — unless the agent explicitly selected one first, which is
 * its assertion of which profile owns the tab — instead of guessing the
 * primary. With a single connected browser there is nothing to confuse.
 */
import { ERROR_CODES, formatError } from '../core/error-codes.js';
import { outcomeOf, rawResultOf, type ToolHost } from '../tools/types.js';
import { resultText } from './verify.js';
import type { TaskUserControl } from './types.js';

export async function pinHostToTakeoverBrowser(
  host: ToolHost,
  control: TaskUserControl,
  options: { requireKnownBrowser?: boolean; allowExplicitSelection?: boolean } = {},
): Promise<void> {
  if (control.browserId) {
    const result = outcomeOf(
      await host.callTool('browser_tabs', { action: 'list', browser: control.browserId }),
    );
    if (result.isError) {
      const error = new Error(
        `cannot resume on tab ${control.tabId}: its browser "${control.browserId}" could not be ` +
          `selected (${resultText(result)}) — reconnect that profile, then resume`,
      ) as Error & { result?: unknown };
      error.result = rawResultOf(result);
      throw error;
    }
    const raw = rawResultOf(result);
    const selected = raw && typeof raw.selectedBrowserId === 'string' ? raw.selectedBrowserId : undefined;
    if (selected !== undefined && selected !== control.browserId) {
      throw new Error(
        formatError(
          ERROR_CODES.NOT_CONNECTED,
          `cannot resume on tab ${control.tabId}: selecting its browser "${control.browserId}" ` +
            `landed on "${selected}" instead — refusing to read another profile's tab`,
        ),
      );
    }
    return;
  }
  if (!options.requireKnownBrowser) return;
  const result = outcomeOf(await host.callTool('browser_tabs', { action: 'profiles' }));
  if (result.isError) {
    throw new Error(
      `cannot resume on tab ${control.tabId}: the takeover record names no browser profile and ` +
        `the connected profiles could not be listed (${resultText(result)}) — refusing to guess`,
    );
  }
  const raw = rawResultOf(result);
  const browsers = raw && Array.isArray(raw.browsers) ? raw.browsers : undefined;
  if (!browsers) {
    throw new Error(
      formatError(
        ERROR_CODES.NOT_CONNECTED,
        `cannot resume on tab ${control.tabId}: the takeover record names no browser profile and ` +
          'the connected profiles could not be verified — refusing to guess which profile owns it',
      ),
    );
  }
  if (browsers.length <= 1) return;
  // An explicit selection (not the auto pin) is the agent asserting which
  // profile owns the tab; honour it. The auto pin is just the primary.
  const explicitlySelected =
    options.allowExplicitSelection === true &&
    raw !== undefined && typeof raw.selectedBrowserId === 'string' && raw.pinnedAuto !== true;
  if (explicitlySelected) return;
  throw new Error(
    formatError(
      ERROR_CODES.NOT_CONNECTED,
      `cannot resume on tab ${control.tabId}: the takeover record names no browser profile ` +
        `(it predates profile recording) and ${browsers.length} browsers are connected, so the ` +
        'tab id could belong to any of them — select the owning profile with ' +
        'browser_tabs {browser: "<browserId>"} first, then resume',
    ),
  );
}
