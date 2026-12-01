import { fetchJson } from './api.js';
import { state } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { connectWebSocket, refreshWsBadgeLabel } from './ws.js';
import {
  renderNodeGraph,
  updateGraphEdges,
  bindGraphCanvasEvents,
  setGraphEmptyActionHandlers,
} from './graph.js';
import {
  renderTeamsStudio,
  focusStudioTeam,
  confirmDiscardIfDirty,
  closeStudioDrawer,
} from './teams-studio.js';
import { createTeamFromTemplate, errorMessage } from './teams-service.js';
import { renderMatrixView } from './matrix.js';
import { renderChatTargets, renderChatStream } from './chat.js';
import { renderWorkspaceInbox, renderMatrixInbox } from './inbox.js';
import { renderInspector } from './inspector.js';
import {
  loadConfig,
  bindConfigModal,
  openConfigModal,
  refreshOpenConfigModal,
  setOnUiApplied,
  setHealthRefreshHandler,
  HEALTH_REREAD_MS,
} from './config.js';
import { openProjectModal, bindModalEvents, setModalsRefreshHandler } from './modals.js';
import {
  setRenderAll,
  loadAvailableProjects,
  loadHealth,
  loadTeams,
  loadTeamState,
  assignTeamToProject,
  submitQuestionAnswer,
  stopSeat,
  updateNavCounters,
  activateProject,
} from './data.js';
import {
  handleRealtimeEvent,
  setRealtimeRenderMatrix,
  holdRealtimeEvents,
  releaseRealtimeEvents,
  scheduleRender,
  runRenderSteps,
} from './realtime.js';
import { bindWindowControls } from './window-controls.js';
import { bindRail } from './rail.js';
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
  bindCenterTabEvents,
  bindInspectorEvents,
} from './layout.js';

// Reloads teams after a Studio edit without moving the active project's team.
async function reloadTeamsKeepingActive() {
  await loadTeams(state.activeTeamId, state.activeProjectId, { keepProjectTeamUnchanged: true });
}

// Studio "Assign to project" picker: any saved project, not only the active one.
async function assignStudioTeam(projectId, teamId) {
  if (!projectId) return;
  await assignTeamToProject(projectId, teamId);
}

function renderTeamsStudioView() {
  renderTeamsStudio({
    onAssign: assignStudioTeam,
    onChanged: reloadTeamsKeepingActive,
  });
}

// Former team-modal entry points (Studio header button, graph empty state): create a team
// from the template, then open it in Teams Studio.
let isCreatingTeam = false;
async function createTeamAndOpenStudio() {
  if (isCreatingTeam) return;
  isCreatingTeam = true;
  setCenterTab('teams');
  try {
    const team = await createTeamFromTemplate();
    if (!team?.id) return;
    // Focus before the reload: loadTeams -> renderAll re-renders the Studio on the new team.
    focusStudioTeam(team.id, { edit: true });
    showToast(t('toast_team_saved', { name: team.name }), 'success');
    await reloadTeamsKeepingActive();
  } catch (err) {
    showToast(errorMessage(err), 'error');
  } finally {
    isCreatingTeam = false;
  }
}

function openActiveTeamInStudio() {
  if (!state.activeTeamId) return;
  focusStudioTeam(state.activeTeamId);
  setCenterTab('teams');
}

// The mission eyebrow's team-name button; workspace.js fills its text and visibility.
function bindMissionTeamLink() {
  document.getElementById('missionTeamLink')?.addEventListener('click', openActiveTeamInStudio);
}

function renderMatrix() {
  renderMatrixView({
    onFocusProject: async (pid) => {
      if (!state.savedProjects.some((x) => x.id === pid)) return;
      try {
        await activateProject(pid);
      } catch (err) {
        showToast(t('toast_load_failed', { error: err.message }), 'error');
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
        showToast(t('toast_chat_send_failed', { error: err?.message || t('request_failed') }), 'error');
      }
    },
  });
  // Needs-you column on the matrix: answers can belong to a non-active project, so reload after.
  renderMatrixInbox({
    onSubmitAnswer: async (qid, a) => {
      const accepted = await submitQuestionAnswer(qid, a);
      await loadTeams(state.activeTeamId, state.activeProjectId);
      return accepted;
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

// Leaving the Studio tab: ask about unsaved edits (confirmDiscardIfDirty), then close its drawer so
// its focus trap does not outlive the hidden view. Sync `true` when nothing is dirty.
function leaveStudio() {
  const done = (ok) => {
    if (ok) closeStudioDrawer();
    return ok;
  };
  const answer = confirmDiscardIfDirty();
  return answer === true ? done(true) : answer.then(done);
}

// Each part is isolated: one throwing renderer is logged and the others still paint.
function renderAll() {
  runRenderSteps([
    ['navCounters', updateNavCounters],
    ['header', renderHeaderBar],
    ['projectSwitcher', renderProjectSwitcher],
    ['mission', renderWorkspaceMissionCard],
    ['lanes', renderWorkspaceLanes],
    ['chatTargets', renderChatTargets],
    ['inbox', () => renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer })],
    ['chat', renderChatStream],
    ['graph', renderNodeGraph],
    ['studio', renderTeamsStudioView],
    ['matrix', renderMatrix],
    ['tasks', renderTasksAndQuestionsView],
    ['inspector', renderInspector],
  ]);
}

function bindUIEvents() {
  bindGraphCanvasEvents();
  setGraphEmptyActionHandlers({
    onOpenTeamsStudio: () => setCenterTab('teams'),
    onNewTeam: createTeamAndOpenStudio,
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

  bindQuickJump();

  document.getElementById('btnStudioNewTeam')?.addEventListener('click', createTeamAndOpenStudio);
  bindMissionTeamLink();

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

  document.getElementById('btnStopSeat')?.addEventListener('click', () => stopSeat(state.selectedSeatId));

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
  // On focus the health route answers from its cache at once (no forced probe, which can take
  // 15-28 s after a long absence) and refreshes in the background; one re-read picks that up.
  let lastFocusHealthAt = 0;
  let focusHealthRereadTimer = null;
  const readHealth = () =>
    loadHealth()
      .then(() => refreshOpenConfigModal())
      .catch(() => {});
  const refreshHealthOnFocus = () => {
    const now = Date.now();
    if (now - lastFocusHealthAt < 4000) return;
    lastFocusHealthAt = now;
    readHealth();
    clearTimeout(focusHealthRereadTimer);
    focusHealthRereadTimer = setTimeout(readHealth, HEALTH_REREAD_MS);
  };
  window.addEventListener('focus', refreshHealthOnFocus);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshHealthOnFocus();
  });
}

async function init() {
  setRenderAll(renderAll);
  setRealtimeRenderMatrix(renderMatrix);
  setLayoutHandlers({
    renderTeamsStudioView,
    renderMatrix,
    setWorkspaceMode,
    setHeaderScreen,
    // layout.js flushes parts that went stale while their view was hidden.
    onViewShown: () => scheduleRender(),
    // Leaving the Studio with unsaved edits asks first (H3).
    canLeaveView: (from) => (from === 'teams' ? leaveStudio() : true),
  });
  setHeaderHandlers({
    loadTeams,
    activateProject,
    assignTeamToProject,
    openSettings,
    loadAvailableProjects,
  });
  // Rail width before anything paints into the shell.
  bindRail();
  bindUIEvents();
  bindWindowControls();
  // Sync the static markup with state once (screen, header group, workspace mode).
  setCenterTab(state.centerTab || 'graph');
  await loadConfig();
  // WS-first start-up: connect before the first load and hold events until the snapshot is in,
  // so nothing that happens during the load is lost. The socket connects even if the load fails.
  holdRealtimeEvents();
  connectWebSocket({
    onEvent: handleRealtimeEvent,
    onReconnect: async () => {
      holdRealtimeEvents();
      try {
        await loadTeams(state.activeTeamId, state.activeProjectId);
      } finally {
        releaseRealtimeEvents();
      }
    },
  });
  try {
    await Promise.all([loadAvailableProjects(), loadTeams()]);
  } catch (err) {
    console.error('Initial load failed:', err);
    showToast(t('toast_load_failed', { error: err?.message || String(err) }), 'error');
  } finally {
    releaseRealtimeEvents();
  }
  loadHealth()
    .then(() => refreshOpenConfigModal())
    .catch(() => {});
}

init();
