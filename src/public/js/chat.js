import { state, escapeHtml, renderSafeMarkdown, formatTime } from './state.js';
import { t, getLocale } from './i18n.js';
import { icon } from './icons.js';

/**
 * Returns only direct User <-> Selected Agent messages so inter-agent
 * TASK_ASSIGN / QUESTION / ANSWER / REPORT traffic never spams the chat pane.
 */
export function filterMessagesForSeat(messages = [], seatId = '') {
  if (!seatId || !Array.isArray(messages)) return [];
  return messages.filter(
    (m) =>
      (m.sender_type === 'USER' && m.recipient_seat_id === seatId) ||
      // A system notice belongs to the whole team: every conversation shows it.
      (m.sender_type === 'SYSTEM' && (!m.recipient_seat_id || m.recipient_seat_id === seatId)) ||
      (m.recipient_type === 'USER' && m.sender_seat_id === seatId)
  );
}

/**
 * Resolves which agent seat should receive Command & Chat focus when an
 * escalation event arrives (`NEW_MESSAGE` ESCALATION or `QUESTION_UPDATED` ESCALATED_TO_USER).
 */
export function resolveEscalationTargetSeatId(teamData, eventPayload) {
  const seats = teamData?.team?.seats || [];
  if (seats.length === 0 || !eventPayload) return null;

  if (
    eventPayload.message_type === 'ESCALATION' &&
    eventPayload.sender_seat_id &&
    seats.some((s) => s.id === eventPayload.sender_seat_id)
  ) {
    return eventPayload.sender_seat_id;
  }

  const fromSeat = seats.find((s) => s.id === eventPayload.from_seat_id) || null;
  const leadSeat = seats.find((s) => s.is_lead) || seats[0] || null;
  // Answers go to the seat that asked (a worker or sub-agent may ask the user directly);
  // an unknown asker falls back to the lead.
  if (fromSeat) return fromSeat.id;
  return leadSeat ? leadSeat.id : null;
}

export function renderChatTargets() {
  const sel = document.getElementById('chatTargetSelect');
  const input = document.getElementById('chatInput');
  const sendBtn = document.getElementById('chatSendBtn');
  if (!sel) return;

  const allSeats = state.teamData?.team?.seats || [];
  const seats = allSeats.filter((s) => !s.is_ephemeral || (s.status !== 'CLOSED' && !s.closed_at));
  if (!state.teamData || seats.length === 0) {
    state.chatTargetSeatId = null;
    sel.innerHTML = `<option value="">${escapeHtml(t('unassigned_team'))}</option>`;
    sel.disabled = true;
    if (input) {
      input.disabled = true;
      input.placeholder = t('chat_no_team_ph');
    }
    if (sendBtn) sendBtn.disabled = true;
    return;
  }

  sel.disabled = false;
  if (input) input.disabled = false;
  if (sendBtn) sendBtn.disabled = false;

  const openEscalated = (state.teamData.questions || []).filter(
    (q) => q.status === 'ESCALATED_TO_USER'
  );
  const escalatingSeatIds = new Set(
    openEscalated
      .map((q) => resolveEscalationTargetSeatId(state.teamData, q))
      .filter(Boolean)
  );

  const lead = seats.find((s) => s.is_lead) || seats[0];
  const currentValid =
    state.chatTargetSeatId && seats.some((s) => s.id === state.chatTargetSeatId)
      ? state.chatTargetSeatId
      : null;
  const firstEscalating = [...escalatingSeatIds][0] || null;
  const nextTargetId = currentValid || firstEscalating || lead?.id || seats[0]?.id || null;
  state.chatTargetSeatId = nextTargetId;

  sel.innerHTML = seats
    .map((s) => {
      const escPrefix = escalatingSeatIds.has(s.id) ? '[?] ' : '';
      const rolePrefix = s.is_lead
        ? `[${t('chat_prefix_lead')}] `
        : s.is_ephemeral
          ? `[${t('chat_prefix_sub')}] `
          : '';
      return `<option value="${escapeHtml(s.id)}">${escapeHtml(escPrefix + rolePrefix + s.name)} (${escapeHtml(
        s.model || String(s.cli || '').toUpperCase()
      )})</option>`;
    })
    .join('');

  if (nextTargetId) {
    sel.value = nextTargetId;
  }

  const activeSeat = seats.find((s) => s.id === nextTargetId) || lead;
  if (input && activeSeat) {
    input.placeholder = t('chat_input_agent_ph', { name: activeSeat.name });
  }
}

// Most messages rendered in the chat pane (the last N of the current filter).
export const CHAT_RENDER_CAP = 500;

// Pure: true when `nextIds` only grew at the end of `prevIds` (or is unchanged), so the rendered
// nodes can stay and only the new tail is appended. An empty / missing previous list, a changed
// first id, a change in the middle or a missing id all force a full render.
export function isAppendOnly(prevIds, nextIds) {
  if (!Array.isArray(prevIds) || !Array.isArray(nextIds)) return false;
  if (prevIds.length === 0 || nextIds.length < prevIds.length) return false;
  for (let i = 0; i < prevIds.length; i++) {
    if (prevIds[i] == null || prevIds[i] !== nextIds[i]) return false;
  }
  for (let i = prevIds.length; i < nextIds.length; i++) {
    if (nextIds[i] == null) return false;
  }
  return true;
}

// Pure: the user is "at the bottom" when the scroll position is within `threshold` px of it.
export function shouldStickToBottom({ scrollTop = 0, clientHeight = 0, scrollHeight = 0 } = {}, threshold = 40) {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

// Pure: the seat's direct-chat messages (`all`) and the capped tail that is rendered (`visible`).
export function visibleChatMessages(messages, seatId, cap = CHAT_RENDER_CAP) {
  const all = filterMessagesForSeat(messages || [], seatId || '');
  const visible = all.length > cap ? all.slice(all.length - cap) : all;
  return { all, visible };
}

function renderChatMessageHtml(m, seatsMap) {
  if (m.sender_type === 'SYSTEM') {
    return `<div class="rig-chat-system" role="note" data-msg-id="${escapeHtml(String(m.id ?? ''))}">
          <span class="rig-chat-system-sender">${escapeHtml(t('chat_system_sender'))}</span>
          <span class="rig-chat-system-text">${escapeHtml(String(m.content || ''))}</span>
          <span class="rig-chat-system-time font-mono">${formatTime(m.created_at)}</span>
        </div>`;
  }
  const senderSeat = seatsMap[m.sender_seat_id];
  const recipientSeat = seatsMap[m.recipient_seat_id];
  const isUser = m.sender_type === 'USER';

  let borderStyle = 'border: 1px solid var(--border-default); background-color: var(--bg-surface);';
  let headerBadge = '';

  if (isUser) {
    borderStyle =
      'border: 1px solid var(--accent-border); background-color: var(--accent-soft); margin-left: 1rem;';
    headerBadge = `<span class="font-semibold" style="color: var(--accent-text)">${escapeHtml(
      t('activity_you')
    )}</span> <span class="rig-text-muted">→ ${escapeHtml(recipientSeat?.name || t('inbox_unknown_agent'))}</span>`;
  } else if (m.message_type === 'ESCALATION') {
    borderStyle = 'border: 1px solid var(--danger-border); background-color: var(--danger-soft);';
    headerBadge = `<span class="font-bold" style="color: var(--danger-text)">${escapeHtml(
      senderSeat?.name || t('fallback_manager')
    )}</span>`;
  } else {
    headerBadge = `<span class="font-semibold rig-text-primary">${escapeHtml(
      senderSeat?.name || t('inbox_unknown_agent')
    )} <span class="font-mono text-[10px] rig-text-muted">(${escapeHtml(
      senderSeat?.model || String(senderSeat?.cli || '').toUpperCase()
    )})</span></span>`;
  }

  return `<div class="rounded-xl p-2.5 text-xs space-y-1.5" data-msg-id="${escapeHtml(String(m.id ?? ''))}" style="${borderStyle}">
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <div class="truncate">${headerBadge}</div>
            <span class="rig-text-muted font-mono shrink-0">${formatTime(m.created_at)}</span>
          </div>
          <div class="rig-md leading-relaxed">${renderSafeMarkdown(m.content)}</div>
        </div>`;
}

export function renderChatStream() {
  const container = document.getElementById('chatStream');
  if (!container) return;

  if (!state.teamData) {
    container.__rigChat = null;
    container.innerHTML = `
      <div class="h-full flex flex-col items-center justify-center text-center p-6 rig-text-muted space-y-2.5">
        <div class="w-10 h-10 rounded-xl rig-surface-alt flex items-center justify-center">
          ${icon('users', 'w-5 h-5')}
        </div>
        <p class="text-xs font-semibold rig-text-primary">${escapeHtml(t('chat_no_team_title'))}</p>
        <p class="text-xs rig-text-muted max-w-xs leading-relaxed">${escapeHtml(t('chat_no_team_desc'))}</p>
      </div>
    `;
    return;
  }

  const seats = state.teamData.team?.seats || [];
  const seatsMap = Object.fromEntries(seats.map((s) => [s.id, s]));
  const targetSeatId =
    state.chatTargetSeatId || document.getElementById('chatTargetSelect')?.value || '';
  const targetSeat = seatsMap[targetSeatId] || seats.find((s) => s.is_lead) || seats[0] || null;
  const { all, visible } = visibleChatMessages(state.teamData.messages || [], targetSeat?.id || '');

  if (all.length === 0) {
    container.__rigChat = null;
    const emptyTitle =
      targetSeat && !targetSeat.is_lead
        ? t('chat_agent_empty_title', { name: targetSeat.name })
        : t('chat_empty_title');
    const emptyDesc = targetSeat
      ? targetSeat.is_lead
        ? t('chat_empty_desc')
        : t('chat_agent_empty_desc', { name: targetSeat.name })
      : t('chat_empty_desc');

    container.innerHTML = `
      <div class="h-full flex flex-col items-center justify-center text-center p-6 rig-text-muted space-y-2.5">
        <div class="w-10 h-10 rounded-xl rig-surface-alt flex items-center justify-center" style="color: var(--accent-text)">
          ${icon(targetSeat?.is_lead ? 'crown' : 'message', 'w-5 h-5')}
        </div>
        <p class="text-xs font-semibold rig-text-primary">${escapeHtml(emptyTitle)}</p>
        <p class="text-xs rig-text-muted max-w-xs leading-relaxed">${escapeHtml(emptyDesc)}</p>
      </div>
    `;
    return;
  }

  // The filter key: the conversation (seat) and the locale (labels are translated in the nodes).
  const seatKey = targetSeat?.id || '';
  const key = `${seatKey}|${getLocale()}`;
  const ids = all.map((m) => m.id);
  const prev = container.__rigChat;
  // A hidden pane (drawer closed / other tab) has no layout: remember to land at the bottom once shown.
  const hidden = !container.clientHeight;
  const stick = Boolean(prev?.pendingBottom) || shouldStickToBottom(container);

  if (
    prev &&
    prev.key === key &&
    container.children?.length === prev.rendered &&
    isAppendOnly(prev.ids, ids)
  ) {
    const added = all.slice(prev.ids.length);
    if (added.length > 0) {
      container.insertAdjacentHTML('beforeend', added.map((m) => renderChatMessageHtml(m, seatsMap)).join(''));
      while (container.children.length > CHAT_RENDER_CAP && container.firstElementChild) {
        container.firstElementChild.remove();
      }
    }
    if (stick) container.scrollTop = container.scrollHeight;
    container.__rigChat = { key, ids, rendered: container.children.length, pendingBottom: stick && hidden };
    return;
  }

  container.innerHTML = visible.map((m) => renderChatMessageHtml(m, seatsMap)).join('');
  // A different conversation opens at its latest message; otherwise keep the user's scroll position.
  const toBottom = stick || !prev || prev.key.split('|')[0] !== seatKey;
  if (toBottom) container.scrollTop = container.scrollHeight;
  container.__rigChat = { key, ids, rendered: visible.length, pendingBottom: toBottom && hidden };
}
