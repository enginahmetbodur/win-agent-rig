import { fetchJson } from './api.js';
import {
  state,
  CLI_META,
  escapeHtml,
  getInitials,
  getStatusMeta,
  getActiveProjectObj,
} from './state.js';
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
  if (teamsCountEl) teamsCountEl.textContent = String(state.teams.length);
  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = String(state.savedProjects.length);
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
    onSaveAgent: async (teamObj, updatedSeat) => {
      if (!teamObj?.id || !updatedSeat) return;
      try {
        const nextSeats = (teamObj.seats || [])
          .filter((s) => !s.is_ephemeral)
          .map((s) => {
            if (s.id === updatedSeat.id) {
              return {
                id: s.id,
                name: updatedSeat.name,
                role: updatedSeat.role,
                cli: updatedSeat.cli,
                model: updatedSeat.model,
                is_lead: Boolean(updatedSeat.is_lead),
                system_prompt: updatedSeat.system_prompt || '',
              };
            }
            return {
              id: s.id,
              name: s.name,
              role: s.role,
              cli: s.cli,
              model: s.model,
              is_lead: updatedSeat.is_lead ? false : Boolean(s.is_lead),
              system_prompt: s.system_prompt || '',
            };
          });

        const res = await fetchJson('/api/teams', {
          method: 'POST',
          body: JSON.stringify({
            id: teamObj.id,
            name: teamObj.name,
            description: teamObj.description || '',
            seats: nextSeats,
          }),
        });
        state.studioSelectedTeamId = res.team?.id || teamObj.id;
        state.studioSelectedSeatId = updatedSeat.id;
        await loadTeams(state.activeTeamId, state.activeProjectId, {
          keepProjectTeamUnchanged: true,
        });
        showToast(t('toast_team_saved', { name: res.team?.name || teamObj.name }), 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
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
    renderWorkspaceMissionCard();
    renderWorkspaceLanes();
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
    renderWorkspaceMissionCard();
    renderWorkspaceLanes();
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
    renderWorkspaceMissionCard();
    renderWorkspaceLanes();
    renderNodeGraph();
    renderTasksAndQuestionsView();
  } else if (type === 'QUESTION_UPDATED') {
    const idx = state.teamData.questions.findIndex((q) => q.id === payload.id);
    const prevStatus = idx !== -1 ? state.teamData.questions[idx].status : null;
    if (idx !== -1) state.teamData.questions[idx] = payload;
    else state.teamData.questions.unshift(payload);
    renderHeaderBar();
    renderWorkspaceMissionCard();
    renderWorkspaceLanes();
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

function renderWorkspaceMissionCard() {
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

function renderWorkspaceLanes() {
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
  renderWorkspaceMissionCard();
  renderWorkspaceLanes();
  renderChatTargets();
  renderEscalatedQuestions({ onSubmitAnswer: submitQuestionAnswer });
  renderChatStream();
  renderNodeGraph();
  renderTeamsStudioView();
  renderMatrix();
  renderTasksAndQuestionsView();
  renderInspector();
}

function setWorkspaceMode(mode) {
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

let userCollapsedRightPanel = false;

function setCenterTab(tab) {
  state.centerTab = tab;
  document.getElementById('viewWorkspace')?.classList.toggle('hidden', tab !== 'graph');
  document.getElementById('viewTeamsStudio')?.classList.toggle('hidden', tab !== 'teams');
  document.getElementById('viewMatrixCanvas')?.classList.toggle('hidden', tab !== 'matrix');
  document.getElementById('viewTasksAndQuestions')?.classList.toggle('hidden', tab !== 'tasks');

  // Teams Studio uses its own inline right-hand Agent Editor (hide Command Chat rail cleanly while inside Teams Studio)
  const rightPanel = document.getElementById('rightPanel');
  const rightResizer = document.getElementById('rightResizer');
  const rightBtn = document.getElementById('btnToggleRightPanel');
  const hideRightForStudio = tab === 'teams' || userCollapsedRightPanel;
  rightPanel?.classList.toggle('hidden', hideRightForStudio);
  rightResizer?.classList.toggle('hidden', hideRightForStudio);
  rightBtn?.classList.toggle('opacity-50', hideRightForStudio);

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
  if (tab === 'graph') {
    setWorkspaceMode(state.workspaceMode || 'graph');
  }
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
  if (panelId === 'rightPanel') {
    userCollapsedRightPanel = collapsed;
  }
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

  const iconRail = document.getElementById('primaryIconRail');
  const setIconRailExpanded = (expanded, { save = false } = {}) => {
    if (!iconRail) return;
    iconRail.classList.toggle('is-expanded', Boolean(expanded));
    if (save) {
      try {
        window.localStorage?.setItem('rig-rail-expanded', expanded ? '1' : '0');
      } catch {}
    }
  };
  try {
    if (window.localStorage?.getItem('rig-rail-expanded') === '1') {
      setIconRailExpanded(true);
    }
  } catch {}
  document.getElementById('btnToggleIconRail')?.addEventListener('click', () => {
    const next = !iconRail?.classList.contains('is-expanded');
    setIconRailExpanded(next, { save: true });
    if (state.centerTab === 'graph' && state.workspaceMode === 'graph') {
      setTimeout(() => updateGraphEdges(), 200);
    }
  });

  document.getElementById('tabBtnGraph')?.addEventListener('click', () => setCenterTab('graph'));
  document.getElementById('tabBtnTeams')?.addEventListener('click', () => setCenterTab('teams'));
  document.getElementById('tabBtnMatrix')?.addEventListener('click', () => setCenterTab('matrix'));
  document.getElementById('tabBtnTasks')?.addEventListener('click', () => setCenterTab('tasks'));

  document
    .getElementById('btnWorkspaceModeLanes')
    ?.addEventListener('click', () => setWorkspaceMode('lanes'));
  document
    .getElementById('btnWorkspaceModeGraph')
    ?.addEventListener('click', () => setWorkspaceMode('graph'));

  const quickInp = document.getElementById('quickJumpInput');
  const quickDrop = document.getElementById('quickJumpDropdown');
  const closeQuickDrop = () => quickDrop?.classList.add('hidden');
  const renderQuickDrop = (query = '') => {
    if (!quickDrop) return;
    const q = String(query || '').trim().toLowerCase();
    const items = [];
    for (const p of state.savedProjects || []) {
      if (!q || p.name.toLowerCase().includes(q) || (p.project_path || '').toLowerCase().includes(q)) {
        items.push({ kind: 'project', id: p.id, label: p.name, sub: p.project_path || '' });
      }
    }
    for (const tm of state.teams || []) {
      if (!q || tm.name.toLowerCase().includes(q)) {
        items.push({ kind: 'team', id: tm.id, label: tm.name, sub: `${(tm.seats || []).length} agents` });
      }
    }
    for (const s of state.teamData?.team?.seats || []) {
      if (!q || s.name.toLowerCase().includes(q) || (s.role || '').toLowerCase().includes(q)) {
        items.push({ kind: 'seat', id: s.id, label: s.name, sub: `${s.cli} · ${s.model || ''}` });
      }
    }
    if (items.length === 0) {
      quickDrop.innerHTML = `<div class="px-3 py-2 text-xs rig-text-muted">No matching items</div>`;
    } else {
      quickDrop.innerHTML = items
        .slice(0, 12)
        .map(
          (it) => `
          <button type="button" data-qj-kind="${escapeHtml(it.kind)}" data-qj-id="${escapeHtml(
            it.id
          )}" class="w-full px-3 py-2 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/5 text-xs">
            <span class="font-semibold rig-text-primary truncate">${escapeHtml(it.label)}</span>
            <span class="rig-text-muted font-mono text-[10.5px] truncate max-w-[170px]">${escapeHtml(
              it.sub
            )}</span>
          </button>`
        )
        .join('');
    }
    quickDrop.classList.remove('hidden');
    quickDrop.querySelectorAll('[data-qj-kind]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.qjKind;
        const id = btn.dataset.qjId;
        closeQuickDrop();
        if (quickInp) quickInp.value = '';
        if (kind === 'project') {
          state.activeProjectId = id;
          const proj = state.savedProjects.find((x) => x.id === id);
          if (proj?.team_id) state.activeTeamId = proj.team_id;
          setCenterTab('graph');
          await loadTeams(state.activeTeamId, id);
        } else if (kind === 'team') {
          state.studioSelectedTeamId = id;
          setCenterTab('teams');
          renderTeamsStudioView();
        } else if (kind === 'seat') {
          state.selectedSeatId = id;
          setCenterTab('graph');
          renderInspector();
          setRightTab('inspector');
        }
      });
    });
  };
  quickInp?.addEventListener('focus', () => renderQuickDrop(quickInp.value));
  quickInp?.addEventListener('input', () => renderQuickDrop(quickInp.value));
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.rig-search-box')) closeQuickDrop();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      quickInp?.focus();
      quickInp?.select();
    } else if (e.key === 'Escape') {
      closeQuickDrop();
    }
  });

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
