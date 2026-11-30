// Focus handling shared by every dialog and drawer (M4): opening moves focus inside, Tab and
// Shift+Tab stay inside, Escape closes the top-most layer only, closing restores focus to the opener.

// Pure: index of the next element in a focus cycle of `count` elements. Wraps both ways; when
// focus is outside the cycle (current -1 / out of range) Tab goes to the first, Shift+Tab to the last.
export function nextFocusIndex(count, current, backwards = false) {
  if (!(count > 0)) return -1;
  if (!Number.isInteger(current) || current < 0 || current >= count) {
    return backwards ? count - 1 : 0;
  }
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
  'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Focusable descendants of `container` in DOM order, skipping hidden ones. */
export function focusableIn(container) {
  const all = Array.from(container?.querySelectorAll?.(FOCUSABLE) || []);
  return all.filter((el) => !el.hidden && !el.closest?.('.hidden'));
}

// Open traps, bottom to top; only the top one handles keys.
const stack = [];

/**
 * Traps focus in `container` and returns `release({ restoreFocus = true })`.
 * Options: `initialFocus` (element or function; default the first focusable), `onEscape` (called
 * when Escape is pressed and this trap is on top; without it Escape is left to other handlers),
 * `focusables` (array or function; default the container's focusable descendants, read on each
 * Tab so re-rendered content works), `returnFocusTo` (default the element focused at open).
 */
export function trapFocus(container, { initialFocus, onEscape, focusables, returnFocusTo, doc } = {}) {
  const d = doc || globalThis.document;
  const opener = returnFocusTo !== undefined ? returnFocusTo : d?.activeElement || null;
  const list = () => {
    const els = typeof focusables === 'function' ? focusables() : focusables;
    return (els || focusableIn(container)).filter(Boolean);
  };
  const entry = {};
  const onKey = (e) => {
    if (stack[stack.length - 1] !== entry) return;
    if (e.key === 'Escape') {
      if (!onEscape) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      onEscape(e);
    } else if (e.key === 'Tab') {
      const els = list();
      // Nothing focusable (container hidden or empty): never swallow Tab for the whole page.
      if (els.length === 0) return;
      e.preventDefault?.();
      const idx = nextFocusIndex(els.length, els.indexOf(d?.activeElement), Boolean(e.shiftKey));
      els[idx]?.focus?.();
    }
  };
  stack.push(entry);
  d?.addEventListener?.('keydown', onKey);
  const first = typeof initialFocus === 'function' ? initialFocus() : initialFocus || list()[0];
  first?.focus?.();

  let released = false;
  return function release({ restoreFocus = true } = {}) {
    if (released) return;
    released = true;
    d?.removeEventListener?.('keydown', onKey);
    const i = stack.indexOf(entry);
    if (i !== -1) stack.splice(i, 1);
    if (restoreFocus && opener && opener.isConnected !== false) opener.focus?.();
  };
}
