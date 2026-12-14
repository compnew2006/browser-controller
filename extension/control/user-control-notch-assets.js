/**
 * Strings + CSS for the user-control pill/notch. Injected immediately before
 * control/user-control-notch.js in the same isolated world (see
 * lib/user-control-ui.js pushUi); the notch script reads them from this
 * global and defines no copy of its own.
 */
(() => {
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
  globalThis.__bcUserControlAssets = { STRINGS, CSS };
})();
