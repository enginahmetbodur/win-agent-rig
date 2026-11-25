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

  if (titleEl) titleEl.textContent = title || t('confirm_title');
  if (msgEl) msgEl.textContent = message || '';
  okBtn.textContent = confirmLabel || t('confirm_ok');
  cancelBtn.textContent = cancelLabel || t('cfg_cancel');
  okBtn.className = danger ? 'rig-btn rig-btn-danger' : 'rig-btn rig-btn-primary';

  modal.classList.remove('hidden');

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (e) => {
      if (e.key === 'Escape') finish(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    document.addEventListener('keydown', onKey);
  });
}
