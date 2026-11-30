import { state, escapeHtml, renderSafeMarkdown, formatTime } from './state.js';
import { t } from './i18n.js';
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
  if (fromSeat?.is_lead) return fromSeat.id;
  if (leadSeat) return leadSeat.id;
  return fromSeat?.id || null;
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
      const rolePrefix = s.is_lead ? '[Lead] ' : s.is_ephemeral ? '[Sub] ' : '';
      return `<option value="${escapeHtml(s.id)}">${escapeHtml(escPrefix + rolePrefix + s.name)} (${escapeHtml(
        s.model || s.cli.toUpperCase()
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

export function renderChatStream() {
  const container = document.getElementById('chatStream');
  if (!container) return;

  if (!state.teamData) {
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

  const seats = state.teamData.team.seats || [];
  const seatsMap = Object.fromEntries(seats.map((s) => [s.id, s]));
  const targetSeatId =
    state.chatTargetSeatId || document.getElementById('chatTargetSelect')?.value || '';
  const targetSeat = seatsMap[targetSeatId] || seats.find((s) => s.is_lead) || seats[0] || null;
  const messages = filterMessagesForSeat(state.teamData.messages || [], targetSeat?.id || '');

  if (messages.length === 0) {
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

  container.innerHTML = messages
    .map((m) => {
      const senderSeat = seatsMap[m.sender_seat_id];
      const recipientSeat = seatsMap[m.recipient_seat_id];
      const isUser = m.sender_type === 'USER';

      let borderStyle = 'border: 1px solid var(--border-default); background-color: var(--bg-surface);';
      let headerBadge = '';

      if (isUser) {
        borderStyle =
          'border: 1px solid var(--accent-border); background-color: var(--accent-soft); margin-left: 1rem;';
        headerBadge = `<span class="font-semibold" style="color: var(--accent-text)">You</span> <span class="rig-text-muted">→ ${escapeHtml(
          recipientSeat?.name || 'Agent'
        )}</span>`;
      } else if (m.message_type === 'ESCALATION') {
        borderStyle = 'border: 1px solid var(--danger-border); background-color: var(--danger-soft);';
        headerBadge = `<span class="font-bold" style="color: var(--danger-text)">${escapeHtml(
          senderSeat?.name || 'Manager'
        )}</span>`;
      } else {
        headerBadge = `<span class="font-semibold rig-text-primary">${escapeHtml(
          senderSeat?.name || 'Agent'
        )} <span class="font-mono text-[10px] rig-text-muted">(${escapeHtml(
          senderSeat?.model || senderSeat?.cli?.toUpperCase() || ''
        )})</span></span>`;
      }

      return `
        <div class="rounded-xl p-2.5 text-xs space-y-1.5" style="${borderStyle}">
          <div class="flex items-center justify-between gap-2 text-[11px]">
            <div class="truncate">${headerBadge}</div>
            <span class="rig-text-muted font-mono shrink-0">${formatTime(m.created_at)}</span>
          </div>
          <div class="rig-md leading-relaxed">${renderSafeMarkdown(m.content)}</div>
        </div>
      `;
    })
    .join('');

  container.scrollTop = container.scrollHeight;
}
