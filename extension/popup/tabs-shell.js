/**
 * The popup's tab shell (extracted from popup.js, 600-line boundary):
 * tab buttons, panels, keyboard navigation, and restoring the last-used
 * tab. `onSwitch(name)` runs after every switch (the activity panel
 * refreshes itself there); everything else is self-contained DOM.
 */
export function bindTabsShell(onSwitch) {
  const tabBar = document.querySelector('.tabbar');
  const tabButtons = Array.from(tabBar.querySelectorAll('button[data-tab]'));
  const widePanel = window.matchMedia('(min-width: 560px)');
  const panels = {};
  for (const p of document.querySelectorAll('[data-panel]')) panels[p.dataset.panel] = p;

  function updateTabOrientation() {
    tabBar.setAttribute('aria-orientation', widePanel.matches ? 'vertical' : 'horizontal');
  }
  updateTabOrientation();
  widePanel.addEventListener('change', updateTabOrientation);

  function switchTab(name, persist = true) {
    for (const b of tabButtons) {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    }
    for (const [k, p] of Object.entries(panels)) p.hidden = k !== name;
    if (persist) chrome.storage.local.set({ popupTab: name });
    onSwitch(name);
  }
  tabButtons.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  tabBar.addEventListener('keydown', (e) => {
    const idx = tabButtons.indexOf(document.activeElement);
    if (idx === -1) return;
    const forward = widePanel.matches ? 'ArrowDown' : 'ArrowRight';
    const backward = widePanel.matches ? 'ArrowUp' : 'ArrowLeft';
    let nextIndex;
    if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = tabButtons.length - 1;
    else if (e.key === forward) nextIndex = (idx + 1) % tabButtons.length;
    else if (e.key === backward) nextIndex = (idx + tabButtons.length - 1) % tabButtons.length;
    else return;
    e.preventDefault();
    const next = tabButtons[nextIndex];
    next.focus();
    switchTab(next.dataset.tab);
  });
  // Restore the last-used tab (daily use: reopen where you left off).
  chrome.storage.local.get('popupTab', (s) => {
    if (s.popupTab && panels[s.popupTab]) switchTab(s.popupTab, false);
  });
}
