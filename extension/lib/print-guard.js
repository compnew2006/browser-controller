/**
 * Print guard: a native print dialog blocks the page, so a click that prints
 * wedges the tab until a human dismisses it — and nothing reports it: the CDP
 * protocol has no print event at all (`Page.printRequested` does not exist), so
 * the renderer simply stops answering.
 *
 * The guard runs in the page's own world (world: 'MAIN'), where the page's own
 * `window.print` and `document.execCommand` live: it replaces them with a
 * recorder that returns without opening the dialog, while every other
 * `execCommand` still reaches the page. It stays for the document: once the
 * agent has driven a page, printing in it is a recorded request, not a native
 * window — the trade-off the plan takes on purpose, and the only one that
 * keeps a late print (a handler that schedules it) from wedging the tab.
 *
 * The request travels back to the extension through an attribute on the root
 * element: the guard lives in the page's world and the extension reads it in
 * its isolated world, and the DOM is the one thing both worlds share. Every
 * frame is guarded and read: the extension clicks inside same-origin frames,
 * and a frame's `window.print` is a different global than the top frame's.
 */
import { safeExec, safeExecAll } from './page-exec.js';

/** Where a recorded print request waits for the extension to read it. */
export const PRINT_FLAG_ATTR = 'data-bc-print';

/** The requests a guard can record. Nothing else is ever reported. */
const PRINT_SOURCES = ['window.print', 'execCommand:print', 'execCommand:printpreview', 'execCommand:saveas'];

/**
 * How long the guard's own page calls may take. They sit on the gesture's
 * critical path, so a frozen tab must not spend the page budget twice over:
 * a call that runs out marks the tab wedged (as every page call does) and the
 * gesture then fails on its own input budget.
 */
const GUARD_TIMEOUT_MS = 3_000;

/**
 * The page-side guard. It runs in the page's own world, so the page's own
 * `window.print` and `document.execCommand` are the ones it replaces. Calling it
 * again only re-checks the document: the overrides are installed once.
 *
 * It is injected by its source text (chrome.scripting.executeScript), so it
 * must read nothing from this module: the page's world has no such binding,
 * and a reference to one throws where the page calls the command.
 */
export function installPrintGuardInPage(flagAttr) {
  const root = document?.documentElement;
  if (!root) return { installed: false };
  // The commands that open a native print dialog.
  const printCommands = /^(print|printpreview|saveas)$/i;
  const record = (source) => {
    try {
      const seen = (root.getAttribute(flagAttr) || '').split(',').filter(Boolean);
      seen.push(source);
      // A page that prints in a loop must not grow the attribute without end.
      root.setAttribute(flagAttr, seen.slice(-8).join(','));
    } catch { /* a root that cannot hold the flag has nothing to report */ }
  };
  if (!globalThis.__bcPrintGuard) {
    const nativeExec = typeof document.execCommand === 'function' ? document.execCommand : null;
    // A marker, not the natives: the page must not reach the original print
    // through its own global, or one line of page script opens the dialog.
    globalThis.__bcPrintGuard = true;
    globalThis.print = function print() {
      record('window.print');
      return undefined;
    };
    if (nativeExec) {
      document.execCommand = function execCommand(command, ...args) {
        const name = String(command);
        if (printCommands.test(name)) {
          record(`execCommand:${name.toLowerCase()}`);
          return false;
        }
        return nativeExec.apply(this, [command, ...args]);
      };
    }
  }
  return { installed: true };
}

/**
 * Put the guard in every frame of a tab before the agent sends input there.
 * Best effort: a page that cannot host the guard (a protected page, a frame
 * that is gone) keeps today's behaviour rather than failing the call.
 */
export async function installPrintGuard(tabId) {
  try {
    await safeExecAll(tabId, installPrintGuardInPage, [PRINT_FLAG_ATTR], { world: 'MAIN', timeoutMs: GUARD_TIMEOUT_MS });
    return true;
  } catch (err) {
    // A frozen tab cannot host the guard either: the fallback would only spend
    // another timeout to learn the same thing.
    if (err?.code === 'TAB_WEDGED') return false;
    // A frame that refuses the injection must not cost the top frame its guard.
    try {
      await safeExec(tabId, installPrintGuardInPage, [PRINT_FLAG_ATTR], { world: 'MAIN', timeoutMs: GUARD_TIMEOUT_MS });
      return true;
    } catch {
      return false;
    }
  }
}

/** The page-side reader: the requests the page made since the last read. */
export function readPrintRequestsInPage(flagAttr) {
  const root = document?.documentElement;
  if (!root) return [];
  try {
    // The page writes this attribute itself: only the first part of it is read.
    // (The cap is a literal: this function is injected by its source text.)
    const raw = (root.getAttribute(flagAttr) || '').slice(0, 512);
    root.removeAttribute(flagAttr);
    return raw.split(',').map((source) => source.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * The print requests the page made since the last read, in every frame. The
 * extension reads them after the gesture settles, so a print the page schedules
 * a moment later is still in the answer.
 */
export async function readPrintRequests(tabId) {
  try {
    const lists = await safeExecAll(tabId, readPrintRequestsInPage, [PRINT_FLAG_ATTR], { timeoutMs: GUARD_TIMEOUT_MS });
    return lists.flat().filter(Boolean);
  } catch {
    try {
      const list = await safeExec(tabId, readPrintRequestsInPage, [PRINT_FLAG_ATTR], { timeoutMs: GUARD_TIMEOUT_MS });
      return Array.isArray(list) ? list.filter(Boolean) : [];
    } catch {
      return [];
    }
  }
}

/**
 * The print requests of one gesture. The first read is right after the
 * dispatch — a click that prints and then navigates would lose the request if
 * the only read came after the navigation — and the second is after the
 * settle, for a print the page schedules later. The sources are a small fixed
 * set, so the two reads merge.
 */
export function printRequestTracker(tabId) {
  const seen = new Set();
  return {
    async take() {
      for (const source of await readPrintRequests(tabId)) seen.add(source);
      return [...seen];
    },
  };
}

/**
 * The sender an input call dispatches through. The guard goes into the page
 * before the first dispatch, so a click that prints cannot leave the tab on a
 * native dialog; later dispatches reuse it.
 *
 * The install is kept as the promise itself, not as a flag: a send that starts
 * while the guard is still going into the page waits for that same install
 * instead of going out unguarded.
 */
export function printGuard(tabId, cdpSend) {
  let installing = null;
  const ready = () => {
    installing ||= installPrintGuard(tabId);
    return installing;
  };
  return async (method, params) => {
    await ready();
    return cdpSend(method, params);
  };
}

/**
 * The result line for a recorded print request; nothing when the page asked for
 * none. Only the sources a guard can record are reported: the page writes the
 * attribute itself, so anything else in it is the page talking to the agent.
 */
export function printRequestLine(sources) {
  const list = [...new Set((Array.isArray(sources) ? sources : []).filter((source) => PRINT_SOURCES.includes(source)))];
  if (!list.length) return null;
  return `print: requested (${list.join(', ')}); the native print dialog was suppressed`;
}

/**
 * The print line to add to a result or an error: nothing when the page asked
 * for no print. A gesture that fails still has to say that the page asked to
 * print — the read that finds the request consumes it, so a failure that
 * dropped it would lose the fact for good.
 */
export function printRequestNote(printed) {
  return printed ? `\n${printed}` : '';
}
