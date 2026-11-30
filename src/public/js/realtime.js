// WebSocket realtime event handler (moved verbatim from main.js).
import { state } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { renderNodeGraph } from './graph.js';
import { renderChatTargets, renderChatStream, resolveEscalationTargetSeatId } from './chat.js';
import { renderWorkspaceInbox } from './inbox.js';
import {
  renderInspectorHeader,
  renderInspectorActivity,
  renderInspectorFiles,
} from './inspector.js';
import { loadTeams, recomputeStats, submitQuestionAnswer } from './data.js';
import { renderHeaderBar } from './header.js';
import { renderWorkspaceMissionCard, renderWorkspaceLanes } from './workspace.js';
import { renderTasksAndQuestionsView } from './tasks-view.js';
import { focusChatOnSeat } from './composer.js';

// Late-bound: main.js registers its renderMatrix at start-up.
let renderMatrix = () => {};

export function setRealtimeRenderMatrix(fn) {
  renderMatrix = fn;
}

export function handleRealtimeEvent(evt) {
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
    renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer });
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
    renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer });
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
    renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer });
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
