import { fetchJson } from './api.js';
import { state, getActiveProjectObj } from './state.js';
import { t, getLocale } from './i18n.js';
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
import { renderChatTargets, renderEscalatedQuestions, renderChatStream } from './chat.js';
import { renderInspector } from './inspector.js';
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
} from './modals.js';
import {
  setRenderAll,
  loadAvailableProjects,
  loadHealth,
  loadTeams,
  loadTeamState,
  assignTeamToProject,
  submitQuestionAnswer,
  stopSeat,
  stopSelectedSeat,
} from './data.js';
import { handleRealtimeEvent, setRealtimeRenderMatrix } from './realtime.js';
import { renderCliBadges, renderHeaderBar } from './header.js';
import { renderProjectsDock, renderTeamsDock, setDockRenderAll } from './dock.js';
import {
  renderWorkspaceMissionCard,
  renderWorkspaceLanes,
  setWorkspaceMode,
  bindWorkspaceEvents,
} from './workspace.js';
import { renderTasksAndQuestionsView } from './tasks-view.js';
import { bindQuickJump } from './quickjump.js';
import { bindComposer } from './composer.js';
import {
  setLayoutHandlers,
  setCenterTab,
  setRightTab,
  togglePanel,
  bindCenterTabEvents,
  bindRightTabEvents,
  bindInspectorTabEvents,
} from './layout.js';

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

function bindUIEvents() {
  bindGraphCanvasEvents();
  setGraphSelectionHandler((openInspector) => {
    renderInspector();
    if (openInspector) setRightTab('inspector');
  });
  setGraphStopSeatHandler(stopSeat);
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

  bindCenterTabEvents();

  bindWorkspaceEvents();

  bindQuickJump({ renderTeamsStudioView });

  bindRightTabEvents();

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

  bindComposer();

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

  bindInspectorTabEvents();

  document.getElementById('btnStopSeat')?.addEventListener('click', stopSelectedSeat);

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
  setRenderAll(renderAll);
  setDockRenderAll(renderAll);
  setRealtimeRenderMatrix(renderMatrix);
  setLayoutHandlers({ renderTeamsStudioView, renderMatrix, setWorkspaceMode });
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
