import { escapeHtml } from './state.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

export function showToast(message, type = 'info', durationMs = 3800) {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  const iconName =
    type === 'success'
      ? 'check-circle'
      : type === 'error'
      ? 'alert'
      : type === 'warning'
      ? 'bell'
      : 'layers';
  toast.className = `rig-toast rig-toast-${type}`;
  toast.innerHTML = `
    <span class="rig-toast-icon">${icon(iconName, 'w-4 h-4')}</span>
    <span class="rig-toast-msg">${escapeHtml(message)}</span>
    <button type="button" class="rig-toast-close" aria-label="Close">${icon('x', 'w-3.5 h-3.5')}</button>
  `;

  const dismiss = () => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 180);
  };

  toast.querySelector('.rig-toast-close')?.addEventListener('click', dismiss);
  container.appendChild(toast);

  if (durationMs > 0) {
    setTimeout(dismiss, durationMs);
  }
}

// Pure: index of the next element in a focus cycle of `count` elements. Wraps both ways; when
// focus is outside the cycle (current -1 / out of range) Tab goes to the first, Shift+Tab to the last.
export function nextFocusIndex(count, current, backwards = false) {
  if (!(count > 0)) return -1;
  if (!Number.isInteger(current) || current < 0 || current >= count) {
    return backwards ? count - 1 : 0;
  }
  return backwards ? (current - 1 + count) % count : (current + 1) % count;
}

// The open dialog's settle function: a new dialog settles it with `false` first, so one click can
// never resolve two promises (and a delete request is never sent twice).
let pendingConfirm = null;

export function showConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = true,
} = {}) {
  const modal = document.getElementById('confirmModal');
  const titleEl = document.getElementById('confirmModalTitle');
  const msgEl = document.getElementById('confirmModalMessage');
  const okBtn = document.getElementById('btnConfirmOk');
  const cancelBtn = document.getElementById('btnConfirmCancel');
  const closeBtn = document.getElementById('btnCloseConfirmModal');

  if (!modal || !okBtn || !cancelBtn) {
    return Promise.resolve(true);
  }

  // Re-entry: settle the open dialog without restoring its focus; this one inherits its opener.
  let returnFocusTo = document.activeElement || null;
  if (pendingConfirm) {
    returnFocusTo = pendingConfirm.returnFocusTo;
    pendingConfirm.settle(false, { restoreFocus: false });
  }

  if (titleEl) titleEl.textContent = title || t('confirm_title');
  if (msgEl) msgEl.textContent = message || '';
  okBtn.textContent = confirmLabel || t('confirm_ok');
  cancelBtn.textContent = cancelLabel || t('cfg_cancel');
  okBtn.className = danger ? 'rig-btn rig-btn-danger' : 'rig-btn rig-btn-primary';

  modal.classList.remove('hidden');

  // DOM order of the dialog's focusable controls (header close, Cancel, OK).
  const focusables = [closeBtn, cancelBtn, okBtn].filter(Boolean);

  return new Promise((resolve) => {
    let settled = false;
    const settle = (val, { restoreFocus = true } = {}) => {
      if (settled) return;
      settled = true;
      if (pendingConfirm?.settle === settle) pendingConfirm = null;
      modal.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      document.removeEventListener('keydown', onKey);
      if (restoreFocus && returnFocusTo && returnFocusTo.isConnected !== false) {
        returnFocusTo.focus?.();
      }
      resolve(val);
    };
    const onOk = () => settle(true);
    const onCancel = () => settle(false);
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        settle(false);
      } else if (e.key === 'Tab') {
        // Keep focus inside the dialog.
        e.preventDefault?.();
        const idx = nextFocusIndex(focusables.length, focusables.indexOf(document.activeElement), e.shiftKey);
        focusables[idx]?.focus?.();
      }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey);
    pendingConfirm = { settle, returnFocusTo };

    (danger ? cancelBtn : okBtn).focus?.();
  });
}
