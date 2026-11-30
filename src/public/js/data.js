// Data loading, team/project state and seat actions (moved verbatim from main.js).
import { fetchJson } from './api.js';
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { resolveEscalationTargetSeatId } from './chat.js';
import { pushSessionActivity } from './inbox.js';
import { renderCliBadges } from './header.js';
// Import cycle (realtime.js imports this module): safe because scheduleRender is only called at
// run time, never while the modules are being evaluated.
import { scheduleRender, holdRealtimeEvents, releaseRealtimeEvents } from './realtime.js';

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
    state.cliHealthLoaded = true;
    renderCliBadges();
    return state.cliHealth;
  } catch (err) {
    console.error('Health check failed:', err);
    // A failed first check must not leave the header on "Checking runtimes…" forever.
    if (!state.cliHealthLoaded) {
      state.cliHealthLoaded = true;
      renderCliBadges();
    }
    return state.cliHealth;
  }
}

export function updateNavCounters() {
  const teamsCountEl = document.getElementById('teamsCountTab');
  if (teamsCountEl) teamsCountEl.textContent = String(state.teams.length);
  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = String(state.savedProjects.length);
}

// Pure: which team becomes active after a reload. With `keepProjectTeamUnchanged` the active
// project's team wins (null if it has none); without a project the current team is kept while
// it still exists (E4). Otherwise a known `preferTeamId` wins, then the project's team, then the
// current team when there is no project.
export function resolveActiveTeamId({
  teams = [],
  activeProj = null,
  activeTeamId = null,
  preferTeamId = null,
  keepProjectTeamUnchanged = false,
} = {}) {
  const exists = (id) => Boolean(id) && (teams || []).some((tm) => tm.id === id);
  const projectTeam = exists(activeProj?.team_id) ? activeProj.team_id : null;
  if (keepProjectTeamUnchanged) {
    if (activeProj) return projectTeam;
    return exists(activeTeamId) ? activeTeamId : null;
  }
  if (exists(preferTeamId)) return preferTeamId;
  if (activeProj) return projectTeam;
  return exists(activeTeamId) ? activeTeamId : null;
}

// Generation of the newest loadTeams call (M2): an older response never overwrites a newer one.
let loadTeamsGen = 0;

// Pure (M2): a loadTeams result is applied only when no newer call started and the active project
// did not change while it was in flight.
export function isCurrentLoadTeams({ gen, latestGen, projectAtStart, projectNow }) {
  return gen === latestGen && projectAtStart === projectNow;
}

// Returns false when the response was stale and dropped. Realtime events are held while the
// teams and the snapshot load, then replayed on top of them (M1).
export async function loadTeams(
  preferTeamId = null,
  preferProjectId = null,
  { keepProjectTeamUnchanged = false } = {}
) {
  const gen = ++loadTeamsGen;
  const projectAtStart = state.activeProjectId;
  const current = () =>
    isCurrentLoadTeams({ gen, latestGen: loadTeamsGen, projectAtStart, projectNow: state.activeProjectId });
  holdRealtimeEvents();
  try {
    const data = await fetchJson('/api/teams');
    if (!current()) return false;
    state.teams = data.teams || [];
    await loadSavedProjects();
    if (!current()) return false;
    return await applyLoadedTeams(preferTeamId, preferProjectId, keepProjectTeamUnchanged);
  } finally {
    releaseRealtimeEvents();
  }
}

async function applyLoadedTeams(preferTeamId, preferProjectId, keepProjectTeamUnchanged) {

  if (preferProjectId && state.savedProjects.some((p) => p.id === preferProjectId)) {
    state.activeProjectId = preferProjectId;
  } else if (
    !state.activeProjectId ||
    !state.savedProjects.some((p) => p.id === state.activeProjectId)
  ) {
    state.activeProjectId = state.savedProjects[0]?.id || null;
  }

  const activeProj = state.savedProjects.find((p) => p.id === state.activeProjectId);

  state.activeTeamId = resolveActiveTeamId({
    teams: state.teams,
    activeProj,
    activeTeamId: state.activeTeamId,
    preferTeamId,
    keepProjectTeamUnchanged,
  });

  updateNavCounters();

  if (state.activeTeamId) {
    await loadTeamState(state.activeTeamId, state.activeProjectId);
  } else {
    state.teamData = null;
    state.selectedSeatId = null;
    state.chatTargetSeatId = null;
    renderAll();
  }
  return true;
}

// Snapshot caps; the same numbers as realtime.js MESSAGE_CAP / ACTIVITY_LOG_CAP (literals here
// so this module does not read realtime.js bindings at evaluation time).
const SNAPSHOT_MESSAGE_CAP = 500;
const SNAPSHOT_ACTIVITY_LOG_CAP = 1000;

// Pure: keeps the newest entries of a team-state snapshot; mutates and returns `data`.
export function trimTeamSnapshot(data) {
  data.messages = (data.messages || []).slice(-SNAPSHOT_MESSAGE_CAP);
  data.activity_logs = (data.activity_logs || []).slice(-SNAPSHOT_ACTIVITY_LOG_CAP);
  return data;
}

// Pure: a team-state response is applied only if it is the latest request and its team is still
// the active one (fast project switching otherwise lets an older response win).
export function isCurrentTeamStateResponse({ seq, latestSeq, teamId, activeTeamId }) {
  return seq === latestSeq && Boolean(teamId) && teamId === activeTeamId;
}

let teamStateSeq = 0;

// Returns true when the response was applied, false when it was stale and ignored.
export async function loadTeamState(teamId, projectId = state.activeProjectId) {
  const seq = ++teamStateSeq;
  const q = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const data = await fetchJson(`/api/teams/${teamId}/state${q}`);
  if (
    !isCurrentTeamStateResponse({
      seq,
      latestSeq: teamStateSeq,
      teamId,
      activeTeamId: state.activeTeamId,
    })
  ) {
    return false;
  }
  state.teamData = trimTeamSnapshot(data);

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
  return true;
}

// Switches to a saved project. The active team becomes the project's team, or none: a project
// without a team must not keep showing the previous project's team.
export async function activateProject(projectId) {
  const proj = (state.savedProjects || []).find((p) => p.id === projectId);
  if (!proj) return;
  holdRealtimeEvents();
  try {
    state.activeProjectId = proj.id;
    state.activeTeamId = proj.team_id || null;
    await loadTeams(state.activeTeamId, proj.id);
  } finally {
    releaseRealtimeEvents();
  }
}

// Pure: the team / saved-project list objects carry open items only (the server lists them that
// way); the state route (state.teamData) keeps closed ones too.
const CLOSED_TASK_STATUSES = new Set(['COMPLETED', 'CANCELLED']);
const CLOSED_QUESTION_STATUSES = new Set(['ANSWERED', 'CANCELLED']);

export function isOpenTask(status) {
  return !CLOSED_TASK_STATUSES.has(status);
}

export function isOpenQuestion(status) {
  return !CLOSED_QUESTION_STATUSES.has(status);
}

// List-object stats, the same shape as the server's: no completed count (the lists hold open
// tasks only; completed work is in state.teamData.tasks).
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
    // Only an assignment to the active project changes the active team.
    const preferTeamId =
      projectId === state.activeProjectId ? nextTeamId || null : state.activeTeamId;
    await loadTeams(preferTeamId, state.activeProjectId);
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

const ANSWER_RENDER_PARTS = ['inbox', 'chat', 'graph', 'tasks', 'header', 'mission', 'lanes'];

// Optimistic answer: the question leaves "Needs you" at once and comes back if the POST fails,
// so the agent is never left waiting on an answer that was not delivered.
export async function submitQuestionAnswer(questionId, answerText) {
  const q = (state.teamData?.questions || []).find((x) => x.id === questionId) || null;
  const prev = q ? { status: q.status, user_answer: q.user_answer } : null;
  if (q) {
    q.status = 'ANSWERED';
    q.user_answer = answerText;
    scheduleRender(...ANSWER_RENDER_PARTS);
  }
  try {
    await fetchJson(`/api/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer: answerText }),
    });
    return true;
  } catch (err) {
    // Restore only if nothing (e.g. a realtime QUESTION_UPDATED) replaced our optimistic answer.
    if (q && prev && q.status === 'ANSWERED' && q.user_answer === answerText) {
      q.status = prev.status;
      q.user_answer = prev.user_answer;
      scheduleRender(...ANSWER_RENDER_PARTS);
    }
    showToast(t('toast_answer_failed', { error: err?.message || String(err) }), 'error');
    return false;
  }
}

// The single stop-seat path (toast + reload); the inspector's #btnStopSeat calls it.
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
