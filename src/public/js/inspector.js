import { state, DEFAULT_MODELS, escapeHtml, formatTime } from './state.js';
import { t, getLocale } from './i18n.js';
import { isAppendOnly, shouldStickToBottom } from './chat.js';

// Most activity entries rendered for the selected seat (the last N).
export const INSPECTOR_ACTIVITY_CAP = 300;

const ACTIVITY_LABELS = {
  THOUGHT: { label: () => t('phase_label_THOUGHT'), tone: 'rig-tone-review' },
  TOOL_CALL: { label: () => t('insp_ev_TOOL_CALL'), tone: 'rig-tone-warn' },
  BUS_ACTION: { label: () => t('insp_ev_BUS_ACTION'), tone: 'rig-tone-success' },
  RESPONSE: { label: () => t('insp_ev_RESPONSE'), tone: 'rig-tone-subagent' },
  STATUS: { label: () => t('insp_ev_STATUS'), tone: 'rig-text-secondary' },
  STDERR: { label: () => t('insp_ev_STDERR'), tone: 'rig-tone-danger' },
};

const cliLabel = (cli) => String(cli || '').toUpperCase();
const seatModel = (seat) => seat.model || DEFAULT_MODELS[seat.cli] || seat.cli || '';

function cleanActivitySummary(l) {
  return String(l.summary || '')
    .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
    .trim();
}

function renderActivityEntryHtml(l) {
  const known = ACTIVITY_LABELS[l.event_type];
  const title = known ? known.label() : String(l.event_type || '');
  const tone = known ? known.tone : 'rig-text-muted';
  return `<div class="rig-surface rounded-xl p-2.5 space-y-1" data-log-id="${escapeHtml(String(l.id ?? ''))}">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-bold tracking-wide ${tone}">${escapeHtml(title)}</span>
            <span class="rig-text-muted font-mono">${formatTime(l.created_at)}</span>
          </div>
          <div class="text-xs leading-relaxed break-words whitespace-pre-wrap rig-text-primary">${escapeHtml(
            cleanActivitySummary(l)
          )}</div>
        </div>`;
}

export function renderInspector() {
  renderInspectorHeader();
  renderInspectorActivity();
  renderInspectorFiles();

  const termEl = document.getElementById('inspectorTerminal');
  if (termEl) {
    termEl.textContent =
      (state.selectedSeatId && state.terminalBuffers[state.selectedSeatId]) ||
      t('insp_terminal_empty');
  }
}

export function renderInspectorHeader() {
  const titleEl = document.getElementById('inspectorTitle');
  const subEl = document.getElementById('inspectorSubtitle');
  const stopBtn = document.getElementById('btnStopSeat');
  const resetBtn = document.getElementById('btnResetSeat');
  if (!titleEl || !subEl || !stopBtn || !resetBtn) return;

  const seat = state.teamData
    ? (state.teamData.team?.seats || []).find((s) => s.id === state.selectedSeatId)
    : null;

  if (!seat) {
    titleEl.textContent = t('inspector_title_default');
    subEl.textContent = t('inspector_sub_default');
    stopBtn.classList.add('hidden');
    resetBtn.classList.add('hidden');
    return;
  }

  const model = seatModel(seat);
  titleEl.textContent = model ? `${seat.name} (${model})` : seat.name;
  subEl.textContent = [seat.role, seat.current_action].filter(Boolean).join(' • ');
  resetBtn.classList.remove('hidden');

  if (seat.status === 'RUNNING') {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }
}

function renderActivityEmpty(container) {
  container.__rigActivity = null;
  container.innerHTML = `<div class="rig-text-muted text-center py-10 text-xs">${escapeHtml(
    t('insp_activity_empty')
  )}</div>`;
}

export function renderInspectorActivity() {
  const container = document.getElementById('inspectorActivity');
  if (!container) return;

  if (!state.teamData || !state.selectedSeatId) {
    renderActivityEmpty(container);
    return;
  }

  const logs = (state.teamData.activity_logs || []).filter(
    (l) => l.seat_id === state.selectedSeatId && l.event_type !== 'STDOUT' && cleanActivitySummary(l)
  );

  if (logs.length === 0) {
    renderActivityEmpty(container);
    return;
  }

  const key = `${state.selectedSeatId}|${getLocale()}`;
  const ids = logs.map((l) => l.id);
  const prev = container.__rigActivity;
  // A hidden pane (drawer closed / other tab) has no layout: remember to land at the bottom once shown.
  const hidden = !container.clientHeight;
  const stick = Boolean(prev?.pendingBottom) || shouldStickToBottom(container);

  if (prev && prev.key === key && container.children?.length === prev.rendered && isAppendOnly(prev.ids, ids)) {
    const added = logs.slice(prev.ids.length);
    if (added.length > 0) {
      container.insertAdjacentHTML('beforeend', added.map(renderActivityEntryHtml).join(''));
      while (container.children.length > INSPECTOR_ACTIVITY_CAP && container.firstElementChild) {
        container.firstElementChild.remove();
      }
    }
    if (stick) container.scrollTop = container.scrollHeight;
    container.__rigActivity = { key, ids, rendered: container.children.length, pendingBottom: stick && hidden };
    return;
  }

  const visible =
    logs.length > INSPECTOR_ACTIVITY_CAP ? logs.slice(logs.length - INSPECTOR_ACTIVITY_CAP) : logs;
  container.innerHTML = visible.map(renderActivityEntryHtml).join('');
  // Another seat opens at its latest entry; otherwise keep the user's scroll position.
  const toBottom = stick || !prev || prev.key.split('|')[0] !== state.selectedSeatId;
  if (toBottom) container.scrollTop = container.scrollHeight;
  container.__rigActivity = { key, ids, rendered: visible.length, pendingBottom: toBottom && hidden };
}

export function renderInspectorFiles() {
  const container = document.getElementById('inspectorFiles');
  if (!container) return;

  if (!state.teamData || !state.selectedSeatId) {
    container.innerHTML = '';
    return;
  }

  const seats = state.teamData.team?.seats || [];
  const seat = seats.find((s) => s.id === state.selectedSeatId);
  const lead = seats.find((s) => s.is_lead) || seats[0];
  if (!seat) {
    container.innerHTML = '';
    return;
  }

  const changes = seat.git_changes || [];
  const model = seatModel(seat);
  const branchName =
    !seat.is_lead && state.teamData.team.use_worktrees
      ? `rig/${state.teamData.team.id}/${seat.id}`
      : 'HEAD';

  container.innerHTML = `
    <div class="space-y-3">
      <div class="rig-surface rounded-xl p-3 space-y-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">${escapeHtml(t('insp_cli_model'))}</span>
          <span class="font-mono font-bold" style="color: var(--accent-text)">${escapeHtml(
            cliLabel(seat.cli) || '-'
          )} / ${escapeHtml(model || '-')}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">${escapeHtml(t('insp_git_branch'))}</span>
          <span class="font-mono font-semibold rig-tone-success">${escapeHtml(
            branchName
          )}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">${escapeHtml(t('insp_reporting_line'))}</span>
          <span class="font-semibold rig-tone-warn">${escapeHtml(
            seat.is_lead ? t('user_node_title') : lead?.name || t('fallback_manager')
          )}</span>
        </div>
      </div>
      <div class="rig-surface rounded-xl p-3">
        <div class="text-[11px] font-semibold rig-text-muted mb-1">${escapeHtml(t('insp_worktree_dir'))}</div>
        <code class="text-xs break-all select-all" style="color: var(--accent-text)">${escapeHtml(
          seat.worktree_path || '-'
        )}</code>
      </div>
      <div class="rig-surface rounded-xl p-3">
        <div class="text-xs font-semibold rig-text-secondary mb-2">${escapeHtml(t('insp_changed_files'))}</div>
        ${
          changes.length > 0
            ? `<ul class="space-y-1 font-mono text-xs rig-tone-warn">${changes
                .map((c) => `<li>${escapeHtml(c)}</li>`)
                .join('')}</ul>`
            : `<div class="text-xs rig-text-muted">${escapeHtml(t('insp_clean'))}</div>`
        }
      </div>
    </div>
  `;
}
