// Collapsible primary icon rail (68px <-> 220px). The state persists in localStorage.
import { t } from './i18n.js';

export const RAIL_STORAGE_KEY = 'rig-rail-expanded';

export function readRailExpanded(storage) {
  try {
    return storage.getItem(RAIL_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeRailExpanded(storage, expanded) {
  try {
    storage.setItem(RAIL_STORAGE_KEY, expanded ? '1' : '0');
  } catch {}
}

export function applyRailExpanded(expanded, doc = document) {
  doc.getElementById('primaryIconRail')?.classList.toggle('is-expanded', Boolean(expanded));
  const btn = doc.getElementById('btnRailToggle');
  if (!btn) return;
  const key = expanded ? 'rail_collapse' : 'rail_expand';
  btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  // The data-i18n-* twins keep applyStaticTranslations() in step on locale changes.
  btn.dataset.i18nTitle = key;
  btn.dataset.i18nAriaLabel = key;
  btn.setAttribute('title', t(key));
  btn.setAttribute('aria-label', t(key));
}

function railStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function bindRail() {
  if (typeof document === 'undefined') return;
  const storage = railStorage();
  let expanded = readRailExpanded(storage);
  applyRailExpanded(expanded);
  document.getElementById('btnRailToggle')?.addEventListener('click', () => {
    expanded = !expanded;
    applyRailExpanded(expanded);
    writeRailExpanded(storage, expanded);
  });
}
