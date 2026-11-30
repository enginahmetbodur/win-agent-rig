// Data loading, team/project state and seat actions (moved verbatim from main.js).
import { fetchJson } from './api.js';
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { renderNodeGraph } from './graph.js';
import { renderChatTargets, resolveEscalationTargetSeatId } from './chat.js';
import { renderWorkspaceInbox, pushSessionActivity } from './inbox.js';
import { renderCliBadges, renderHeaderBar } from './header.js';
import { renderTasksAndQuestionsView } from './tasks-view.js';

// Late-bound: main.js registers its renderAll at start-up.
let renderAll = () => {};

export function setRenderAll(fn) {
  renderAll = fn;
}

export async function loadAvailableProjects() {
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

export async function loadSavedProjects() {
  try {
    const data = await fetchJson('/api/saved-projects');
    if (Array.isArray(data.projects)) {
      state.savedProjects = data.projects;
      return;
    }
  } catch {}
  state.savedProjects = [];
}

export async function loadHealth(forceRefresh = false, targetCli = '') {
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

export function updateNavCounters() {
  const teamsCountEl = document.getElementById('teamsCountTab');
  if (teamsCountEl) teamsCountEl.textContent = String(state.teams.length);
  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = String(state.savedProjects.length);
}

export async function loadTeams(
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

export async function loadTeamState(teamId, projectId = state.activeProjectId) {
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

export function recomputeStats(obj) {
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

export async function assignTeamToProject(projectId, nextTeamId) {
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
    if (nextTeamId) {
      const assigned = state.teams.find((x) => x.id === nextTeamId);
      pushSessionActivity({
        kind: 'team_assigned',
        actorName: assigned?.name || nextTeamId,
        text: proj.name,
        refId: projectId,
      });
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

export async function submitQuestionAnswer(questionId, answerText) {
  try {
    if (state.teamData?.questions) {
      const q = state.teamData.questions.find((x) => x.id === questionId);
      if (q) {
        q.status = 'ANSWERED';
        q.user_answer = answerText;
      }
      renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer });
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

// Stops one seat by id. No caller since graph nodes lost their stop button (FE-INT3); kept for the inspector / F3b.
export async function stopSeat(seatId) {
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
}

// Inspector #btnStopSeat click handler (was inline in main.js bindUIEvents).
export async function stopSelectedSeat() {
  if (!state.selectedSeatId) return;
  try {
    await fetchJson(`/api/seats/${state.selectedSeatId}/stop`, {
      method: 'POST',
      body: JSON.stringify({ project_id: state.activeProjectId || '' }),
    });
  } catch (err) {
    showToast(err.message, 'error');
  }
}
