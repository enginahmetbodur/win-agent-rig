// Custom window controls (minimise / maximise / close) for the Tauri shell.
// In a plain browser the controls stay hidden. Requires `app.withGlobalTauri` and the
// core:window minimize / toggle-maximize / close / is-maximized / start-dragging permissions in
// src-tauri. The header bar and the rail brand row are the window's drag surfaces.
import { t } from './i18n.js';

export function isTauri() {
  return typeof window !== 'undefined' && typeof window.__TAURI__?.window?.getCurrentWindow === 'function';
}

function setMaxButtonState(btn, maximized) {
  if (!btn) return;
  const key = maximized ? 'win_restore' : 'win_maximize';
  // data-i18n-title keeps applyStaticTranslations() from resetting the title on locale changes.
  btn.dataset.i18nTitle = key;
  btn.setAttribute('title', maximized ? t('win_restore') : t('win_maximize'));
  // Toggle button: the accessible name stays fixed, aria-pressed carries the state.
  btn.setAttribute('aria-label', t('win_maximize'));
  btn.setAttribute('aria-pressed', maximized ? 'true' : 'false');
}

async function syncMaxButton(win, btn) {
  try {
    setMaxButtonState(btn, Boolean(await win.isMaximized()));
  } catch {}
}

// Anything interactive inside a drag surface keeps its own mouse behaviour.
const NO_DRAG_SELECTOR =
  'button, a, input, select, textarea, label, [role="menu"], [role="menuitem"], [role="listbox"], ' +
  '[contenteditable="true"], .rig-search-box, #winControls, [data-no-drag]';

export function isWindowDragTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return !target.closest(NO_DRAG_SELECTOR);
}

// Tauri's data-tauri-drag-region only reacts when the mousedown target itself carries the
// attribute, so the header's children blocked it. One listener per surface covers the whole bar.
function bindDragSurface(el, win, btnMax) {
  el?.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !isWindowDragTarget(e.target)) return;
    e.preventDefault();
    if (e.detail === 2) {
      Promise.resolve()
        .then(() => win.toggleMaximize())
        .catch(() => {})
        .then(() => syncMaxButton(win, btnMax));
    } else {
      Promise.resolve()
        .then(() => win.startDragging())
        .catch(() => {});
    }
  });
}

export function bindWindowControls() {
  if (typeof document === 'undefined') return false;
  const container = document.getElementById('winControls');
  if (!isTauri()) {
    container?.classList.add('hidden');
    return false;
  }

  let win;
  try {
    win = window.__TAURI__.window.getCurrentWindow();
  } catch {
    container?.classList.add('hidden');
    return false;
  }
  if (!win) {
    container?.classList.add('hidden');
    return false;
  }

  const btnMin = document.getElementById('btnWinMin');
  const btnMax = document.getElementById('btnWinMax');
  const btnClose = document.getElementById('btnWinClose');

  if (container) {
    container.classList.remove('hidden');
    container.hidden = false;
  }
  document.documentElement?.classList?.add('is-desktop');

  bindDragSurface(document.getElementById('activeProjectToolbar'), win, btnMax);
  if (typeof document.querySelector === 'function') {
    bindDragSurface(document.querySelector('.rig-rail-brand-row'), win, btnMax);
  }

  btnMin?.addEventListener('click', async () => {
    try {
      await win.minimize();
    } catch {}
  });
  btnMax?.addEventListener('click', async () => {
    try {
      await win.toggleMaximize();
    } catch {}
    await syncMaxButton(win, btnMax);
  });
  btnClose?.addEventListener('click', async () => {
    try {
      await win.close();
    } catch {}
  });

  syncMaxButton(win, btnMax);
  if (typeof win.onResized === 'function') {
    try {
      Promise.resolve(win.onResized(() => syncMaxButton(win, btnMax))).catch(() => {});
    } catch {}
  }
  return true;
}
