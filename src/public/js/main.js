import { fetchJson } from './api.js';
import { state } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { connectWebSocket, refreshWsBadgeLabel } from './ws.js';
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
  bindConfigModal,
  openConfigModal,
  refreshOpenConfigModal,
  setOnUiApplied,
  setHealthRefreshHandler,
} from './config.js';
import {
  openTeamModal,
  openProjectModal,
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
  updateNavCounters,
} from './data.js';
import { handleRealtimeEvent, setRealtimeRenderMatrix } from './realtime.js';
import {
  renderCliBadges,
  renderHeaderBar,
  renderProjectSwitcher,
  setHeaderScreen,
  setHeaderHandlers,
  bindHeaderEvents,
} from './header.js';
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
  openInspector,
  bindCenterTabEvents,
  bindInspectorEvents,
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

function openSettings(tab) {
  if (tab) state.configTab = tab;
  openConfigModal();
}

async function stopActiveTeam() {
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
}

function renderAll() {
  updateNavCounters();
  renderHeaderBar();
  renderProjectSwitcher();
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
  // Any node click opens the inspector drawer (the card's inspect button included).
  setGraphSelectionHandler(() => {
    if (state.selectedSeatId) openInspector(state.selectedSeatId, 'activity');
    else renderInspector();
  });
  setGraphStopSeatHandler(stopSeat);
  setGraphEmptyActionHandlers({
    onOpenTeamsStudio: () => setCenterTab('teams'),
    onNewTeam: () => openTeamModal('new'),
    onNewProject: () => openProjectModal('new'),
  });

  setOnUiApplied(() => {
    refreshWsBadgeLabel();
    renderCliBadges();
    updateGraphEdges();
    renderAll();
  });

  bindConfigModal();
  setHealthRefreshHandler(loadHealth);
  bindModalEvents();
  setModalsRefreshHandler(async ({ preferTeamId, preferProjectId, keepProjectTeamUnchanged } = {}) => {
    await loadAvailableProjects();
    await loadTeams(preferTeamId ?? state.activeTeamId, preferProjectId ?? state.activeProjectId, {
      keepProjectTeamUnchanged: Boolean(keepProjectTeamUnchanged),
    });
  });

  bindCenterTabEvents();

  bindWorkspaceEvents();

  bindQuickJump({ renderTeamsStudioView });

  bindHeaderEvents();

  bindComposer();

  // The mission card's stop button is static markup (workspace.js only toggles `disabled`).
  document.getElementById('btnStopTeam')?.addEventListener('click', stopActiveTeam);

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

  bindInspectorEvents();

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
  setRealtimeRenderMatrix(renderMatrix);
  setLayoutHandlers({ renderTeamsStudioView, renderMatrix, setWorkspaceMode, setHeaderScreen });
  setHeaderHandlers({ loadTeams, loadTeamState, assignTeamToProject, openSettings, loadAvailableProjects });
  bindUIEvents();
  // Sync the static markup with state once (screen, header group, workspace mode).
  setCenterTab(state.centerTab || 'graph');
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
