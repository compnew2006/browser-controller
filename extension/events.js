/**
 * Browser-event wiring (extracted from background.js): popup messages,
 * webRequest capture, and tab lifecycle listeners.
 * Registration is a function (not module top-level) so tests can import the
 * handler modules without a `chrome` global.
 */
import {
  networkByTab,
  tabLocks,
  tabControl,
  getTabBuffer,
  persistSessionState,
  whenSessionStateLoaded,
  isSessionStateLoaded,
  dropTabState,
  dropDocumentState,
  followReplacedTab,
} from "./lib/state.js";
import { hideLockShield, clearAgentCursor, forgetLockShield, moveLockShield, refreshLockShield } from "./lib/overlay.js";
import { createNetworkCapture, pushNetworkEntry } from "./lib/network-capture.js";
import { lockTabUi, releaseTabUi } from "./lib/lock-ops.js";
import {
  getOpenTabs,
  buildStatusPayload,
  broadcastStatus,
  applyPort,
  applyToken,
  applyBrowserLabel,
  applyEnrollment,
  requestVaultUi,
  sendVaultUiClosed,
  sendJson,
  sendVaultProtectionTabRemoved,
  isWsConnected,
} from "./lib/connection.js";
import {
  closeApprovalCard,
  forgetPrivateVaultTab,
  getVaultProtectionSnapshot,
  isPrivateVaultSender,
  isPrivateVaultUrl,
  markDocumentCurrent,
  openPrivateVault,
  registerPrivateVaultTab,
  removeProtectedTab,
} from "./lib/vault-actions.js";
import { dropCard, takeCardDecision } from "./lib/vault-card.js";
import { handleUserControlMessage, returnUserControlFromPopup } from "./lib/user-control-ui.js";
import { forgetUserControl, hasObservationExclusion, serializeUserControlState, userControlFor, wasUserControlledAt } from "./lib/user-control.js";
import { moveActiveCalls } from "./lib/user-control-gate.js";
import { queueUserControlEvent } from "./lib/user-control-events.js";
import { getActivityLog } from "./lib/activity-log.js";
import { peekTaskQuestion, recordTaskQuestion, takeTaskQuestion, waitForTaskAnswerAck } from "./lib/task-questions.js";

function isPopupSender(sender) {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL("popup/popup.html");
}

const STATE_UNAVAILABLE_ERROR = "STATE_UNAVAILABLE: the saved tab-lock state could not be read yet, "
  + "so tab ownership is unknown. Retry in a few seconds.";

/**
 * Run a popup control decision only once the stored session state is in
 * memory. In the worker-recycle window before that read lands, the
 * in-memory takeover map is empty even while a record sits in storage:
 * deciding then let unlock-all/unpin drop the stored record and gate, and
 * return-control answer a false success (Task 6 review I-1). When the
 * read failed outright, refuse instead of deciding blind.
 */
function afterSessionStateLoaded(respond, decide) {
  const unavailable = () => respond({ success: false, code: "STATE_UNAVAILABLE", error: STATE_UNAVAILABLE_ERROR });
  whenSessionStateLoaded().then((loaded) => (loaded ? decide() : unavailable()), unavailable);
  return true; // async: the stored-state read answers first
}

/** Tells the daemon an approval card went away with its document: its request is cancelled. */
function cancelCardRequest(requestId) {
  if (!requestId) return;
  requestVaultUi({ operation: "cardDecision", requestId, decision: "cancel", always: false }).catch(() => {});
}

/**
 * The vault state a tab owned when it closed or was replaced: its private UI page, its approval
 * card and its protected documents. Both listeners below run this same teardown.
 */
async function releaseVaultTabState(tabId) {
  if (forgetPrivateVaultTab(tabId)) sendVaultUiClosed();
  cancelCardRequest(await closeApprovalCard(tabId, { removeFromPage: false }));
  const removal = await removeProtectedTab(tabId);
  if (removal.documentIds.length || removal.unknownContextRemoved) sendVaultProtectionTabRemoved(removal);
}

/**
 * A decision from an approval card's own content script (lib/vault-card.js checks the sender). The
 * card stays recorded, and keeps the agent's input off the tab, until the daemon accepted it; a move
 * to the vault page or a cancel ends the card either way, and the vault page opens if the daemon
 * could not move the request there.
 */
function relayCardDecision(msg, sender, respond) {
  const decision = takeCardDecision(msg, sender);
  if (!decision) {
    respond({ success: false, code: "VAULT_PERMISSION_DENIED" });
    return false;
  }
  const { tabId, requestId } = decision;
  requestVaultUi({ operation: "cardDecision", requestId, decision: decision.decision, always: decision.always })
    .catch(() => ({ success: false, code: "VAULT_STORAGE_INVALID" }))
    .then(async (result) => {
      const accepted = result?.success === true;
      if (accepted || decision.decision === "page" || decision.decision === "cancel") dropCard(tabId, requestId);
      if (!accepted && decision.decision === "page") await openPrivateVault().catch(() => {});
      respond(accepted || decision.decision === "page" ? { success: true } : { success: false, code: result?.code });
    });
  return true;
}

export function registerEventListeners() {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    // NOTE: do NOT `return true` unconditionally. Returning true tells Chrome the
    // listener will call `respond()` ASYNCHRONOUSLY; if the sender (popup) closes
    // before that, Chrome logs "message channel closed before a response was
    // received". Every branch below responds synchronously (or is fire-and-forget),
    // so we return false (or nothing) — Chrome handles it without the warning.
    if (msg.type === "getStatus") {
      // Async: fetch tabs before responding so the popup gets a full snapshot
      // (connection + locks + open tabs) in one message. Returning true signals
      // Chrome we'll call respond() asynchronously.
      getOpenTabs().then((tabs) => {
        respond(buildStatusPayload(undefined, tabs));
      });
      return true; // async response
    }
    if (msg.type === "getActionActivity") {
      if (!isPopupSender(sender)) return false;
      getActivityLog().getStatus().then(respond).catch(() => respond({ success: false, storageError: true }));
      return true;
    }
    if (msg.type === "setActionActivityLabelsVisible") {
      if (!isPopupSender(sender) || typeof msg.visible !== "boolean") return false;
      getActivityLog().setElementNamesVisible(msg.visible)
        .then(() => getActivityLog().getStatus())
        .then(respond)
        .catch(() => respond({ success: false, storageError: true }));
      return true;
    }
    if (msg.type === "clearActionActivity") {
      if (!isPopupSender(sender)) return false;
      getActivityLog().clear()
        .then(() => getActivityLog().getStatus())
        .then(respond)
        .catch(() => respond({ success: false, storageError: true }));
      return true;
    }
    if (msg.type === "setPort") {
      respond(applyPort(msg.port));
      return false;
    }
    if (msg.type === "answerTaskQuestion") {
      // The user's answer to a task question (Design §5), from the popup's
      // question card. Only the popup may answer: a page content script
      // must never be able to answer for the user. The answer goes to the
      // daemon over the WebSocket as a `taskAnswer` frame, where the bridge
      // routes it to `answerQuestion` and acks it as `taskAnswerAck`; the
      // popup is told success only once that ack lands — a frame handed to
      // the socket is not an acceptance. The question leaves the pending
      // list only once `sendJson` says the frame left the socket, so a
      // socket that drops between the connected-check and the send keeps
      // the card for retry instead of losing the answer; a refused or
      // unconfirmed answer is re-recorded, so the card comes back.
      if (!isPopupSender(sender)) return false;
      if (typeof msg.questionId !== "string" || typeof msg.answer !== "string" || msg.answer.trim() === "") {
        respond({ success: false, error: "A question id and a non-empty answer are required." });
        return false;
      }
      // The daemon is unreachable: keep the question pending so the user
      // can answer once it reconnects, instead of dropping the answer
      // into a dead socket and losing the card.
      if (!isWsConnected()) {
        respond({ success: false, error: "Daemon not connected — try again once it reconnects." });
        return false;
      }
      const question = peekTaskQuestion(msg.questionId);
      if (!question) {
        respond({ success: false, error: "That question is no longer pending." });
        return false;
      }
      if (!sendJson({ type: "taskAnswer", questionId: msg.questionId, answer: msg.answer })) {
        respond({ success: false, error: "Daemon not connected — try again once it reconnects." });
        return false;
      }
      takeTaskQuestion(msg.questionId);
      waitForTaskAnswerAck(msg.questionId).then((ack) => {
        if (ack.ok) {
          respond({ success: true });
          return;
        }
        recordTaskQuestion(question);
        broadcastStatus(`Answer to task ${question.taskId} was not accepted — try again`).catch(() => {});
        respond({ success: false, error: ack.error || "The daemon did not accept the answer." });
      });
      return true; // async response — respond() fires when the ack (or its timeout) lands
    }
    if (msg.type === "setToken") {
      respond(applyToken(msg.token));
      return false;
    }
    if (msg.type === "setBrowserLabel") {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup/popup.html")) return false;
      applyBrowserLabel(msg.label).then(respond).catch(() => {
        respond({ success: false, error: "Could not save the profile name." });
      });
      return true;
    }
    if (msg.type === "setEnrollment") {
      // The popup owns the user-facing entry of the enrollment secret. Persist,
      // re-pair, reconnect — all inside connection.js. The onMessage listener is
      // NOT async, so we .then() and return true (Chrome keeps the respond()
      // channel open for the async reply).
      applyEnrollment(msg.enrollment).then(() => {
        respond({ success: true });
      });
      return true; // async response — respond() fires from the .then()
    }
    if (msg.type === "vaultUiRequest") {
      if (!isPrivateVaultSender(sender) || !msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return false;
      requestVaultUi(msg.payload).then(respond).catch(() => {
        respond({ success: false, code: "VAULT_STORAGE_INVALID", message: "The vault could not complete that action." });
      });
      return true;
    }
    if (msg.type === "vaultCardDecision") return relayCardDecision(msg, sender, respond);
    // User-control takeover/Done from the pill/notch page script: the UI
    // module validates extension id, tab, frame, document, token and phase.
    if (msg.type === "userControlTakeover" || msg.type === "userControlDone") {
      return handleUserControlMessage(msg, sender, respond);
    }
    if (msg.type === "openVault") {
      if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup/popup.html")) return false;
      openPrivateVault().then(() => respond({ success: true })).catch(() => respond({ success: false }));
      return true;
    }
    // Popup fallback for the notch Done (Task 6): only the popup may return
    // control this way, and it runs the same Done transition as the notch.
    if (msg.type === "returnUserControl") {
      if (!isPopupSender(sender)) return false;
      return afterSessionStateLoaded(respond, () => {
        returnUserControlFromPopup(msg.tabId, msg.takeoverId)
          .then((result) => {
            broadcastStatus(result.success
              ? `Tab ${msg.tabId} returned to the agent`
              : `Return control failed for tab ${msg.tabId} — you still control it`);
            respond(result);
          })
          .catch(() => respond({ success: false, code: "USER_CONTROL_SHIELD_RESTORE_FAILED", phase: "user" }));
      });
    }
    if (msg.type === "unlockAll") {
      return afterSessionStateLoaded(respond, () => {
        // A user-held tab is skipped, never unlocked under the takeover —
        // clearing its lock would strand the record/gate with no owner to
        // resume (Task 3 review M4). Return control first, then unlock.
        // Skipped tabs come from the authoritative takeover records, not
        // the lock snapshot: a takeover needs no lock under it (an agent
        // acting on an existing tab holds none), and such a held-but-
        // unpinned tab was invisible here — unreported, and cleared with
        // the full stale unlockAll semantics (Task 6 review I-2).
        const skippedUserControl = serializeUserControlState().records.map(({ tabId }) => tabId);
        const held = new Set(skippedUserControl);
        for (const { tabId } of tabLocks.snapshot()) {
          if (held.has(tabId)) continue;
          tabLocks.release(tabId);
          tabControl.settle(tabId); // handed back: free now, not "controlled" for the linger
          hideLockShield(tabId);
          clearAgentCursor(tabId);
        }
        // Truly clearing every lock keeps unlockAll's restore semantics
        // (stored session state is stale); a live takeover must not be
        // cleared that way, locked or not.
        if (!skippedUserControl.length) tabLocks.unlockAll();
        persistSessionState();
        broadcastStatus(skippedUserControl.length
          ? `Tab locks cleared; tab ${skippedUserControl.join(", ")} still user-controlled — return control to unlock it`
          : "All tab locks cleared");
        respond({ success: true, skippedUserControl });
      });
    }
    if (msg.type === "lockTab") {
      const owner = msg.sessionId;
      if (msg.tabId == null || !owner) {
        respond({ success: false, error: "tabId and sessionId required" });
        return false;
      }
      return afterSessionStateLoaded(respond, () => {
        if (userControlFor(msg.tabId)) {
          respond({ success: false, error: `Tab ${msg.tabId} is user-controlled — return control before changing its pin` });
          return;
        }
        try {
          lockTabUi(msg.tabId, owner, `Tab ${msg.tabId} pinned to ${owner}`);
          respond({ success: true });
        } catch (err) {
          respond({ success: false, error: err?.message || String(err) });
        }
      });
    }
    if (msg.type === "unlockTab") {
      // { tabId } — release one tab's lock (vs unlockAll which clears all).
      if (msg.tabId == null) {
        respond({ success: false, error: "tabId required" });
        return false;
      }
      return afterSessionStateLoaded(respond, () => {
        if (userControlFor(msg.tabId)) {
          respond({ success: false, error: `Tab ${msg.tabId} is user-controlled — return control before unpinning it` });
          return;
        }
        const was = releaseTabUi(msg.tabId);
        broadcastStatus(`Tab ${msg.tabId} unpinned (was ${was || "-"})`);
        respond({ success: true, previousSession: was || null });
      });
    }
    return false; // unrecognized message — no async response promised
  });

  // Network capture: id, duration and redacted headers per request
  // (lib/network-capture.js). Requests that never completed (DNS failure,
  // blocked, aborted, CORS…) arrive through onErrorOccurred.
  const capture = createNetworkCapture({
    store: (tabId, entry) => pushNetworkEntry(getTabBuffer(networkByTab, tabId), entry),
    // User control: the buffer stores nothing from the human window, so a
    // post-Done browser_logs cannot read the login/verification traffic.
    // The persisted windows keep that true after a worker recycle, when
    // the in-memory dropped markers are gone; until that state is loaded
    // back, capture fails closed instead of trusting the empty guards.
    suspended: (tabId) => !!userControlFor(tabId),
    excludedAt: wasUserControlledAt,
    hasExclusion: hasObservationExclusion,
    loaded: isSessionStateLoaded,
  });
  const allUrls = { urls: ["<all_urls>"] };
  // requestBody: POST/PUT payloads reach onBeforeRequest (a bounded, redacted preview is kept).
  chrome.webRequest.onBeforeRequest.addListener(capture.onBeforeRequest, allUrls, ["requestBody"]);
  chrome.webRequest.onSendHeaders.addListener(capture.onSendHeaders, allUrls, ["requestHeaders"]);
  chrome.webRequest.onCompleted.addListener(capture.onCompleted, allUrls, ["responseHeaders"]);
  chrome.webRequest.onErrorOccurred.addListener(capture.onErrorOccurred, allUrls);

  // A tab closing should release its lock and drop its buffers.
  // NOTE: no hideLockShield here — the tab/page is already gone, so a shield
  // inject would just throw (swallowed) and there is nothing to remove.
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    void getActivityLog().closeVisit(tabId).catch(() => {});
    // A takeover on the closing tab ends with it: capture the record, forget
    // it (waiters resolve), and notify the daemon with a finished frame.
    const takeover = userControlFor(tabId);
    forgetLockShield(tabId);
    capture.forgetTab(tabId);
    dropTabState(tabId);
    if (takeover) {
      const ended = forgetUserControl(tabId) ?? { ...takeover, finishedAt: Date.now() };
      queueUserControlEvent('finished', ended);
    }
    await releaseVaultTabState(tabId);
    persistSessionState();
  });

  // Chrome replaces a tab in place when it discards or prerenders one: the new tab takes over
  // the old one's lock and control, as a frozen tab replaced by browser_navigate does.
  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    followReplacedTab(removedTabId, addedTabId);
    moveActiveCalls(removedTabId, addedTabId);
    // The record moved with followReplacedTab; refresh whenever the shield/UI
    // moved or a takeover now lives on the replacement (user phase after a
    // worker recycle has no shield state to move).
    if (moveLockShield(removedTabId, addedTabId) || userControlFor(addedTabId)) {
      void refreshLockShield(addedTabId);
    }
    void getActivityLog().closeVisit(removedTabId).catch(() => {});
    chrome.tabs.get(addedTabId).then((tab) => {
      if (typeof tab.url === 'string') void getActivityLog().rotateVisit(addedTabId, tab.url).catch(() => {});
    }).catch(() => {});
    releaseVaultTabState(removedTabId);
  });

  watchOpenedTabs();

  // Loading drops per-document state. onCommitted reinstalls any shield
  // whose call, task, or control linger still holds the tab.
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (isPrivateVaultUrl(changeInfo.url || "")) registerPrivateVaultTab(tabId);
    if (changeInfo.status === "loading") {
      dropDocumentState(tabId);
      persistSessionState();
    }
  });

  chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId, url }) => {
    // A document commit replaces the isolated-world listeners. Reinstall the
    // shield only in that frame while agent input protection is still active.
    void refreshLockShield(tabId, frameId);
    if (frameId !== 0 || typeof documentId !== "string") return;
    const committedUrl = typeof url === 'string' ? url : null;
    if (committedUrl && isPrivateVaultUrl(committedUrl)) {
      void getActivityLog().closeVisit(tabId).catch(() => {});
    } else if (committedUrl) {
      void getActivityLog().rotateVisit(tabId, committedUrl).catch(() => {});
    } else {
      chrome.tabs.get(tabId).then((tab) => {
        if (typeof tab.url === 'string') void getActivityLog().rotateVisit(tabId, tab.url).catch(() => {});
      }).catch(() => {});
    }
    // The card's document is gone: its request is cancelled, and the agent's input is free again.
    closeApprovalCard(tabId, { keepDocumentId: documentId, removeFromPage: false }).then(cancelCardRequest);
    markDocumentCurrent(tabId, documentId).then(async () => {
      const snapshot = await getVaultProtectionSnapshot();
      sendJson(snapshot);
    });
  });
}

/**
 * A tab that an agent's own tab opens (a target=_blank link, window.open) is that agent's
 * tab too, so browser_tabs lists it as [own]. Chrome makes such a tab the active one, which
 * took the user away from the tab they were on: when that tab was not the source itself (the
 * user was not looking at the agent's tab), it is made active again. The source comes from
 * webNavigation: a tab's openerTabId is the window's active tab when the source is in the
 * background, not the tab that opened it.
 */
function watchOpenedTabs() {
  // The active tab of each window, and the one before it (the new tab is activated before it is reported).
  const active = new Map();
  // A worker that just started has seen no activation yet: it starts from the tabs active now.
  chrome.tabs.query({ active: true }).then((tabs) => {
    for (const t of tabs) if (!active.has(t.windowId)) active.set(t.windowId, { current: t.id, previous: null });
  }).catch(() => {});
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const was = active.get(windowId);
    active.set(windowId, { current: tabId, previous: was?.current ?? null });
  });
  chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId }) => {
    // The user opened this tab from the tab they control: it is theirs, not
    // the agent's — do not lock it to the agent or steal focus back.
    if (userControlFor(sourceTabId)) return;
    const owner = tabLocks.owner(sourceTabId);
    if (owner === undefined) return;
    try {
      lockTabUi(tabId, owner, `Tab ${tabId} opened by tab ${sourceTabId}, locked to its owner`);
    } catch {
      return; // already another session's
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const seen = tab && active.get(tab.windowId);
    const userTab = seen && (seen.current === tabId ? seen.previous : seen.current);
    if (tab?.active && userTab != null && userTab !== sourceTabId) chrome.tabs.update(userTab, { active: true }).catch(() => {});
  });
}
