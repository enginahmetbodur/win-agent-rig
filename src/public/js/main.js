import { fetchJson } from './api.js';
import { state, escapeHtml, getActiveProjectObj } from './state.js';
import { t, getLocale } from './i18n.js';
import { icon } from './icons.js';
import { showToast } from './toast.js';
import { connectWebSocket } from './ws.js';
import {
  renderNodeGraph,
  updateGraphEdges,
  bindGraphCanvasEvents,
  setGraphSelectionHandler,
  setGraphStopSeatHandler,
  setGraphEmptyActionHandlers,
} from './graph.js';
import { renderTeamsStudio } from './teams-studio.js';
import { renderMatrixView } from './matrix.js';
import {
  renderChatTargets,
  renderEscalatedQuestions,
  renderChatStream,
  resolveEscalationTargetSeatId,
} from './chat.js';
import {
  renderInspector,
  renderInspectorHeader,
  renderInspectorActivity,
  renderInspectorFiles,
} from './inspector.js';
import {
  loadConfig,
  updateUiConfig,
  bindPanelResizers,
  bindConfigModal,
  openConfigModal,
  refreshOpenConfigModal,
  setOnUiApplied,
  setHealthRefreshHandler,
} from './config.js';
import {
  openTeamModal,
  openProjectModal,
  openFolderBrowser,
  bindModalEvents,
  setModalsRefreshHandler,
  deleteIndependentTeam,
  deleteSavedProject,
} from './modals.js';

async function loadAvailableProjects() {
  try {
    const data = await fetchJson('/api/projects');
    state.availableProjects = data.projects || [];
    if (Array.isArray(data.saved_projects)) {
      state.savedProjects = data.saved_projects;
    }
    const datalist = document.getElementById('repoSuggestionsList');
    if (datalist) {
      datalist.innerHTML = state.availableProjects
        .map((p) => `<option value="${escapeHtml(p.path)}">${escapeHtml(p.name)}</option>`)
        .join('');
    }
  } catch {
    state.availableProjects = [];
  }
}

async function loadSavedProjects() {
  try {
    const data = await fetchJson('/api/saved-projects');
    if (Array.isArray(data.projects)) {
      state.savedProjects = data.projects;
      return;
    }
  } catch {}
  state.savedProjects = [];
}

function renderCliBadges() {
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

async function loadHealth(forceRefresh = false, targetCli = '') {
  try {
    const params = new URLSearchParams();
    if (forceRefresh) params.set('refresh', '1');
    if (targetCli) params.set('cli', targetCli);
    const qs = params.toString();
    const data = await fetchJson(`/api/health${qs ? `?${qs}` : ''}`);
    state.cliHealth = data.clis || {};
    Object.entries(state.cliHealth).forEach(([name, info]) => {
      if (Array.isArray(info?.models) && info.models.length > 0) {
        state.providerModels[name] = info.models;
      }
    });
    renderCliBadges();
    return state.cliHealth;
  } catch (err) {
    console.error('Health check failed:', err);
    return state.cliHealth;
  }
}

function updateNavCounters() {
  const teamsCountEl = document.getElementById('teamsCountTab');
  if (teamsCountEl) teamsCountEl.textContent = `(${state.teams.length})`;
  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = `(${state.savedProjects.length})`;
}

async function loadTeams(
  preferTeamId = null,
  preferProjectId = null,
  { keepProjectTeamUnchanged = false } = {}
) {
  const data = await fetchJson('/api/teams');
  state.teams = data.teams || [];
  await loadSavedProjects();

  if (preferProjectId && state.savedProjects.some((p) => p.id === preferProjectId)) {
    state.activeProjectId = preferProjectId;
  } else if (
    !state.activeProjectId ||
    !state.savedProjects.some((p) => p.id === state.activeProjectId)
  ) {
    state.activeProjectId = state.savedProjects[0]?.id || null;
  }

  const activeProj = state.savedProjects.find((p) => p.id === state.activeProjectId);

  if (keepProjectTeamUnchanged) {
    state.activeTeamId =
      activeProj?.team_id && state.teams.some((tm) => tm.id === activeProj.team_id)
        ? activeProj.team_id
        : null;
  } else if (preferTeamId && state.teams.some((tm) => tm.id === preferTeamId)) {
    state.activeTeamId = preferTeamId;
  } else if (activeProj) {
    state.activeTeamId =
      activeProj.team_id && state.teams.some((tm) => tm.id === activeProj.team_id)
        ? activeProj.team_id
        : null;
  } else if (state.activeTeamId && state.teams.some((tm) => tm.id === state.activeTeamId)) {
    // Keep existing team when no projects exist
  } else {
    state.activeTeamId = null;
  }

  updateNavCounters();

  if (state.activeTeamId) {
    await loadTeamState(state.activeTeamId, state.activeProjectId);
  } else {
    state.teamData = null;
    state.selectedSeatId = null;
    state.chatTargetSeatId = null;
    renderAll();
  }
}

async function loadTeamState(teamId, projectId = state.activeProjectId) {
  const q = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const data = await fetchJson(`/api/teams/${teamId}/state${q}`);
  state.teamData = data;

  const seats = data.team.seats || [];
  const lead = seats.find((s) => s.is_lead) || seats[0];
  if (!state.selectedSeatId || !seats.some((s) => s.id === state.selectedSeatId)) {
    state.selectedSeatId = lead?.id || null;
  }
  if (!state.chatTargetSeatId || !seats.some((s) => s.id === state.chatTargetSeatId)) {
    const openEsc = (data.questions || []).find((qn) => qn.status === 'ESCALATED_TO_USER');
    state.chatTargetSeatId =
      (openEsc && resolveEscalationTargetSeatId(data, openEsc)) || lead?.id || null;
  }

  renderAll();
}

function recomputeStats(obj) {
  if (!obj) return;
  const seats = obj.seats || [];
  const tasks = obj.tasks || [];
  const questions = obj.questions || [];
  obj.stats = {
    running_seats: seats.filter((s) => s.status === 'RUNNING').length,
    waiting_seats: seats.filter(
      (s) => s.status === 'WAITING_USER' || s.status === 'WAITING_MANAGER'
    ).length,
    active_tasks: tasks.filter(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    ).length,
    completed_tasks: tasks.filter((tk) => tk.status === 'COMPLETED').length,
    escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
  };
}

async function assignTeamToProject(projectId, nextTeamId) {
  const proj = state.savedProjects.find((p) => p.id === projectId);
  if (!proj) return;
  try {
    await fetchJson(`/api/saved-projects/${projectId}/activate`, {
      method: 'POST',
      body: JSON.stringify({ team_id: nextTeamId || '' }),
    });
    if (projectId === state.activeProjectId) {
      state.activeTeamId = nextTeamId || null;
    }
    await loadTeams(nextTeamId || null, state.activeProjectId);
    if (nextTeamId) {
      const tm = state.teams.find((x) => x.id === nextTeamId);
      showToast(t('toast_team_assigned', { team: tm?.name || nextTeamId }), 'success');
    } else {
      showToast(t('toast_team_unassigned'), 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderTeamsStudioView() {
  renderTeamsStudio({
    onCreateTeam: () => openTeamModal('new'),
    onEditTeam: (tm) => openTeamModal('edit', tm),
    onCloneTeam: (tm) => openTeamModal('clone', tm),
    onDeleteTeam: (tm) => deleteIndependentTeam(tm),
    onAssignTeamToActiveProject: async (teamId) => {
      if (!state.activeProjectId) return;
      await assignTeamToProject(state.activeProjectId, teamId);
      setCenterTab('graph');
    },
  });
}

function renderMatrix() {
  renderMatrixView({
    onFocusProject: async (pid) => {
      const proj = state.savedProjects.find((x) => x.id === pid);
      if (!proj) return;
      state.activeProjectId = proj.id;
      if (proj.team_id && state.teams.some((tm) => tm.id === proj.team_id)) {
        state.activeTeamId = proj.team_id;
        await loadTeamState(proj.team_id, proj.id);
      } else {
        state.activeTeamId = null;
        state.teamData = null;
        renderAll();
      }
      setCenterTab('graph');
    },
    onAnswerQuestion: async (qid, answerText) => {
      await submitQuestionAnswer(qid, answerText);
      await loadTeams(state.activeTeamId, state.activeProjectId);
    },
    onSendChat: async (tid, pid, msg) => {
      try {
        await fetchJson(`/api/teams/${tid}/chat`, {
          method: 'POST',
          body: JSON.stringify({ message: msg, project_id: pid }),
        });
        await loadTeams(state.activeTeamId, state.activeProjectId);
      } catch (err) {
        showToast(`Failed to send task: ${err.message}`, 'error');
      }
    },
  });
}

async function submitQuestionAnswer(questionId, answerText) {
  try {
    if (state.teamData?.questions) {
      const q = state.teamData.questions.find((x) => x.id === questionId);
      if (q) {
        q.status = 'ANSWERED';
        q.user_answer = answerText;
      }
      renderEscalatedQuestions({ onSubmitAnswer: submitQuestionAnswer });
      renderChatTargets();
      renderNodeGraph();
      renderTasksAndQuestionsView();
      renderHeaderBar();
    }
    await fetchJson(`/api/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer: answerText }),
    });
  } catch (err) {
    showToast(`Failed to send reply: ${err.message}`, 'error');
  }
}

function focusChatOnSeat(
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
    const rightPanel = document.getElementById('rightPanel');
    if (rightPanel?.classList.contains('hidden')) {
      rightPanel.classList.remove('hidden');
      document.querySelector(`.rig-resizer[data-panel="rightPanel"]`)?.classList.remove('hidden');
      document.getElementById('btnToggleRightPanel')?.classList.remove('opacity-50');
    }
    setRightTab('chat');
    const ansInput = questionId ? document.getElementById(`ansInput-${questionId}`) : null;
    const targetInput = ansInput || document.getElementById('chatInput');
    targetInput?.focus();
  }

  if (notify) {
    showToast(t('toast_agent_asking', { name: seat.name }), 'warning');
  }
}

function handleRealtimeEvent(evt) {
  const { team_id, project_id, type, payload } = evt;

  const matchingProjects = (state.savedProjects || []).filter((p) =>
    project_id ? p.id === project_id : p.team_id === team_id
  );
  for (const proj of matchingProjects) {
    if (type === 'SEAT_UPDATED' && proj.seats) {
      const sIdx = proj.seats.findIndex((s) => s.id === payload.id);
      if (sIdx !== -1) proj.seats[sIdx] = { ...proj.seats[sIdx], ...payload };
    } else if (type === 'TASK_UPDATED') {
      proj.tasks = proj.tasks || [];
      const tIdx = proj.tasks.findIndex((tk) => tk.id === payload.id);
      if (tIdx !== -1) proj.tasks[tIdx] = payload;
      else proj.tasks.unshift(payload);
    } else if (type === 'QUESTION_UPDATED') {
      proj.questions = proj.questions || [];
      const qIdx = proj.questions.findIndex((q) => q.id === payload.id);
      if (qIdx !== -1) proj.questions[qIdx] = payload;
      else proj.questions.unshift(payload);
    }
    recomputeStats(proj);
  }
  if (matchingProjects.length > 0 && state.centerTab === 'matrix') {
    renderMatrix();
  }

  if (!state.teamData || team_id !== state.activeTeamId) return;
  if (project_id && state.activeProjectId && project_id !== state.activeProjectId) return;

  if (type === 'SEAT_ADDED') {
    const seats = state.teamData.team.seats || [];
    const idx = seats.findIndex((s) => s.id === payload.id);
    if (idx !== -1) seats[idx] = { ...seats[idx], ...payload };
    else seats.push(payload);
    renderHeaderBar();
    renderChatTargets();
    renderNodeGraph();
  } else if (type === 'TEAM_UPDATED' || type === 'TEAM_ROSTER_UPDATED') {
    if (type === 'TEAM_ROSTER_UPDATED') {
      showToast(t('toast_roster_updated'), 'info');
    }
    loadTeams(state.activeTeamId, state.activeProjectId).catch(() => {});
  } else if (type === 'SEAT_UPDATED') {
    const idx = state.teamData.team.seats.findIndex((s) => s.id === payload.id);
    if (idx !== -1) {
      state.teamData.team.seats[idx] = { ...state.teamData.team.seats[idx], ...payload };
    }
    renderHeaderBar();
    renderNodeGraph();
    if (state.selectedSeatId === payload.id) {
      renderInspectorHeader();
      renderInspectorFiles();
    }
  } else if (type === 'TASK_UPDATED') {
    const idx = state.teamData.tasks.findIndex((tk) => tk.id === payload.id);
    if (idx !== -1) state.teamData.tasks[idx] = payload;
    else state.teamData.tasks.unshift(payload);
    renderHeaderBar();
    renderNodeGraph();
    renderTasksAndQuestionsView();
  } else if (type === 'QUESTION_UPDATED') {
    const idx = state.teamData.questions.findIndex((q) => q.id === payload.id);
    const prevStatus = idx !== -1 ? state.teamData.questions[idx].status : null;
    if (idx !== -1) state.teamData.questions[idx] = payload;
    else state.teamData.questions.unshift(payload);
    renderHeaderBar();
    renderEscalatedQuestions({ onSubmitAnswer: submitQuestionAnswer });
    renderChatTargets();
    renderNodeGraph();
    renderTasksAndQuestionsView();
    if (prevStatus !== 'ESCALATED_TO_USER' && payload.status === 'ESCALATED_TO_USER') {
      const escSeatId = resolveEscalationTargetSeatId(state.teamData, payload);
      if (escSeatId) {
        focusChatOnSeat(escSeatId, {
          openRightPanel: true,
          notify: true,
          questionId: payload.id,
        });
      }
    }
  } else if (type === 'NEW_MESSAGE') {
    state.teamData.messages.push(payload);
    if (
      payload.message_type === 'ESCALATION' &&
      payload.recipient_type === 'USER' &&
      payload.sender_seat_id
    ) {
      focusChatOnSeat(payload.sender_seat_id, {
        openRightPanel: true,
        notify: false,
        questionId: payload.metadata?.question_id || '',
      });
    } else {
      renderChatStream();
    }
  } else if (type === 'ACTIVITY_LOG') {
    state.teamData.activity_logs.push(payload);
    if (state.selectedSeatId === payload.seat_id) {
      renderInspectorActivity();
    }
  } else if (type === 'TERMINAL_CHUNK') {
    const prev = state.terminalBuffers[payload.seat_id] || '';
    state.terminalBuffers[payload.seat_id] = (prev + payload.chunk).slice(-25000);
    if (state.selectedSeatId === payload.seat_id && state.inspectorTab === 'terminal') {
      const termEl = document.getElementById('inspectorTerminal');
      if (termEl) {
        termEl.textContent = state.terminalBuffers[payload.seat_id];
        termEl.scrollTop = termEl.scrollHeight;
      }
    }
  }
}

function renderProjectsDock() {
  const container = document.getElementById('projectsDockList');
  if (!container) return;

  const projectsList = state.savedProjects || [];
  updateNavCounters();

  if (projectsList.length === 0) {
    container.innerHTML = `<div class="rig-surface-alt text-xs rig-text-muted text-center py-4 px-2.5 rounded-xl border-dashed">${escapeHtml(
      t('dock_projects_empty')
    )}</div>`;
    return;
  }

  container.innerHTML = projectsList
    .map((p) => {
      const isActive = p.id === state.activeProjectId;
      const assignedTeam = state.teams.find((tm) => tm.id === p.team_id) || p.team || null;
      const seats = p.seats?.length ? p.seats : assignedTeam?.seats || [];
      const shortPath = String(p.project_path || '').replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~\\');

      return `
        <div data-project-id="${escapeHtml(p.id)}" class="dock-project-card rig-dock-card ${
        isActive ? 'is-active' : ''
      }">
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="w-1.5 h-1.5 rounded-full shrink-0 ${
                isActive ? 'bg-blue-500' : 'bg-slate-400'
              }"></span>
              <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(
                p.name
              )}</span>
            </div>
            <div class="flex items-center gap-0.5 shrink-0">
              <button type="button" data-edit-project="${escapeHtml(
                p.id
              )}" class="btn-dock-edit-proj rig-btn rig-btn-xs rig-btn-ghost !p-1" title="${escapeHtml(
        t('btn_project_settings')
      )}">
                ${icon('settings', 'w-3 h-3')}
              </button>
              <button type="button" data-delete-project="${escapeHtml(
                p.id
              )}" class="btn-dock-del-proj rig-btn rig-btn-xs rig-btn-ghost hover:!text-rose-500 !p-1" title="${escapeHtml(
        t('modal_proj_delete')
      )}">
                ${icon('trash', 'w-3 h-3')}
              </button>
            </div>
          </div>
          <div class="text-[11px] rig-text-muted font-mono truncate mt-0.5" title="${escapeHtml(
            p.project_path
          )}">
            ${escapeHtml(shortPath)}
          </div>
          <div class="mt-1.5 pt-1.5 border-t rig-divider flex items-center justify-between gap-1 text-[10.5px]">
            <span class="${
              assignedTeam ? 'font-semibold' : 'rig-text-muted italic'
            } truncate" style="${assignedTeam ? 'color: var(--accent-text)' : ''}">
              ${escapeHtml(assignedTeam ? assignedTeam.name : t('unassigned_team'))}
            </span>
            <span class="rig-text-muted shrink-0">${escapeHtml(
              assignedTeam ? t('agent_count', { count: seats.length || assignedTeam?.seat_count || 0 }) : '-'
            )}</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.dock-project-card').forEach((card) => {
    card.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-dock-edit-proj, .btn-dock-del-proj')) return;
      const pid = card.dataset.projectId;
      const proj = state.savedProjects.find((x) => x.id === pid);
      if (!proj) return;
      state.activeProjectId = proj.id;
      try {
        await fetchJson(`/api/saved-projects/${proj.id}/activate`, {
          method: 'POST',
          body: JSON.stringify({ team_id: proj.team_id || '' }),
        });
      } catch {}
      if (proj.team_id && state.teams.some((tm) => tm.id === proj.team_id)) {
        state.activeTeamId = proj.team_id;
        await loadTeamState(proj.team_id, proj.id);
      } else {
        state.activeTeamId = null;
        state.teamData = null;
        state.selectedSeatId = null;
        renderAll();
      }
      if (state.centerTab !== 'graph') setCenterTab('graph');
    });
  });

  container.querySelectorAll('.btn-dock-edit-proj').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proj = state.savedProjects.find((x) => x.id === btn.dataset.editProject);
      if (proj) openProjectModal('edit', proj);
    });
  });

  container.querySelectorAll('.btn-dock-del-proj').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proj = state.savedProjects.find((x) => x.id === btn.dataset.deleteProject);
      if (proj) deleteSavedProject(proj);
    });
  });
}

function renderTeamsDock() {
  const container = document.getElementById('teamsDockList');
  if (!container) return;
  updateNavCounters();

  if (state.teams.length === 0) {
    container.innerHTML = `<div class="rig-surface-alt text-xs rig-text-muted text-center py-4 px-2.5 rounded-xl border-dashed">${escapeHtml(
      t('dock_teams_empty')
    )}</div>`;
    return;
  }

  container.innerHTML = state.teams
    .map((tm) => {
      const isFocused =
        state.centerTab === 'teams'
          ? tm.id === state.studioSelectedTeamId
          : tm.id === state.activeTeamId;
      const seats = tm.seats || [];
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const assignedCount = state.savedProjects.filter((p) => p.team_id === tm.id).length;

      return `
        <div data-team-id="${escapeHtml(tm.id)}" class="dock-team-card rig-dock-card ${
        isFocused ? 'is-active' : ''
      }">
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="rig-text-secondary">${icon('users', 'w-3.5 h-3.5')}</span>
              <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(
                tm.name
              )}</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <span class="rig-pill text-[10px]">${seats.length}</span>
              <button type="button" data-edit-team="${escapeHtml(
                tm.id
              )}" class="btn-dock-edit-team rig-btn rig-btn-xs rig-btn-ghost !p-1" title="${escapeHtml(
        t('teams_btn_edit')
      )}">
                ${icon('edit', 'w-3 h-3')}
              </button>
            </div>
          </div>
          <div class="mt-1 flex items-center justify-between gap-2 text-[10.5px] rig-text-muted">
            <span class="truncate">${escapeHtml(lead ? lead.name.split('(')[0].trim() : '-')}</span>
            <span class="shrink-0 font-medium" style="${
              assignedCount > 0 ? 'color: var(--accent-text)' : ''
            }">
              ${escapeHtml(
                assignedCount > 0
                  ? t('in_projects_count', { count: assignedCount })
                  : t('independent')
              )}
            </span>
          </div>
        </div>
      `;
    })
    .join('');

  // Clicking an independent team opens Teams Studio focused on that team WITHOUT hijacking the active project!
  container.querySelectorAll('.dock-team-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-dock-edit-team')) return;
      const tid = card.dataset.teamId;
      if (!tid) return;
      state.studioSelectedTeamId = tid;
      setCenterTab('teams');
      renderTeamsDock();
    });
  });

  container.querySelectorAll('.btn-dock-edit-team').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const teamObj = state.teams.find((x) => x.id === btn.dataset.editTeam);
      if (teamObj) openTeamModal('edit', teamObj);
    });
  });
}

function renderHeaderBar() {
  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;
  const seats = team?.seats || [];
  const tasks = state.teamData?.tasks || [];
  const questions = state.teamData?.questions || [];

  const titleEl = document.getElementById('activeProjectTitle');
  if (titleEl) {
    titleEl.textContent = activeProj ? activeProj.name : team ? team.name : '-';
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
    countTab.textContent = `(${tasks.length + questions.length})`;
  }
}

function renderTasksAndQuestionsView() {
  const tasksContainer = document.getElementById('viewTasksList');
  const questionsContainer = document.getElementById('viewQuestionsList');

  if (!state.teamData) {
    if (tasksContainer) {
      tasksContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('tasks_empty')
      )}</div>`;
    }
    if (questionsContainer) {
      questionsContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('questions_empty')
      )}</div>`;
    }
    return;
  }

  const tasks = state.teamData.tasks || [];
  const questions = state.teamData.questions || [];
  const seatsMap = Object.fromEntries((state.teamData.team.seats || []).map((s) => [s.id, s]));

  if (tasksContainer) {
    if (tasks.length === 0) {
      tasksContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('tasks_empty')
      )}</div>`;
    } else {
      tasksContainer.innerHTML = tasks
        .map((tk) => {
          const assignee = seatsMap[tk.assigned_seat_id];
          const pillCls =
            tk.status === 'COMPLETED'
              ? 'rig-pill rig-pill-success'
              : tk.status === 'BLOCKED_MANAGER'
              ? 'rig-pill rig-pill-warn'
              : 'rig-pill rig-pill-accent';

          return `
            <div class="rig-card p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-bold rig-text-primary">${escapeHtml(tk.title)}</span>
                <span class="${pillCls}">${escapeHtml(tk.status)}</span>
              </div>
              <div class="text-[11px] rig-text-muted">
                Assignee: <strong class="rig-text-secondary">${escapeHtml(
                  assignee ? `${assignee.name} (${assignee.model || assignee.cli})` : tk.assigned_seat_id
                )}</strong> • ID: <code>${escapeHtml(tk.id)}</code>${
            tk.hop_count ? ` • Hops: ${tk.hop_count}` : ''
          }
              </div>
              <p class="rig-text-secondary whitespace-pre-wrap">${escapeHtml(tk.description)}</p>
              ${
                tk.report_summary
                  ? `<div class="rounded-lg p-2.5 text-xs whitespace-pre-wrap" style="background-color: var(--success-soft); border: 1px solid var(--success-border); color: var(--success-text)"><strong>Completion Report</strong>\n${escapeHtml(
                      tk.report_summary
                    )}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    }
  }

  if (questionsContainer) {
    if (questions.length === 0) {
      questionsContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('questions_empty')
      )}</div>`;
    } else {
      questionsContainer.innerHTML = questions
        .map((q) => {
          const fromSeat = seatsMap[q.from_seat_id];
          return `
            <div class="rig-card p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold" style="color: var(--warn-text)">${escapeHtml(
                  fromSeat ? `${fromSeat.name} (${fromSeat.model || fromSeat.cli})` : q.from_seat_id
                )}</span>
                <span class="rig-pill">${escapeHtml(q.status)}</span>
              </div>
              <p class="rig-text-primary font-medium">${escapeHtml(q.question_text)}</p>
              ${
                q.manager_answer
                  ? `<div class="rounded-lg p-2" style="background-color: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--accent-text)"><strong>Manager Reply:</strong> ${escapeHtml(
                      q.manager_answer
                    )}</div>`
                  : ''
              }
              ${
                q.user_answer
                  ? `<div class="rounded-lg p-2" style="background-color: var(--success-soft); border: 1px solid var(--success-border); color: var(--success-text)"><strong>Your Reply:</strong> ${escapeHtml(
                      q.user_answer
                    )}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    }
  }
}

function renderAll() {
  renderProjectsDock();
  renderTeamsDock();
  renderHeaderBar();
  renderChatTargets();
  renderEscalatedQuestions({ onSubmitAnswer: submitQuestionAnswer });
  renderChatStream();
  renderNodeGraph();
  renderTeamsStudioView();
  renderMatrix();
  renderTasksAndQuestionsView();
  renderInspector();
}

function setCenterTab(tab) {
  state.centerTab = tab;
  document.getElementById('viewGraphCanvas')?.classList.toggle('hidden', tab !== 'graph');
  document.getElementById('viewTeamsStudio')?.classList.toggle('hidden', tab !== 'teams');
  document.getElementById('viewMatrixCanvas')?.classList.toggle('hidden', tab !== 'matrix');
  document.getElementById('viewTasksAndQuestions')?.classList.toggle('hidden', tab !== 'tasks');

  const btnMap = {
    graph: 'tabBtnGraph',
    teams: 'tabBtnTeams',
    matrix: 'tabBtnMatrix',
    tasks: 'tabBtnTasks',
  };
  for (const [k, id] of Object.entries(btnMap)) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('is-active', k === tab);
  }

  if (tab === 'teams') renderTeamsStudioView();
  if (tab === 'matrix') renderMatrix();
  if (tab === 'graph') renderNodeGraph();
}

function setRightTab(tab) {
  state.rightTab = tab;
  document.getElementById('rightChatPane')?.classList.toggle('hidden', tab !== 'chat');
  document.getElementById('rightInspectorPane')?.classList.toggle('hidden', tab !== 'inspector');

  document.getElementById('rightTabChat')?.classList.toggle('is-active', tab === 'chat');
  document.getElementById('rightTabInspector')?.classList.toggle('is-active', tab === 'inspector');

  if (tab === 'inspector') renderInspector();
}

function togglePanel(panelId, btnId) {
  const panel = document.getElementById(panelId);
  const btn = document.getElementById(btnId);
  if (!panel || !btn) return;
  const collapsed = panel.classList.toggle('hidden');
  document.querySelector(`.rig-resizer[data-panel="${panelId}"]`)?.classList.toggle('hidden', collapsed);
  btn.classList.toggle('opacity-50', collapsed);
}

function bindUIEvents() {
  bindGraphCanvasEvents();
  setGraphSelectionHandler((openInspector) => {
    renderInspector();
    if (openInspector) setRightTab('inspector');
  });
  setGraphStopSeatHandler(async (seatId) => {
    if (!seatId) return;
    try {
      const seats = state.teamData?.team?.seats || [];
      const seat = seats.find((s) => s.id === seatId);
      await fetchJson(`/api/seats/${seatId}/stop`, {
        method: 'POST',
        body: JSON.stringify({ project_id: state.activeProjectId || '' }),
      });
      showToast(t('toast_seat_stopped', { name: seat?.name || seatId }), 'info');
      if (state.activeTeamId) {
        await loadTeamState(state.activeTeamId, state.activeProjectId);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  setGraphEmptyActionHandlers({
    onOpenTeamsStudio: () => setCenterTab('teams'),
    onNewTeam: () => openTeamModal('new'),
    onNewProject: () => openProjectModal('new'),
  });

  setOnUiApplied(() => {
    renderCliBadges();
    updateGraphEdges();
    renderAll();
  });

  bindPanelResizers();
  bindConfigModal();
  setHealthRefreshHandler(loadHealth);
  bindModalEvents();
  document.getElementById('cliBadges')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-cli-badge]')) {
      state.configTab = 'providers';
      openConfigModal();
    }
  });
  setModalsRefreshHandler(async ({ preferTeamId, preferProjectId, keepProjectTeamUnchanged } = {}) => {
    await loadAvailableProjects();
    await loadTeams(preferTeamId ?? state.activeTeamId, preferProjectId ?? state.activeProjectId, {
      keepProjectTeamUnchanged: Boolean(keepProjectTeamUnchanged),
    });
  });

  document.getElementById('btnThemeToggle')?.addEventListener('click', () =>
    updateUiConfig({ theme: state.theme === 'dark' ? 'light' : 'dark' })
  );
  document.getElementById('btnLocaleToggle')?.addEventListener('click', () =>
    updateUiConfig({ locale: getLocale() === 'tr' ? 'en' : 'tr' })
  );
  document.getElementById('btnSwapPanels')?.addEventListener('click', () =>
    updateUiConfig({ swap_panels: !state.config.ui.swap_panels })
  );
  document.getElementById('btnToggleLeftDock')?.addEventListener('click', () =>
    togglePanel('leftDock', 'btnToggleLeftDock')
  );
  document.getElementById('btnToggleRightPanel')?.addEventListener('click', () =>
    togglePanel('rightPanel', 'btnToggleRightPanel')
  );

  document.getElementById('tabBtnGraph')?.addEventListener('click', () => setCenterTab('graph'));
  document.getElementById('tabBtnTeams')?.addEventListener('click', () => setCenterTab('teams'));
  document.getElementById('tabBtnMatrix')?.addEventListener('click', () => setCenterTab('matrix'));
  document.getElementById('tabBtnTasks')?.addEventListener('click', () => setCenterTab('tasks'));

  document.getElementById('rightTabChat')?.addEventListener('click', () => setRightTab('chat'));
  document.getElementById('rightTabInspector')?.addEventListener('click', () => setRightTab('inspector'));

  document.getElementById('btnBrowseProjectBar')?.addEventListener('click', () => {
    const activeProj = getActiveProjectObj();
    if (!activeProj && !state.activeTeamId) return;
    const currentPath = activeProj?.project_path || state.teamData?.team?.project_path || '';
    openFolderBrowser(currentPath, async (selectedPath) => {
      try {
        if (state.activeTeamId) {
          await fetchJson(`/api/teams/${state.activeTeamId}/project`, {
            method: 'POST',
            body: JSON.stringify({
              project_path: selectedPath,
              project_id: state.activeProjectId || '',
            }),
          });
        } else if (activeProj) {
          await fetchJson('/api/saved-projects', {
            method: 'POST',
            body: JSON.stringify({
              id: activeProj.id,
              name: activeProj.name,
              project_path: selectedPath,
              team_id: activeProj.team_id || '',
              use_worktrees: activeProj.use_worktrees,
            }),
          });
        }
        await loadAvailableProjects();
        await loadTeams(state.activeTeamId, state.activeProjectId);
        showToast(t('toast_dir_updated'), 'success');
      } catch (err) {
        showToast(`Could not update project directory: ${err.message}`, 'error');
      }
    });
  });

  document.getElementById('activeTeamQuickSelect')?.addEventListener('change', async (e) => {
    const nextTeamId = e.target.value;
    if (state.activeProjectId) {
      await assignTeamToProject(state.activeProjectId, nextTeamId);
    } else if (nextTeamId) {
      state.activeTeamId = nextTeamId;
      await loadTeams(nextTeamId, null);
    }
  });

  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');
  const chatResizer = document.getElementById('chatComposerResizer');
  const btnExpandChat = document.getElementById('btnExpandChatInput');
  const CHAT_MIN_H = 76;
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

  document.getElementById('btnStopTeam')?.addEventListener('click', async () => {
    if (!state.activeTeamId) return;
    try {
      const res = await fetchJson(`/api/teams/${state.activeTeamId}/stop`, {
        method: 'POST',
        body: JSON.stringify({ project_id: state.activeProjectId || '' }),
      });
      showToast(
        t('toast_team_stopped', { seats: res.stopped_seats || 0, tasks: res.cancelled_tasks || 0 }),
        'info'
      );
      await loadTeams(state.activeTeamId, state.activeProjectId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnStopAll')?.addEventListener('click', async () => {
    try {
      const res = await fetchJson('/api/system/stop-all', { method: 'POST', body: '{}' });
      showToast(
        t('toast_all_stopped', { seats: res.stopped_seats || 0, tasks: res.cancelled_tasks || 0 }),
        'info'
      );
      await loadTeams(state.activeTeamId, state.activeProjectId);
    } catch (err) {
      showToast(err.message, 'error');
    }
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
  chatForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text || !state.activeTeamId) return;
    const targetSeatId =
      state.chatTargetSeatId || document.getElementById('chatTargetSelect')?.value;
    chatInput.value = '';
    try {
      await fetchJson(`/api/teams/${state.activeTeamId}/chat`, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          target_seat_id: targetSeatId,
          project_id: state.activeProjectId || '',
        }),
      });
    } catch (err) {
      showToast(`Could not send message: ${err.message}`, 'error');
    }
  });

  const setInspTab = (tab) => {
    state.inspectorTab = tab;
    document.getElementById('inspectorActivity')?.classList.toggle('hidden', tab !== 'activity');
    document.getElementById('inspectorTerminal')?.classList.toggle('hidden', tab !== 'terminal');
    document.getElementById('inspectorFiles')?.classList.toggle('hidden', tab !== 'files');

    const tabMap = {
      activity: 'inspTabActivity',
      terminal: 'inspTabTerminal',
      files: 'inspTabFiles',
    };
    for (const [k, id] of Object.entries(tabMap)) {
      const el = document.getElementById(id);
      if (el) {
        el.className = `rig-btn rig-btn-xs ${k === tab ? 'rig-btn-soft' : 'rig-btn-ghost'}`;
      }
    }
    renderInspector();
  };
  document.getElementById('inspTabActivity')?.addEventListener('click', () => setInspTab('activity'));
  document.getElementById('inspTabTerminal')?.addEventListener('click', () => setInspTab('terminal'));
  document.getElementById('inspTabFiles')?.addEventListener('click', () => setInspTab('files'));

  document.getElementById('btnStopSeat')?.addEventListener('click', async () => {
    if (!state.selectedSeatId) return;
    try {
      await fetchJson(`/api/seats/${state.selectedSeatId}/stop`, {
        method: 'POST',
        body: JSON.stringify({ project_id: state.activeProjectId || '' }),
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btnResetSeat')?.addEventListener('click', async () => {
    if (!state.selectedSeatId || !state.activeTeamId) return;
    try {
      await fetchJson(`/api/seats/${state.selectedSeatId}/reset-session`, {
        method: 'POST',
        body: JSON.stringify({ project_id: state.activeProjectId || '' }),
      });
      state.terminalBuffers[state.selectedSeatId] = '';
      await loadTeamState(state.activeTeamId, state.activeProjectId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
  let lastFocusHealthAt = 0;
  const refreshHealthOnFocus = () => {
    const now = Date.now();
    if (now - lastFocusHealthAt < 4000) return;
    lastFocusHealthAt = now;
    loadHealth(true)
      .then(() => refreshOpenConfigModal())
      .catch(() => {});
  };
  window.addEventListener('focus', refreshHealthOnFocus);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshHealthOnFocus();
  });
}

async function init() {
  bindUIEvents();
  await loadConfig();
  await Promise.all([loadAvailableProjects(), loadTeams()]);
  connectWebSocket({
    onEvent: handleRealtimeEvent,
    onReconnect: async () => {
      await loadTeams(state.activeTeamId, state.activeProjectId);
    },
  });
  loadHealth()
    .then(() => refreshOpenConfigModal())
    .catch(() => {});
}

init();
