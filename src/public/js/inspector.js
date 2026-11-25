import { state, DEFAULT_MODELS, escapeHtml, formatTime } from './state.js';
import { t } from './i18n.js';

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
    ? (state.teamData.team.seats || []).find((s) => s.id === state.selectedSeatId)
    : null;

  if (!seat) {
    titleEl.textContent = t('inspector_title_default');
    subEl.textContent = t('inspector_sub_default');
    stopBtn.classList.add('hidden');
    resetBtn.classList.add('hidden');
    return;
  }

  const model = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  titleEl.textContent = `${seat.name} (${model})`;
  subEl.textContent = `${seat.role} • ${seat.current_action}`;
  resetBtn.classList.remove('hidden');

  if (seat.status === 'RUNNING') {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }
}

export function renderInspectorActivity() {
  const container = document.getElementById('inspectorActivity');
  if (!container) return;

  if (!state.teamData || !state.selectedSeatId) {
    container.innerHTML = `<div class="rig-text-muted text-center py-10 text-xs">${escapeHtml(
      t('insp_activity_empty')
    )}</div>`;
    return;
  }

  const logs = (state.teamData.activity_logs || []).filter(
    (l) => l.seat_id === state.selectedSeatId && l.event_type !== 'STDOUT'
  );

  if (logs.length === 0) {
    container.innerHTML = `<div class="rig-text-muted text-center py-10 text-xs">${escapeHtml(
      t('insp_activity_empty')
    )}</div>`;
    return;
  }

  const labelMap = {
    THOUGHT: { title: 'Thinking', tone: 'text-purple-600 dark:text-purple-300' },
    TOOL_CALL: { title: 'Tool Call', tone: 'text-amber-600 dark:text-amber-300' },
    BUS_ACTION: { title: 'Orchestration', tone: 'text-emerald-600 dark:text-emerald-300' },
    RESPONSE: { title: 'Response', tone: 'text-sky-600 dark:text-sky-300' },
    STATUS: { title: 'Status', tone: 'rig-text-secondary' },
    STDERR: { title: 'Warning', tone: 'text-rose-600 dark:text-rose-300' },
  };

  container.innerHTML = logs
    .map((l) => {
      const meta = labelMap[l.event_type] || {
        title: l.event_type,
        tone: 'rig-text-muted',
      };
      const cleanSummary = String(l.summary || '')
        .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
        .trim();
      if (!cleanSummary) return '';

      return `
        <div class="rig-surface rounded-xl p-2.5 space-y-1">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-bold tracking-wide ${meta.tone}">${escapeHtml(meta.title)}</span>
            <span class="rig-text-muted font-mono">${formatTime(l.created_at)}</span>
          </div>
          <div class="text-xs leading-relaxed break-words whitespace-pre-wrap rig-text-primary">${escapeHtml(
            cleanSummary
          )}</div>
        </div>
      `;
    })
    .filter(Boolean)
    .join('');

  container.scrollTop = container.scrollHeight;
}

export function renderInspectorFiles() {
  const container = document.getElementById('inspectorFiles');
  if (!container) return;

  if (!state.teamData || !state.selectedSeatId) {
    container.innerHTML = '';
    return;
  }

  const seats = state.teamData.team.seats || [];
  const seat = seats.find((s) => s.id === state.selectedSeatId);
  const lead = seats.find((s) => s.is_lead) || seats[0];
  if (!seat) {
    container.innerHTML = '';
    return;
  }

  const changes = seat.git_changes || [];
  const model = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  const branchName =
    !seat.is_lead && state.teamData.team.use_worktrees
      ? `rig/${state.teamData.team.id}/${seat.id}`
      : 'HEAD';

  container.innerHTML = `
    <div class="space-y-3">
      <div class="rig-surface rounded-xl p-3 space-y-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">CLI &amp; Model</span>
          <span class="font-mono font-bold" style="color: var(--accent-text)">${escapeHtml(
            seat.cli.toUpperCase()
          )} / ${escapeHtml(model)}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">Git Branch</span>
          <span class="font-mono font-semibold" style="color: var(--success-text)">${escapeHtml(
            branchName
          )}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="rig-text-muted">Reporting Line</span>
          <span class="font-semibold" style="color: var(--warn-text)">${
            seat.is_lead ? 'Product Owner (You)' : `${escapeHtml(lead?.name || 'Manager')}`
          }</span>
        </div>
      </div>
      <div class="rig-surface rounded-xl p-3">
        <div class="text-[11px] font-semibold rig-text-muted mb-1">Worktree Directory</div>
        <code class="text-xs break-all select-all" style="color: var(--accent-text)">${escapeHtml(
          seat.worktree_path || '-'
        )}</code>
      </div>
      <div class="rig-surface rounded-xl p-3">
        <div class="text-xs font-semibold rig-text-secondary mb-2">Changed Files (git status)</div>
        ${
          changes.length > 0
            ? `<ul class="space-y-1 font-mono text-xs" style="color: var(--warn-text)">${changes
                .map((c) => `<li>${escapeHtml(c)}</li>`)
                .join('')}</ul>`
            : `<div class="text-xs rig-text-muted">Clean (no local edits)</div>`
        }
      </div>
    </div>
  `;
}
