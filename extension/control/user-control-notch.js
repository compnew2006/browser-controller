/**
 * User-control pill/notch (design 2026-12-14): classic script in every
 * frame's isolated world while the movement shield is active. Agent phase: a
 * pill says the agent controls the tab; a trusted primary click on a
 * non-interactive area (or the pill) is consumed at window capture, before
 * the shield's document listeners and the page, and requests takeover. User
 * phase: green frame + notch with one Done button; the agent waits.
 * The host has no id (Law 5) and lives inside the shield, so snapshot/find/
 * text exclude it with the shield (lib/page-dom.js also marks it wherever it
 * lives). The token lives only in this closure, never in the DOM or text;
 * synthetic events are ignored and agent CDP input (the shield's permit) can
 * neither take over nor press Done; while a pointer permit is live the host
 * is click-through (setPointerPermit), so an agent click reaches the page
 * control behind the pill instead of landing on the pill itself. The
 * background re-validates sender, tab, frame, document, token and phase
 * before any transition.
 */
(() => {
  if (globalThis.__bcUserControl) return;

  const DEFAULT_ARM_MS = 600;
  const MAX_RESHOWS = 3;
  const DRAG_PX = 8;

  const STRINGS = {
    en: {
      agent: (name) => `${name} is controlling this tab`,
      agentHint: 'Click an empty area to take control',
      interactiveHint: 'That is a page control — click an empty area to take control',
      pending: 'Handing over control…',
      user: 'You are controlling this tab',
      userHint: (name) => `${name} is waiting`,
      done: 'Done',
      failed: 'That did not go through. Try again.',
      covered: 'Something covers this control. Move it out of the way, then try again.',
      moved: 'This control just moved. Wait a moment, then try again.',
    },
    ar: {
      agent: (name) => `${name} يتحكم في علامة التبويب هذه`,
      agentHint: 'انقر على مساحة فارغة لتولّي التحكم',
      interactiveHint: 'هذا عنصر في الصفحة — انقر على مساحة فارغة لتولّي التحكم',
      pending: 'جارٍ تسليم التحكم…',
      user: 'أنت تتحكم في علامة التبويب هذه',
      userHint: (name) => `${name} في الانتظار`,
      done: 'تم',
      failed: 'لم يتم ذلك. حاول مرة أخرى.',
      covered: 'شيء ما يغطي هذا العنصر. أبعده ثم حاول مرة أخرى.',
      moved: 'تحرك هذا العنصر للتو. انتظر لحظة ثم حاول مرة أخرى.',
    },
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .bar {
      display: flex; align-items: center; gap: 10px;
      max-width: min(560px, calc(100vw - 24px));
      padding: 7px 8px 7px 14px; border-radius: 999px;
      background: #131316; color: #ededf0; color-scheme: dark;
      border: 1px solid #33333b;
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans Arabic", Tahoma, sans-serif;
      box-shadow: 0 14px 36px -12px rgba(0,0,0,.62), 0 3px 10px rgba(0,0,0,.34);
    }
    .bar[dir="rtl"] { padding: 7px 14px 7px 8px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #818cf8; flex: none; }
    .bar[data-phase="user"] .dot { background: #4ade80; }
    .bar[data-phase="takeover-pending"] .dot, .bar[data-phase="resuming"] .dot { background: #fbbf24; }
    .text { display: flex; flex-direction: column; min-width: 0; }
    .title { font-weight: 620; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hint { color: #a1a1aa; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .status { color: #fecaca; font-size: 11.5px; }
    .status:empty { display: none; }
    button {
      font: inherit; flex: none; min-height: 32px; padding: 5px 16px;
      border-radius: 999px; border: 1px solid #6264eb; background: #6264eb;
      color: #fff; font-weight: 620; cursor: pointer;
    }
    button:hover:not(:disabled) { background: #5558e7; }
    button:disabled { opacity: .55; cursor: default; }
    button:focus-visible { outline: 2px solid #818cf8; outline-offset: 2px; }
    .bar[data-phase="user"] button { border-color: #16a34a; background: #16a34a; }
    .bar[data-phase="user"] button:hover:not(:disabled) { background: #15803d; }
    @keyframes bc-uc-pulse { 0% { transform: scale(1); } 40% { transform: scale(1.045); } 100% { transform: scale(1); } }
    .bar[data-pulse] { animation: bc-uc-pulse 320ms ease; border-color: #fbbf24; }
    @media (prefers-reduced-motion: reduce) { .bar[data-pulse] { animation: none; } }
  `;

  const INTERACTIVE_TAGS = new Set([
    'A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY',
    'IFRAME', 'FRAME', 'CANVAS', 'VIDEO', 'OBJECT', 'EMBED', 'AREA',
  ]);
  // Embedded surfaces anywhere in the stack are never an empty area.
  const EMBED_TAGS = new Set(['IFRAME', 'FRAME', 'CANVAS', 'VIDEO', 'OBJECT', 'EMBED']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'option', 'textbox', 'searchbox',
    'combobox', 'listbox', 'slider', 'spinbutton', 'scrollbar', 'treeitem',
  ]);
  const INTERACTIVE_CURSORS = new Set(['pointer', 'grab', 'grabbing', 'text', 'vertical-text']);

  let state = null;

  const isTopFrame = () => window === window.top;
  const strings = () => STRINGS[state?.lang === 'ar' ? 'ar' : 'en'];

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function shieldElement() { // the shield frame the host lives in, when drawn
    try { return document.getElementById('__bc-lock-shield'); } catch { return null; }
  }

  function frameColour(phase) {
    const shield = shieldElement();
    if (!shield || state?.host?.parentElement !== shield) return;
    const rgb = phase === 'user' ? '22,163,74' : '37,99,235';
    shield.style.background =
      `linear-gradient(to right, rgba(${rgb},.48) 0%, transparent 4%),`
      + `linear-gradient(to left, rgba(${rgb},.48) 0%, transparent 4%),`
      + `linear-gradient(to bottom, rgba(${rgb},.48) 0%, transparent 5%),`
      + `linear-gradient(to top, rgba(${rgb},.48) 0%, transparent 5%)`;
    shield.style.boxShadow = `inset 0 0 35px 7.5px rgba(${rgb},.25)`;
  }

  function rectOf(element) {
    const { left, top, width } = element.getBoundingClientRect();
    return [left, top, width].map(Math.round).join(',');
  }

  function disarm() {
    if (!state) return;
    clearTimeout(state.armTimer);
    state.armedAt = Infinity;
    if (state.button) state.button.disabled = true;
  }

  /** The control counts only once it has stood still and uncovered for the arm delay. */
  function arm() {
    if (!state || state.phase === 'hidden') return;
    disarm();
    const current = state;
    current.armTimer = setTimeout(() => {
      if (state !== current || current.phase === 'hidden') return;
      if (current.host) current.rect = rectOf(current.host);
      if (current.button && !current.pending) current.button.disabled = false;
    }, current.armMs);
    current.armedAt = Date.now() + current.armMs;
  }

  function say(key) {
    if (state?.status) state.status.textContent = strings()[key] ?? '';
  }

  function pulseHint() {
    if (!state?.bar) return;
    state.hint.textContent = strings().interactiveHint;
    // Shadow-root only: a host write would fire its own attributes observer.
    state.bar.dataset.pulse = '1';
    clearTimeout(state.pulseTimer);
    state.pulseTimer = setTimeout(() => {
      if (!state?.bar) return;
      delete state.bar.dataset.pulse;
      if (state.phase === 'agent') state.hint.textContent = strings().agentHint;
    }, 1600);
  }

  /** Agent CDP input carries the shield's permit; the owner's never does. The
   * permit point is top-viewport coordinates but child-frame events are
   * frame-local, so the point check is skipped there, as the shield skips it
   * (lib/overlay.js matchesPermit); the permit-id mark is set at document
   * capture, too late for this window-capture handler. */
  function isAgentInput(event) {
    const permit = window.__bcAgentInputPermit;
    if (permit && permit.until > Date.now()) {
      if (event.__bcAgentInputPermitId === permit.id) return true;
      const types = Array.isArray(permit.eventTypes) ? permit.eventTypes : [];
      const atPoint = !isTopFrame() || permit.x == null
        || (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
          && Math.abs(event.clientX - permit.x) <= 1
          && Math.abs(event.clientY - permit.y) <= 1);
      if (types.includes(event.type) && atPoint) return true;
    }
    return !permit && (Number(window.__bcAgentInputUntil) || 0) > Date.now();
  }

  function composedParent(element) {
    if (!element) return null;
    if (element.parentElement) return element.parentElement;
    const root = element.parentNode;
    return root && root.host ? root.host : null;
  }

  function isExtensionUi(element) {
    return !!element && (element.__bcUserControlHost === true
      || element.__bcVaultHost === true
      || element.id === '__bc-lock-shield'
      || (typeof element.getAttribute === 'function' && element.getAttribute('data-bc-cursor') != null));
  }

  function isInteractive(element) {
    for (let cur = element, guard = 0; cur && cur.nodeType === 1 && guard < 64; guard++) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (INTERACTIVE_TAGS.has(tag)) {
        if (tag !== 'A' || cur.getAttribute?.('href') != null) return true;
      }
      if (cur.isContentEditable) return true;
      const editable = cur.getAttribute?.('contenteditable');
      if (editable != null && editable !== 'false') return true;
      const role = String(cur.getAttribute?.('role') || '').toLowerCase();
      if (INTERACTIVE_ROLES.has(role)) return true;
      const tabindex = cur.getAttribute?.('tabindex');
      if (tabindex != null && Number.parseInt(tabindex, 10) >= 0) return true;
      if (cur.getAttribute?.('onclick') != null) return true;
      try {
        const cursor = getComputedStyle(cur)?.cursor;
        if (INTERACTIVE_CURSORS.has(cursor)) return true;
      } catch { /* a detached node has no style; keep walking */ }
      if (tag === 'BODY' || tag === 'HTML') break;
      cur = composedParent(cur);
    }
    return false;
  }

  /** Empty means: the topmost page element under the point is not interactive. */
  function isEmptyArea(event) {
    let stack;
    try {
      stack = typeof document.elementsFromPoint === 'function'
        ? document.elementsFromPoint(event.clientX, event.clientY)
        : [document.elementFromPoint?.(event.clientX, event.clientY)];
    } catch { stack = []; }
    const pageStack = (stack || []).filter((el) => el && el.nodeType === 1 && !isExtensionUi(el));
    if (!pageStack.length) return true; // nothing of the page under the point
    if (pageStack.some((el) => EMBED_TAGS.has(String(el.tagName || '').toUpperCase()))) return false;
    return !isInteractive(pageStack[0]);
  }

  function send(type, onAnswer) {
    let answered = false;
    const answer = (response) => {
      if (answered) return;
      answered = true;
      onAnswer(response && typeof response === 'object' ? response : { success: false });
    };
    try {
      chrome.runtime.sendMessage({ type, token: state.token }, (response) => {
        answer(chrome.runtime.lastError ? { success: false } : response);
      });
    } catch {
      answer({ success: false });
    }
  }

  function requestTakeover() {
    if (!state || state.pending || state.phase !== 'agent') return;
    state.pending = true;
    render('takeover-pending');
    send('userControlTakeover', (response) => {
      if (!state) return;
      state.pending = false;
      if (response.success === true) {
        render(response.phase === 'user' ? 'user' : state.phase);
      } else {
        render('agent');
        say('failed');
        arm();
      }
    });
  }

  function requestDone() {
    if (!state || state.pending || state.phase !== 'user') return;
    state.pending = true;
    if (state.button) state.button.disabled = true;
    send('userControlDone', (response) => {
      if (!state) return;
      state.pending = false;
      if (response.success === true) {
        render(response.phase === 'agent' ? 'agent' : response.phase === 'resuming' ? 'resuming' : state.phase);
      } else {
        render('user');
        say('failed');
        arm();
      }
    });
  }

  /**
   * Real owner input on this control as the page shows it: never a script,
   * never the agent, never covered, moved, unarmed or unfocused. Keyboard
   * activation (detail 0) has no point, so it skips the cover hit-test only.
   */
  function trustedChoice(event, region) {
    if (!event.isTrusted || state.pending || Date.now() < state.armedAt) return false;
    if (isAgentInput(event)) return false;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    if (state.tracksVisibility && !state.visible) { say('covered'); return false; }
    if (state.rect != null && state.rect !== rectOf(state.host)) { say('moved'); arm(); return false; }
    if (event.detail > 0 && (event.clientX || event.clientY)) {
      const outer = document.elementFromPoint?.(event.clientX, event.clientY);
      const inner = state.root.elementFromPoint?.(event.clientX, event.clientY);
      if (outer !== state.host || !inner || !(region === inner || region.contains?.(inner))) {
        say('covered');
        return false;
      }
    }
    return true;
  }

  /**
   * Agent pointer permit (lib/agent-input-permit.js): the shield goes
   * click-through for one CDP dispatch, but this host is its child with
   * pointer-events:auto, so it would stay the native hit target and swallow
   * an agent click aimed at a page control behind the pill. Exclude the host
   * from hit-testing for the permit's duration and restore owner access when
   * it ends. Our own style write must not trip the anti-restyle observer
   * (it would undo the toggle, re-arm the control and burn its budget), so
   * the observer is paused around the synchronous write; page script cannot
   * interleave inside it. state.hostStyle tracks the intended style, so a
   * page restyle during a permit is still undone to the permit state.
   */
  function setPointerPermit(active) {
    if (!state) return false;
    state.pointerPermit = active === true;
    const host = state.host;
    if (!host) return true; // child frame / not rendered yet: ensureHost applies it
    const value = state.pointerPermit ? 'none' : 'auto';
    const base = state.hostStyle ?? host.style.cssText;
    const next = /pointer-events:\s*(?:auto|none)\s*!important/.test(base)
      ? base.replace(/pointer-events:\s*(?:auto|none)\s*!important/, `pointer-events: ${value} !important`)
      : `${base};pointer-events: ${value} !important`;
    if (next === state.hostStyle && next === host.style.cssText) return true;
    state.hostStyle = next;
    state.attributes?.disconnect();
    try {
      host.style.cssText = next;
    } finally {
      state.attributes?.takeRecords();
      if (state.attributes) {
        try { state.attributes.observe(host, { attributes: true }); } catch { /* best-effort, as in watchHost */ }
      }
    }
    return true;
  }

  function ensureHost() {
    if (state.host?.isConnected) return state.host;
    const host = document.createElement('bc-user-control');
    host.setAttribute('data-bc-user-control', '1');
    // Read by the lock shield (lib/overlay.js) in this same isolated world;
    // page scripts cannot see the expando.
    host.__bcUserControlHost = true;
    host.style.cssText = [
      'all: initial !important', 'position: fixed !important', 'top: 12px !important',
      'left: 50% !important', 'transform: translateX(-50%) !important',
      'margin: 0 !important', 'padding: 0 !important', 'border: 0 !important',
      'background: transparent !important', 'display: block !important',
      'pointer-events: auto !important', 'z-index: 2147483647 !important',
      'opacity: 1 !important', 'filter: none !important',
    ].join(';');
    const root = host.attachShadow({ mode: 'closed' });
    const style = node('style');
    style.textContent = CSS;
    const bar = node('div', 'bar');
    root.append(style, bar);
    state.host = host;
    state.hostStyle = host.style.cssText;
    state.root = root;
    state.bar = bar;
    (shieldElement() || document.documentElement || document.body).appendChild(host);
    watchHost(host);
    // A host (re)created mid-permit must not re-enter the agent's click path.
    if (state.pointerPermit) setPointerPermit(true);
    return host;
  }

  /** A page that removes or restyles the host gets it put back, then it re-arms. */
  function watchHost(host) {
    if (typeof MutationObserver !== 'function') return;
    state.removal?.disconnect();
    state.removal = new MutationObserver(() => {
      if (!state || state.phase === 'hidden' || state.host !== host) return;
      if (host.isConnected && host.parentElement === (shieldElement() || host.parentElement)) return;
      if (++state.reshows > MAX_RESHOWS) return; // popup fallback owns it from here (Task 6)
      (shieldElement() || document.documentElement || document.body).appendChild(host);
      arm();
    });
    try {
      state.removal.observe(document.documentElement || document, { childList: true, subtree: false });
      if (host.parentElement && host.parentElement !== document.documentElement) {
        state.removal.observe(host.parentElement, { childList: true, subtree: false });
      }
    } catch { /* observation is best-effort; cover/arm checks still guard */ }
    // A page that restyles the host could move it under the owner's pointer:
    // restore the style and re-arm, like the vault card.
    state.attributes?.disconnect();
    state.attributes = new MutationObserver(() => {
      if (!state || state.phase === 'hidden' || state.host !== host) return;
      if (++state.attrRestores > MAX_RESHOWS) return; // own budget, not removal's
      for (const name of host.getAttributeNames()) {
        if (name !== 'style' && name !== 'data-bc-user-control') host.removeAttribute(name);
      }
      host.style.cssText = state.hostStyle;
      state.attributes.takeRecords();
      arm();
    });
    try { state.attributes.observe(host, { attributes: true }); } catch { /* best-effort */ }
    if (typeof IntersectionObserver === 'function') {
      try {
        state.visibility?.disconnect();
        state.visibility = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (typeof entry.isVisible !== 'boolean' || !state) continue;
            state.tracksVisibility = true;
            if (entry.isVisible === state.visible) continue;
            state.visible = entry.isVisible;
            if (entry.isVisible) arm(); else disarm();
          }
        }, { trackVisibility: true, delay: 100 });
        state.visibility.observe(host);
      } catch { /* timed arming + hit-test still guard */ }
    }
  }

  function render(phase) {
    if (!state) return;
    state.phase = phase;
    if (!isTopFrame()) return; // child frames detect empty areas; the pill/notch is top-frame only
    ensureHost();
    const s = strings();
    const bar = state.bar;
    bar.dataset.phase = phase;
    bar.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
    bar.lang = state.lang;
    bar.setAttribute('role', 'status');
    bar.textContent = '';
    const dot = node('span', 'dot');
    const text = node('span', 'text');
    const title = node('span', 'title');
    const hint = node('span', 'hint');
    const status = node('span', 'status');
    status.setAttribute('aria-live', 'polite');
    const name = state.agentName || (state.lang === 'ar' ? 'الوكيل' : 'The agent');
    let button = null;
    if (phase === 'agent') {
      title.textContent = s.agent(name);
      hint.textContent = s.agentHint;
      button = node('button', 'bc-uc-pill', s.agentHint);
      button.type = 'button';
      button.setAttribute('aria-label', `${s.agent(name)}. ${s.agentHint}`);
      button.addEventListener('click', (event) => {
        if (trustedChoice(event, button)) requestTakeover();
      });
      // The pill text duplicates the hint; keep the bar compact.
      hint.textContent = '';
    } else if (phase === 'user') {
      title.textContent = s.user;
      hint.textContent = s.userHint(name);
      button = node('button', 'bc-uc-done', s.done);
      button.type = 'button';
      button.addEventListener('click', (event) => {
        if (trustedChoice(event, button)) requestDone();
      });
    } else {
      title.textContent = s.pending;
      hint.textContent = '';
    }
    text.append(title, hint, status);
    bar.append(dot, text);
    if (button) bar.append(button);
    state.hint = hint;
    state.status = status;
    state.button = button;
    if (button) button.disabled = Date.now() < state.armedAt || state.pending;
    frameColour(phase);
  }

  function teardown() {
    if (!state) return;
    clearTimeout(state.armTimer);
    clearTimeout(state.pulseTimer);
    clearTimeout(state.expiryTimer);
    state.removal?.disconnect();
    state.attributes?.disconnect();
    state.visibility?.disconnect();
    state.host?.remove();
    state = null;
  }

  function validConfig(config) {
    return !!config && typeof config.token === 'string' && config.token.length > 0 && config.token.length <= 200
      && ['agent', 'takeover-pending', 'user', 'resuming'].includes(config.phase)
      && (config.agentName == null || (typeof config.agentName === 'string' && config.agentName.length <= 120))
      && (config.expiresAt == null || Number.isFinite(config.expiresAt))
      && (config.armMs == null || (Number.isFinite(config.armMs) && config.armMs >= 0 && config.armMs <= 5000));
  }

  function configure(config) {
    if (!validConfig(config)) return false;
    const previous = state;
    state = {
      token: config.token,
      phase: config.phase,
      agentName: config.agentName ?? previous?.agentName ?? null,
      lang: typeof config.lang === 'string' && config.lang.toLowerCase().startsWith('ar') ? 'ar' : 'en',
      armMs: config.armMs ?? DEFAULT_ARM_MS,
      expiresAt: config.expiresAt ?? null,
      host: previous?.host ?? null,
      root: previous?.root ?? null,
      bar: previous?.bar ?? null,
      hint: null, status: null, button: null,
      pending: false, armedAt: Infinity, armTimer: null, pulseTimer: null, expiryTimer: null,
      rect: null, reshows: previous?.reshows ?? 0, attrRestores: previous?.attrRestores ?? 0,
      visible: previous?.visible ?? false, tracksVisibility: previous?.tracksVisibility ?? false,
      removal: previous?.removal ?? null, visibility: previous?.visibility ?? null,
      attributes: previous?.attributes ?? null, hostStyle: previous?.hostStyle ?? null,
      // A permit may already be live (installed before this configure, or
      // carried over from the previous state): stay out of its click path.
      pointerPermit: previous?.pointerPermit === true
        || (window.__bcAgentInputPermit?.allowMouseTarget === true
          && window.__bcAgentInputPermit.until > Date.now()),
      down: null, handledUpAt: 0,
    };
    render(config.phase);
    if (state.pointerPermit) setPointerPermit(true);
    // A same-token, same-phase reconfigure (the next agent call, a linger
    // renewal) must not re-arm a pill the owner can already use.
    if (previous && previous.token === config.token && previous.phase === config.phase
      && previous.armedAt <= Date.now()) {
      state.armedAt = previous.armedAt;
      state.rect = previous.rect;
      if (state.button && !state.pending) state.button.disabled = false;
    } else {
      arm();
    }
    if (state.expiresAt && config.phase === 'agent') {
      const current = state;
      current.expiryTimer = setTimeout(() => { if (state === current) teardown(); },
        Math.max(0, current.expiresAt - Date.now()));
    }
    return true;
  }

  function showPhase(phase) {
    if (!state) return false;
    render(phase);
    arm();
    return true;
  }

  function hide() {
    if (!state) return false;
    teardown();
    return true;
  }

  // Empty-area detection at window capture: the shield's document-capture
  // listeners would otherwise stop the event before it could be judged, and
  // the page must never receive a click the shield was holding back.
  function onPointerDown(event) {
    if (!state || state.phase !== 'agent' || !event.isTrusted || event.button !== 0) return;
    if (isAgentInput(event)) return;
    state.down = { x: event.clientX, y: event.clientY, at: Date.now() };
  }

  function judgeClick(event) {
    if (!state || state.phase !== 'agent') return;
    if (!event.isTrusted || event.button !== 0 || isAgentInput(event)) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    if (path.some((n) => n && (n.__bcUserControlHost === true || n.__bcVaultHost === true))) return;
    // The click is the shield's to consume either way; it never reaches the page.
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    // A drag's trailing click is not a click, however late it lands.
    if (event.type === 'click' && state.down
      && Math.hypot(event.clientX - state.down.x, event.clientY - state.down.y) > DRAG_PX) {
      state.down = null;
      return;
    }
    if (Date.now() < state.armedAt) { pulseHint(); return; }
    if (isEmptyArea(event)) requestTakeover();
    else pulseHint();
  }

  function onPointerUp(event) {
    if (!state || state.phase !== 'agent' || !event.isTrusted || event.button !== 0) return;
    if (isAgentInput(event)) return;
    const down = state.down;
    if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > DRAG_PX) {
      // Record the drag so its trailing click is consumed, not a takeover.
      state.handledUpAt = Date.now();
      return;
    }
    state.down = null;
    state.handledUpAt = Date.now();
    judgeClick(event);
  }

  function onClick(event) {
    if (!state) return;
    if (state.phase === 'takeover-pending' || state.phase === 'resuming') {
      // Mid-handover the shield still owns input: consume page clicks until
      // the background confirms which side holds control.
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      if (event.isTrusted && !isAgentInput(event)
        && !path.some((n) => n && (n.__bcUserControlHost === true || n.__bcVaultHost === true))) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      }
      return;
    }
    if (state.phase !== 'agent') return;
    // The pointerup already judged this click; consume the trailing click too.
    if (event.isTrusted && Date.now() - state.handledUpAt < 1000 && event.detail > 0) {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      if (!path.some((n) => n && (n.__bcUserControlHost === true || n.__bcVaultHost === true))
        && !isAgentInput(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      }
      return;
    }
    judgeClick(event);
  }

  addEventListener('pointerdown', onPointerDown, { capture: true });
  addEventListener('pointerup', onPointerUp, { capture: true });
  addEventListener('click', onClick, { capture: true });
  addEventListener('resize', () => { if (state && state.phase !== 'hidden') arm(); });

  globalThis.__bcUserControl = Object.freeze({
    configure,
    setPointerPermit,
    showAgentPill: () => showPhase('agent'),
    showPending: () => showPhase(state?.phase === 'resuming' ? 'resuming' : 'takeover-pending'),
    showUserNotch: () => showPhase('user'),
    hide,
  });
})();
