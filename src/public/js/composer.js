// Chat composer wiring and chat focus helper (moved verbatim from main.js).
import { fetchJson } from './api.js';
import { state } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { renderChatTargets, renderChatStream } from './chat.js';
import { openInspector, closeInspector } from './layout.js';

// True when the user is typing in an input other than the composer (do not steal focus).
function isTypingElsewhere() {
  const el = typeof document !== 'undefined' ? document.activeElement : null;
  if (!el || el.id === 'chatInput') return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

export function focusChatOnSeat(
  seatId,
  { openRightPanel = false, notify = false, questionId = '' } = {}
) {
  if (!state.teamData || !seatId) return;
  const seats = state.teamData.team?.seats || [];
  const seat = seats.find((s) => s.id === seatId);
  if (!seat) return;

  state.chatTargetSeatId = seat.id;
  renderChatTargets();
  renderChatStream();

  if (openRightPanel) {
    // An escalation's answer box lives in the inbox: keep the drawer off it and focus the answer box.
    const ansInput = questionId ? document.getElementById(`ansInput-${questionId}`) : null;
    if (ansInput) {
      closeInspector();
      ansInput.focus();
    } else if (!isTypingElsewhere()) {
      openInspector(seat.id, 'chat');
      document.getElementById('chatInput')?.focus();
    }
  }

  if (notify) {
    showToast(t('toast_agent_asking', { name: seat.name }), 'warning');
  }
}

export function bindComposer() {
  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');
  const chatResizer = document.getElementById('chatComposerResizer');
  const btnExpandChat = document.getElementById('btnExpandChatInput');
  const CHAT_MIN_H = 44;
  const getChatMaxH = () => Math.max(220, Math.round((window.innerHeight || 900) * 0.55));
  let manualChatHeight = null;

  const setChatInputHeight = (px, { save = false } = {}) => {
    if (!chatInput) return;
    const clamped = Math.min(getChatMaxH(), Math.max(CHAT_MIN_H, Math.round(px)));
    chatInput.style.height = `${clamped}px`;
    if (save) {
      manualChatHeight = clamped;
      try {
        window.localStorage?.setItem('rig-chat-input-h', String(clamped));
      } catch {}
    }
  };

  try {
    const savedH = Number(window.localStorage?.getItem('rig-chat-input-h'));
    if (savedH >= CHAT_MIN_H) {
      setChatInputHeight(savedH, { save: true });
    }
  } catch {}

  chatResizer?.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !chatInput) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = chatInput.getBoundingClientRect().height || CHAT_MIN_H;
    chatResizer.setPointerCapture?.(e.pointerId);
    chatResizer.classList.add('is-dragging');
    const onMove = (ev) => {
      setChatInputHeight(startH + (startY - ev.clientY), { save: true });
    };
    const onUp = () => {
      chatResizer.removeEventListener('pointermove', onMove);
      chatResizer.removeEventListener('pointerup', onUp);
      chatResizer.removeEventListener('pointercancel', onUp);
      chatResizer.classList.remove('is-dragging');
    };
    chatResizer.addEventListener('pointermove', onMove);
    chatResizer.addEventListener('pointerup', onUp);
    chatResizer.addEventListener('pointercancel', onUp);
  });

  btnExpandChat?.addEventListener('click', () => {
    if (!chatInput) return;
    const cur = chatInput.getBoundingClientRect().height || CHAT_MIN_H;
    setChatInputHeight(cur > 160 ? CHAT_MIN_H : 260, { save: true });
  });

  chatInput?.addEventListener('input', () => {
    const minH = manualChatHeight || CHAT_MIN_H;
    chatInput.style.height = 'auto';
    setChatInputHeight(Math.max(minH, chatInput.scrollHeight));
  });

  document.getElementById('chatTargetSelect')?.addEventListener('change', (e) => {
    state.chatTargetSeatId = e.target.value || null;
    const seats = state.teamData?.team?.seats || [];
    const activeSeat = seats.find((s) => s.id === state.chatTargetSeatId) || null;
    if (chatInput) {
      chatInput.placeholder = activeSeat
        ? t('chat_input_agent_ph', { name: activeSeat.name })
        : t('chat_input_ph');
    }
    renderChatStream();
  });
  chatInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      chatForm?.requestSubmit();
    }
  });
  // Activity feed entries (inbox.js) ask for a seat's conversation through this event.
  document.addEventListener('rig:open-chat', (e) => {
    const seatId = e?.detail?.seatId;
    if (seatId) focusChatOnSeat(seatId, { openRightPanel: true });
  });

  let sending = false;
  chatForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sending || !chatInput) return;
    const text = chatInput.value.trim();
    if (!text || !state.activeTeamId) return;
    const targetSeatId =
      state.chatTargetSeatId || document.getElementById('chatTargetSelect')?.value;
    const sendBtn = document.getElementById('chatSendBtn');
    sending = true;
    if (sendBtn) sendBtn.disabled = true;
    try {
      const res = await fetchJson(`/api/teams/${state.activeTeamId}/chat`, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          target_seat_id: targetSeatId,
          project_id: state.activeProjectId || '',
        }),
      });
      // Clear only after the server accepted it, and only if the user has not typed on meanwhile.
      if (chatInput.value.trim() === text) chatInput.value = '';
      // Show the conversation the answer will land in; opening the drawer moves focus to its
      // close button, so give it back to the composer unless the user went to another field.
      const seatId = res?.target_seat?.id || targetSeatId;
      if (seatId) {
        const keepComposerFocus = !isTypingElsewhere();
        openInspector(seatId, 'chat');
        if (keepComposerFocus) chatInput.focus();
      }
    } catch (err) {
      // The text stays in the box so it can be sent again.
      showToast(t('toast_chat_send_failed', { error: err?.message || t('request_failed') }), 'error');
    } finally {
      sending = false;
      // renderChatTargets owns the "no team" disabled state; do not re-enable over it.
      if (sendBtn) sendBtn.disabled = Boolean(chatInput.disabled);
    }
  });
}
