// Header bar renderers (moved verbatim from main.js).
import { state, escapeHtml, getActiveProjectObj } from './state.js';
import { t } from './i18n.js';

export function renderCliBadges() {
  const container = document.getElementById('cliBadges');
  if (!container) return;
  container.innerHTML = Object.entries(state.cliHealth || {})
    .filter(([name, info]) => {
      if (state.config?.providers?.[name]?.enabled === false) return false;
      if (info?.enabled === false) return false;
      return true;
    })
    .map(([name, info]) => {
      const installed = Boolean(info?.installed);
      const loggedOut = info?.logged_in === false;
      const hasUpdate = Boolean(info?.update_available && info?.latest_version);
      const pillCls =
        !installed || loggedOut
          ? 'rig-pill-danger'
          : hasUpdate
            ? 'rig-pill-warn'
            : 'rig-pill-success';
      const dotCls =
        !installed || loggedOut
          ? 'bg-rose-500'
          : hasUpdate
            ? 'bg-amber-400'
            : 'bg-emerald-500';
      const verTag = info?.version ? ` v${info.version}` : '';
      const extra = loggedOut
        ? ` · ${
            ['ollama', 'nvidia'].includes(name)
              ? info?.auth_detail || t('cli_login_needed')
              : t('cli_login_needed')
          }`
        : hasUpdate
          ? ` ↑ ${info.latest_version}`
          : '';
      const titleParts = [
        info?.path || t('cli_not_installed'),
        info?.version ? `v${info.version}` : '',
        info?.latest_version ? `latest v${info.latest_version}` : '',
        info?.auth_detail || '',
      ].filter(Boolean);
      return `<button type="button" data-cli-badge="${escapeHtml(name)}" title="${escapeHtml(
        titleParts.join(' — ')
      )}" class="rig-pill ${pillCls} text-[10px] cursor-pointer hover:opacity-90">
        <span class="w-1.5 h-1.5 rounded-full ${dotCls}"></span>
        <code>${escapeHtml(name)}${escapeHtml(verTag)}</code>${
          extra ? `<span class="opacity-90">${escapeHtml(extra)}</span>` : ''
        }
      </button>`;
    })
    .join('');
}

export function renderHeaderBar() {
  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;
  const seats = team?.seats || [];
  const tasks = state.teamData?.tasks || [];
  const questions = state.teamData?.questions || [];

  const titleEl = document.getElementById('activeProjectTitle');
  if (titleEl) {
    titleEl.textContent = activeProj ? activeProj.name : team ? team.name : '-';
  }

  const statusDot = document.getElementById('activeProjectStatusDot');
  if (statusDot) {
    const hasEscalated = questions.some((q) => q.status === 'ESCALATED_TO_USER');
    const hasRunning = seats.some((s) => s.status === 'RUNNING');
    statusDot.className = `w-2 h-2 rounded-full shrink-0 ${
      hasEscalated
        ? 'bg-amber-500 animate-ping'
        : hasRunning
        ? 'bg-emerald-500 animate-ping'
        : team
        ? 'bg-emerald-600'
        : 'bg-slate-400'
    }`;
  }

  const isoBadge = document.getElementById('activeProjectIsolationBadge');
  if (isoBadge) {
    const useWt = activeProj ? activeProj.use_worktrees : team?.use_worktrees;
    isoBadge.textContent = useWt ? t('iso_worktree') : t('iso_direct');
  }

  const pathTextEl = document.getElementById('activeProjectPathText');
  const pathBtn = document.getElementById('btnBrowseProjectBar');
  const curPath = activeProj?.project_path || team?.project_path || '';
  if (pathTextEl) {
    pathTextEl.textContent = curPath
      ? curPath.replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~\\')
      : '-';
  }
  if (pathBtn) {
    pathBtn.title = curPath || '';
    pathBtn.disabled = !activeProj && !team;
  }

  const teamSel = document.getElementById('activeTeamQuickSelect');
  if (teamSel) {
    const selectedTeamId = activeProj ? activeProj.team_id || '' : team?.id || '';
    const unassignedOpt = `<option value="">${escapeHtml(t('team_unassigned_opt'))}</option>`;
    const teamOpts = state.teams
      .map(
        (tm) =>
          `<option value="${escapeHtml(tm.id)}" ${
            tm.id === selectedTeamId ? 'selected' : ''
          }>${escapeHtml(tm.name)} (${(tm.seats || []).length})</option>`
      )
      .join('');
    teamSel.innerHTML = unassignedOpt + teamOpts;
    teamSel.value = selectedTeamId;
    teamSel.disabled = !activeProj && state.teams.length === 0;
  }

  const editTeamBtn = document.getElementById('btnEditTeam');
  const stopTeamBtn = document.getElementById('btnStopTeam');
  const cloneTeamBtn = document.getElementById('btnCloneProject');
  const editProjBtn = document.getElementById('btnEditProject');
  if (editTeamBtn) editTeamBtn.disabled = !team;
  if (stopTeamBtn) stopTeamBtn.disabled = !team;
  if (cloneTeamBtn) cloneTeamBtn.disabled = !team;
  if (editProjBtn) editProjBtn.disabled = !activeProj;

  const activeTasks = tasks.filter(
    (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
  ).length;
  const openQuestions = questions.filter((q) => q.status !== 'ANSWERED').length;

  const summaryEl = document.getElementById('statsSummary');
  if (summaryEl) {
    summaryEl.textContent = team
      ? `${seats.length} Nodes (${team.name}) • ${activeTasks} Active Tasks • ${openQuestions} Open Questions`
      : activeProj
      ? `${activeProj.name} • ${t('unassigned_team')}`
      : '0 Nodes';
  }
  const countTab = document.getElementById('taskCountTab');
  if (countTab) {
    countTab.textContent = String(tasks.length + questions.length);
  }
}
