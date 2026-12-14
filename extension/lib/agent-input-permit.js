/**
 * Agent input permits (extracted from lib/overlay.js): one CDP dispatch is
 * let through the movement shield by installing a short-lived permit in
 * every frame's isolated world. The shield's capture listeners admit only
 * the permitted event types at the permitted point and mark the event with
 * the permit id, which is also how the vault card and the user-control
 * notch tell agent input from the owner's. A pointer permit also takes the
 * user-control pill/notch out of native hit-testing (setPointerPermit): it
 * is a pointer-events:auto child of the shield, so the shield going
 * click-through alone would leave it swallowing agent clicks aimed at a
 * page control behind it. Ending the permit restores owner access to it,
 * even when the shield itself must stay click-through (user control).
 */
const AGENT_INPUT_PERMIT_MS = 500;
let nextAgentInputPermitId = 0;

function agentInputEventTypes(method, params) {
  if (method === 'Input.dispatchMouseEvent') {
    switch (params?.type) {
      case 'mouseMoved': return ['pointermove', 'mousemove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave'];
      case 'mousePressed': return ['pointerdown', 'mousedown'];
      case 'mouseReleased': return ['pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'];
      case 'mouseWheel': return ['wheel'];
      default: return [];
    }
  }
  if (method === 'Input.dispatchDragEvent') {
    const type = { dragEnter: 'dragenter', dragOver: 'dragover', dragLeave: 'dragleave', dragStart: 'dragstart', drop: 'drop', cancel: 'dragend' }[params?.type];
    return type ? [type] : [];
  }
  if (method === 'Input.dispatchKeyEvent') {
    switch (params?.type) {
      case 'rawKeyDown': return ['keydown'];
      case 'keyDown': return ['keydown', 'keypress', 'beforeinput', 'input'];
      case 'char': return ['keypress', 'beforeinput', 'input'];
      case 'keyUp': return ['keyup'];
      default: return [];
    }
  }
  if (method === 'Input.insertText') return ['beforeinput', 'input'];
  return [];
}

export async function clearAgentInputPermit(tabId, permitId, { restoreMouseTarget, frameIds = [] }) {
  await chrome.scripting.executeScript({
    target: frameIds.length ? { tabId, frameIds } : { tabId, allFrames: true },
    func: (id, restoreMouse) => {
      if (window.__bcAgentInputPermit?.id !== id) return;
      window.__bcAgentInputPermit = null;
      window.__bcAgentInputUntil = 0;
      clearTimeout(window.__bcAgentPermitTimer);
      const shield = document.getElementById('__bc-lock-shield');
      if (restoreMouse && shield?.__bcBlockMouseMovement) shield.style.pointerEvents = 'auto';
      globalThis.__bcUserControl?.setPointerPermit?.(false);
    },
    args: [permitId, restoreMouseTarget],
  });
}

export function createAgentInputPermit(method, params) {
  const permitId = `${Date.now()}-${++nextAgentInputPermitId}`;
  const mouseDispatch = method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchDragEvent';
  const permit = {
    id: permitId,
    durationMs: AGENT_INPUT_PERMIT_MS,
    eventTypes: agentInputEventTypes(method, params),
    x: Number.isFinite(params?.x) ? params.x : null,
    y: Number.isFinite(params?.y) ? params.y : null,
    allowMouseTarget: mouseDispatch,
  };
  if (!permit.eventTypes.length) throw new Error(`AGENT_INPUT_PERMIT_UNSUPPORTED: ${method} ${String(params?.type ?? '')}`);
  return permit;
}

export async function installAgentInputPermit(tabId, permit) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (incomingPermit) => {
        const until = Date.now() + incomingPermit.durationMs;
        const activePermit = { ...incomingPermit, until };
        window.__bcAgentInputPermit = activePermit;
        window.__bcAgentInputUntil = until;
        clearTimeout(window.__bcAgentPermitTimer);
        window.__bcAgentPermitTimer = setTimeout(() => {
          if (window.__bcAgentInputPermit?.id !== incomingPermit.id) return;
          window.__bcAgentInputPermit = null;
          window.__bcAgentInputUntil = 0;
          const shield = document.getElementById('__bc-lock-shield');
          // restoreMouseTarget false (a release during user control): the frame
          // must stay click-through for the owner, never re-blocked by a permit.
          if (incomingPermit.allowMouseTarget && incomingPermit.restoreMouseTarget !== false
            && shield?.__bcBlockMouseMovement) shield.style.pointerEvents = 'auto';
          globalThis.__bcUserControl?.setPointerPermit?.(false);
        }, incomingPermit.durationMs);
        const shield = document.getElementById('__bc-lock-shield');
        if (incomingPermit.allowMouseTarget && shield?.__bcBlockMouseMovement) shield.style.pointerEvents = 'none';
        globalThis.__bcUserControl?.setPointerPermit?.(incomingPermit.allowMouseTarget === true);
      },
      args: [permit],
    });
    if (!Array.isArray(results) || results.length === 0) throw new Error('No frame accepted the input permit.');
    return results.map((result) => result.frameId).filter(Number.isInteger);
  } catch (error) {
    // Same rule as the timer/clear paths: a user-control release permit
    // (restoreMouseTarget:false) must not re-block the frame over the owner.
    try { await clearAgentInputPermit(tabId, permit.id, { restoreMouseTarget: permit.allowMouseTarget && permit.restoreMouseTarget !== false, frameIds: [] }); } catch { /* a partial frame injection may already be gone */ }
    throw new Error(`AGENT_INPUT_PERMIT_FAILED: ${String(error?.message || error)}`, { cause: error });
  }
}
