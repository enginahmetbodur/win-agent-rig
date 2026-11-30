// Workspace mission card, lanes view and graph/lanes mode switch (moved verbatim from main.js).
import {
  state,
  CLI_META,
  escapeHtml,
  getInitials,
  getStatusMeta,
  getActiveProjectObj,
} from './state.js';
import { t } from './i18n.js';
import { renderNodeGraph } from './graph.js';
import { renderInspector } from './inspector.js';
import { openTeamModal } from './modals.js';
import { setRightTab } from './layout.js';

export function renderWorkspaceMissionCard() {
  const container = document.getElementById('workspaceMissionCard');
  if (!container) return;

  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;
  const seats = (team?.seats || []).filter((s) => !s.is_ephemeral);
  const tasks = state.teamData?.tasks || [];
  const questions = state.teamData?.questions || [];
  const userMsgs = (state.teamData?.messages || []).filter((m) => m.sender_type === 'USER');
  const latestGoal = userMsgs[userMsgs.length - 1];

  const missionEyebrow = team
    ? `${t('mission_current')} · ${team.name}`
    : activeProj
    ? `${activeProj.name} · ${t('unassigned_team')}`
    : t('app_badge');
  const missionTitle = latestGoal?.content
    ? latestGoal.content.split(/\r?\n/)[0].slice(0, 120)
    : activeProj
    ? `${activeProj.name} — ${t('mission_idle_title')}`
    : t('graph_no_project_title');

  const runningSeats = seats.filter((s) => s.status === 'RUNNING').length;
  const openEsc = questions.filter((q) => q.status === 'ESCALATED_TO_USER').length;
  const metaParts = [
    t('mission_agents_count', { count: seats.length }),
    `${runningSeats} active`,
    `${tasks.length} tasks`,
    openEsc > 0 ? `${openEsc} awaiting reply` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const displayTasks = tasks.slice(0, 4);
  const seatsById = Object.fromEntries((team?.seats || []).map((s) => [s.id, s]));
  const barsHtml =
    displayTasks.length > 0
      ? `<ol class="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
          ${displayTasks
            .map((tk) => {
              const assignee = seatsById[tk.assigned_seat_id];
              const ownerLabel = assignee ? assignee.name.split('(')[0].trim() : tk.assigned_seat_id;
              const isDone = tk.status === 'COMPLETED';
              const isBlocked = tk.status === 'BLOCKED_MANAGER';
              const isActive = tk.status === 'IN_PROGRESS';
              const trackBg = isDone
                ? 'var(--success-text)'
                : isBlocked
                ? 'var(--warn-soft)'
                : isActive
                ? 'var(--task-soft)'
                : 'var(--bg-surface-2)';
              const fillColor = isBlocked ? '#D97706' : isActive ? '#2563EB' : '';
              const fillWidth = isBlocked ? '70%' : isActive ? '60%' : '0%';
              const statusColor = isDone
                ? 'var(--success-text)'
                : isBlocked
                ? 'var(--warn-text)'
                : isActive
                ? 'var(--task-text)'
                : 'var(--text-muted)';
              const statusText = isDone
                ? 'Done'
                : isBlocked
                ? 'Blocked'
                : isActive
                ? 'Running'
                : 'Queued';
              return `
                <li class="flex flex-col gap-1.5 min-w-0">
                  <div class="h-1.5 rounded-full overflow-hidden" style="background-color: ${trackBg}">
                    ${
                      fillColor
                        ? `<div class="h-full rounded-full" style="width: ${fillWidth}; background-color: ${fillColor}"></div>`
                        : ''
                    }
                  </div>
                  <span class="text-xs font-semibold rig-text-primary truncate" title="${escapeHtml(
                    tk.title
                  )}">${escapeHtml(tk.title)}</span>
                  <span class="text-[11px] truncate" style="color: ${statusColor}">${escapeHtml(
                `${statusText} · ${ownerLabel}`
              )}</span>
                </li>
              `;
            })
            .join('')}
        </ol>`
      : '';

  container.innerHTML = `
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0 flex-1 space-y-1">
        <div class="text-[11px] font-semibold uppercase tracking-wider" style="color: var(--accent-text)">${escapeHtml(
          missionEyebrow
        )}</div>
        <h1 class="rig-heading text-xl font-semibold rig-text-primary truncate" title="${escapeHtml(
          missionTitle
        )}">${escapeHtml(missionTitle)}</h1>
        <div class="text-xs rig-text-muted">${escapeHtml(metaParts)}</div>
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button type="button" id="btnMissionEditTeam" ${
          !team ? 'disabled' : ''
        } class="rig-btn rig-btn-xs h-8 px-3">${escapeHtml(t('btn_edit_team'))}</button>
        <button type="button" id="btnMissionStopTeam" ${
          !team ? 'disabled' : ''
        } class="rig-btn rig-btn-xs rig-btn-danger h-8 px-3">${escapeHtml(t('btn_stop_team'))}</button>
      </div>
    </div>
    ${barsHtml}
  `;

  document.getElementById('btnMissionEditTeam')?.addEventListener('click', () => {
    openTeamModal('edit');
  });
  document.getElementById('btnMissionStopTeam')?.addEventListener('click', () => {
    document.getElementById('btnStopTeam')?.click();
  });
}

export function renderWorkspaceLanes() {
  const container = document.getElementById('viewLanesCanvas');
  const countBadge = document.getElementById('workspaceAgentCountBadge');
  const team = state.teamData?.team || null;
  const allSeats = team?.seats || [];
  const persistentSeats = allSeats.filter((s) => !s.is_ephemeral);

  if (countBadge) {
    countBadge.textContent = t('mission_agents_count', { count: persistentSeats.length });
  }
  if (!container) return;

  if (!team || persistentSeats.length === 0) {
    container.innerHTML = `<div class="h-full flex items-center justify-center p-10 text-xs rig-text-muted">${escapeHtml(
      t('lanes_empty')
    )}</div>`;
    return;
  }

  const tasks = state.teamData?.tasks || [];
  const lead = persistentSeats.find((s) => s.is_lead) || persistentSeats[0];
  const orderedPersistent = [
    ...(lead ? [lead] : []),
    ...persistentSeats.filter((s) => !lead || s.id !== lead.id),
  ];

  const rows = [];
  for (const s of orderedPersistent) {
    rows.push({ seat: s, isSubagent: false });
    const children = allSeats.filter(
      (sub) => sub.is_ephemeral && sub.parent_seat_id === s.id && !sub.closed_at
    );
    for (const ch of children) {
      rows.push({ seat: ch, isSubagent: true });
    }
  }

  container.innerHTML = rows
    .map(({ seat, isSubagent }) => {
      const cli = CLI_META[seat.cli] || CLI_META.agy;
      const st = getStatusMeta(seat.status);
      const isSelected = state.selectedSeatId === seat.id;
      const isWaiting = seat.status === 'WAITING_MANAGER' || seat.status === 'WAITING_USER';
      const isRunning = seat.status === 'RUNNING';
      const activeTask =
        tasks.find(
          (tk) =>
            tk.assigned_seat_id === seat.id &&
            (tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER')
        ) || tasks.find((tk) => tk.assigned_seat_id === seat.id);

      let barBg = 'var(--bg-surface-2)';
      let barFg = 'var(--text-secondary)';
      let barBorder = 'transparent';
      if (isWaiting) {
        barBg = 'var(--warn-soft)';
        barFg = 'var(--warn-text)';
        barBorder = 'var(--warn-border)';
      } else if (isSubagent) {
        barBg = 'var(--subagent-soft)';
        barFg = 'var(--subagent-text)';
        barBorder = 'var(--subagent-border)';
      } else if (isRunning) {
        barBg = 'var(--task-soft)';
        barFg = 'var(--task-text)';
        barBorder = 'var(--task-border)';
      } else if (activeTask?.status === 'COMPLETED') {
        barBg = 'var(--success-soft)';
        barFg = 'var(--success-text)';
      }

      const avatarCls = isWaiting
        ? 'rig-avatar rig-avatar-warn'
        : seat.is_lead
        ? 'rig-avatar rig-avatar-lead'
        : isSubagent
        ? 'rig-avatar rig-avatar-subagent'
        : 'rig-avatar';

      const laneText = activeTask?.title || seat.current_action || t('ready_waiting_task');

      return `
        <div
          data-lane-seat="${escapeHtml(seat.id)}"
          class="rig-lane-row ${isWaiting ? 'is-waiting' : ''} ${isSelected ? 'is-selected' : ''} ${
        isSubagent ? 'is-subagent' : ''
      }"
        >
          <div class="w-[220px] shrink-0 flex items-center gap-2.5 pr-3 ${
            isSubagent ? 'pl-5' : ''
          }">
            ${
              isSubagent
                ? `<span class="w-3 h-3 border-l-[1.5px] border-b-[1.5px] -mt-2 shrink-0" style="border-color: var(--border-strong)"></span>`
                : `<div class="${avatarCls}">${escapeHtml(getInitials(seat.name))}</div>`
            }
            <div class="min-w-0 flex-1">
              <div class="font-semibold text-xs rig-text-primary truncate">${escapeHtml(seat.name)}</div>
              <div class="text-[11px] truncate" style="color: ${
                isWaiting ? 'var(--warn-text)' : 'var(--text-muted)'
              }">${escapeHtml(cli.shortLabel)} · ${escapeHtml(st.shortLabel)}</div>
            </div>
          </div>

          <div class="flex-1 min-w-0 flex items-center gap-2">
            <span class="rig-lane-bar" style="background-color: ${barBg}; color: ${barFg}; border: 1px solid ${barBorder}">
              ${escapeHtml(laneText)}
            </span>
          </div>

          <div class="shrink-0 pl-3 hidden sm:flex items-center gap-1.5">
            <span class="rig-pill font-mono text-[10px]">${escapeHtml(seat.model || cli.shortLabel)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('[data-lane-seat]').forEach((row) => {
    row.addEventListener('click', () => {
      state.selectedSeatId = row.dataset.laneSeat || null;
      renderWorkspaceLanes();
      renderNodeGraph();
      renderInspector();
      setRightTab('inspector');
    });
  });
}

export function setWorkspaceMode(mode) {
  state.workspaceMode = mode === 'lanes' ? 'lanes' : 'graph';
  document
    .getElementById('viewLanesCanvas')
    ?.classList.toggle('hidden', state.workspaceMode !== 'lanes');
  document
    .getElementById('viewGraphCanvas')
    ?.classList.toggle('hidden', state.workspaceMode !== 'graph');
  document
    .getElementById('btnWorkspaceModeLanes')
    ?.classList.toggle('is-active', state.workspaceMode === 'lanes');
  document
    .getElementById('btnWorkspaceModeGraph')
    ?.classList.toggle('is-active', state.workspaceMode === 'graph');

  const headingEl = document.getElementById('workspaceViewHeading');
  if (headingEl) {
    headingEl.textContent = state.workspaceMode === 'lanes' ? t('lanes_title') : t('tab_graph');
  }
  if (state.workspaceMode === 'graph') {
    renderNodeGraph();
  } else {
    renderWorkspaceLanes();
  }
}

export function bindWorkspaceEvents() {
  document
    .getElementById('btnWorkspaceModeLanes')
    ?.addEventListener('click', () => setWorkspaceMode('lanes'));
  document
    .getElementById('btnWorkspaceModeGraph')
    ?.addEventListener('click', () => setWorkspaceMode('graph'));
}
