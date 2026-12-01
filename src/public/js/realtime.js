// WebSocket realtime event handler: applies events to state and schedules one batched render per
// animation frame for the views that are on screen.
import { state } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { renderNodeGraph } from './graph.js';
import { renderChatTargets, renderChatStream, resolveEscalationTargetSeatId } from './chat.js';
import { renderWorkspaceInbox } from './inbox.js';
import { renderInspectorHeader, renderInspectorActivity, renderInspectorFiles } from './inspector.js';
import {
  loadTeams,
  recomputeStats,
  submitQuestionAnswer,
  isOpenTask,
  isOpenQuestion,
} from './data.js';
import { renderHeaderBar } from './header.js';
import {
  renderWorkspaceMissionCard,
  renderWorkspaceLanes,
  renderWorkspaceAgentCount,
} from './workspace.js';
import { renderTasksAndQuestionsView } from './tasks-view.js';
import { focusChatOnSeat } from './composer.js';
import { isInspectorOpen } from './layout.js';
import { applyTeamHalt } from './team-halt.js';

export const MESSAGE_CAP = 500;
export const ACTIVITY_LOG_CAP = 1000;
// Events received while held (start-up / reconnect before the snapshot lands).
const HELD_EVENTS_CAP = 2000;

// Late-bound: main.js registers its renderMatrix at start-up.
let renderMatrix = () => {};

export function setRealtimeRenderMatrix(fn) {
  renderMatrix = fn;
}

// ---- Pure helpers ---------------------------------------------------------------

function tsOf(x) {
  const ms = Date.parse(x?.updated_at || '');
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure on its inputs except `list`, which it updates in place and returns (other code holds the
 * array reference). An item whose `id` is already present replaces that entry (merged, so a
 * partial payload keeps the old fields) unless the stored entry has a newer `updated_at`; a new
 * item is appended, or put first with `{ prepend: true }`. Over `cap`, the oldest entries go:
 * from the front when appending, from the back when prepending.
 */
export function upsertCapped(list, item, cap = Infinity, { prepend = false } = {}) {
  if (!Array.isArray(list) || !item) return list;
  const id = item.id;
  const idx = id === undefined || id === null ? -1 : list.findIndex((x) => x && x.id === id);
  if (idx !== -1) {
    const prev = list[idx];
    const prevMs = tsOf(prev);
    const nextMs = tsOf(item);
    if (prevMs !== null && nextMs !== null && nextMs < prevMs) return list;
    list[idx] = { ...prev, ...item };
    return list;
  }
  if (prepend) list.unshift(item);
  else list.push(item);
  const over = list.length - cap;
  if (over > 0) {
    if (prepend) list.splice(list.length - over, over);
    else list.splice(0, over);
  }
  return list;
}

export const RENDER_PARTS = Object.freeze([
  'header',
  'mission',
  'lanes',
  'graph',
  'inbox',
  'tasks',
  'matrix',
  'inspector',
  'chat',
]);

/**
 * Pure: which of `parts` are on screen. `centerTab` 'graph' is the workspace tab (mission always,
 * lanes or graph by `workspaceMode`); 'matrix' and 'tasks' need their tab; header, inbox and chat
 * (the composer target list sits outside the drawer) always; the inspector only while open.
 */
export function visibleParts(parts, { centerTab, workspaceMode, inspectorOpen } = {}) {
  const out = new Set();
  const onWorkspace = centerTab === 'graph';
  const lanesMode = workspaceMode === 'lanes';
  for (const part of parts || []) {
    let show = false;
    switch (part) {
      case 'header':
      case 'inbox':
      case 'chat':
        show = true;
        break;
      case 'mission':
        show = onWorkspace;
        break;
      case 'lanes':
        show = onWorkspace && lanesMode;
        break;
      case 'graph':
        show = onWorkspace && !lanesMode;
        break;
      case 'matrix':
        show = centerTab === 'matrix';
        break;
      case 'tasks':
        show = centerTab === 'tasks';
        break;
      case 'inspector':
        show = Boolean(inspectorOpen);
        break;
      default:
        show = false;
    }
    if (show) out.add(part);
  }
  return out;
}

// ---- Batched rendering ----------------------------------------------------------

const RENDERERS = {
  header: () => renderHeaderBar(),
  mission: () => renderWorkspaceMissionCard(),
  lanes: () => renderWorkspaceLanes(),
  graph: () => {
    renderNodeGraph();
    // The agent count badge sits in the card header in both modes.
    renderWorkspaceAgentCount();
  },
  inbox: () => renderWorkspaceInbox({ onSubmitAnswer: submitQuestionAnswer }),
  tasks: () => renderTasksAndQuestionsView(),
  matrix: () => renderMatrix(),
  // Not renderInspector(): that rewrites the terminal pane and loses its scroll position.
  inspector: () => {
    renderInspectorHeader();
    renderInspectorActivity();
    renderInspectorFiles();
  },
  chat: () => {
    renderChatTargets();
    renderChatStream();
  },
};

let pendingParts = new Set();
// Parts requested while their view was hidden; rendered on the first flush that finds them visible.
let staleParts = new Set();
let flushQueued = false;

function requestFrame(cb) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(cb);
  else setTimeout(cb, 16);
}

/**
 * Queues `parts` and renders them once on the next animation frame, skipping views that are not
 * on screen. Called with no arguments it only flushes parts that were skipped while hidden
 * (call it after a tab or mode switch).
 */
export function scheduleRender(...parts) {
  for (const part of parts) {
    if (Object.prototype.hasOwnProperty.call(RENDERERS, part)) pendingParts.add(part);
  }
  if (flushQueued) return;
  if (pendingParts.size === 0 && staleParts.size === 0) return;
  flushQueued = true;
  requestFrame(flushRender);
}

/**
 * Runs `[name, fn]` render steps in order; a step that throws is logged and the rest still run,
 * so one bad item (for example an agent message) cannot stop every later render.
 */
export function runRenderSteps(steps, logError = console.error) {
  for (const [name, fn] of steps) {
    try {
      fn();
    } catch (err) {
      logError(`Render error (${name}):`, err?.stack || err);
    }
  }
}

function flushRender() {
  flushQueued = false;
  const candidates = new Set([...staleParts, ...pendingParts]);
  pendingParts = new Set();
  if (typeof document === 'undefined') {
    // No DOM (node tests): nothing to paint, keep the parts for later.
    staleParts = candidates;
    return;
  }
  const visible = visibleParts(candidates, {
    centerTab: state.centerTab,
    workspaceMode: state.workspaceMode,
    inspectorOpen: isInspectorOpen(),
  });
  staleParts = new Set([...candidates].filter((p) => !visible.has(p)));
  for (const part of RENDER_PARTS) {
    if (!visible.has(part)) continue;
    try {
      RENDERERS[part]();
    } catch (err) {
      console.error(`Render error (${part}):`, err?.stack || err);
    }
  }
}

// ---- Event buffering (WS-first start-up) ----------------------------------------

let heldEvents = null;
let holdDepth = 0;

/** Start buffering events (socket open, snapshot not loaded yet). Calls nest. */
export function holdRealtimeEvents() {
  holdDepth += 1;
  if (!heldEvents) heldEvents = [];
}

/**
 * Ends one hold. When the last hold ends, applies the buffered events on top of the snapshot
 * and returns how many; an inner release returns 0 and keeps buffering.
 */
export function releaseRealtimeEvents() {
  if (holdDepth > 0) holdDepth -= 1;
  if (holdDepth > 0) return 0;
  const queue = heldEvents || [];
  heldEvents = null;
  for (const evt of queue) {
    try {
      applyRealtimeEvent(evt);
    } catch (err) {
      console.error(`Realtime replay error (${evt?.type || 'unknown'}):`, err?.stack || err);
    }
  }
  return queue.length;
}

// ---- Event handling -------------------------------------------------------------

export function handleRealtimeEvent(evt) {
  if (!evt) return;
  if (heldEvents) {
    heldEvents.push(evt);
    if (heldEvents.length > HELD_EVENTS_CAP) heldEvents.shift();
    return;
  }
  applyRealtimeEvent(evt);
}

function removeById(list, id) {
  const idx = Array.isArray(list) ? list.findIndex((x) => x && x.id === id) : -1;
  if (idx !== -1) list.splice(idx, 1);
}

// A team or saved-project list object: an open task / question is upserted, a closed one leaves.
function applyToListObject(obj, type, payload) {
  if (type === 'TASK_UPDATED') {
    if (isOpenTask(payload.status)) {
      obj.tasks = upsertCapped(obj.tasks || [], payload, Infinity, { prepend: true });
    } else removeById(obj.tasks, payload.id);
  } else if (type === 'QUESTION_UPDATED') {
    if (isOpenQuestion(payload.status)) {
      obj.questions = upsertCapped(obj.questions || [], payload, Infinity, { prepend: true });
    } else removeById(obj.questions, payload.id);
  }
}

export const MISSIONS_CAP = 10;
/**
 * Pure on `td` except the in-place update: the payload becomes `td.mission` and is upserted into
 * `td.missions` (by id, newest first by started_at, at most MISSIONS_CAP).
 */
export function applyMissionUpdate(td, payload) {
  if (!td || !payload || !payload.id) return td;
  td.mission = payload;
  const list = Array.isArray(td.missions) ? td.missions : [];
  const idx = list.findIndex((m) => m && m.id === payload.id);
  if (idx !== -1) list[idx] = { ...list[idx], ...payload };
  else list.unshift(payload);
  list.sort((a, b) => (Date.parse(b?.started_at || '') || 0) - (Date.parse(a?.started_at || '') || 0));
  if (list.length > MISSIONS_CAP) list.length = MISSIONS_CAP;
  td.missions = list;
  return td;
}

function applyRealtimeEvent(evt) {
  const { team_id, project_id, type } = evt;
  const payload = evt.payload || {};

  // Pause / resume / emergency stop: any team (the matrix and header list every team).
  if (type === 'TEAM_HALT_CHANGED') {
    applyTeamHalt(state, payload.team_id || team_id, payload.halted, payload.project_id || '');
    scheduleRender('mission', 'header', 'matrix');
    return;
  }

  // Team and saved-project list objects hold open tasks and questions only.
  const matchingProjects = (state.savedProjects || []).filter((p) =>
    project_id ? p.id === project_id : p.team_id === team_id
  );
  for (const proj of matchingProjects) {
    if (type === 'SEAT_UPDATED' && proj.seats) {
      const sIdx = proj.seats.findIndex((s) => s.id === payload.id);
      if (sIdx !== -1) proj.seats[sIdx] = { ...proj.seats[sIdx], ...payload };
    }
    applyToListObject(proj, type, payload);
    recomputeStats(proj);
  }
  const listEvent = type === 'TASK_UPDATED' || type === 'QUESTION_UPDATED';
  const matchingTeams = listEvent ? (state.teams || []).filter((tm) => tm && tm.id === team_id) : [];
  for (const tm of matchingTeams) {
    applyToListObject(tm, type, payload);
    recomputeStats(tm);
  }
  if (matchingProjects.length > 0 || matchingTeams.length > 0) scheduleRender('matrix', 'header');

  // The data must belong to that team too: during a project switch activeTeamId already names the
  // new team while teamData still holds the old one (M1).
  if (!state.teamData || team_id !== state.activeTeamId || state.teamData.team?.id !== team_id) return;
  if (project_id && state.activeProjectId && project_id !== state.activeProjectId) return;
  const td = state.teamData;

  if (type === 'SEAT_ADDED') {
    td.team = td.team || {};
    td.team.seats = upsertCapped(td.team.seats || [], payload);
    scheduleRender('header', 'mission', 'lanes', 'graph', 'inbox', 'chat');
  } else if (type === 'TEAM_UPDATED' || type === 'TEAM_ROSTER_UPDATED') {
    if (type === 'TEAM_ROSTER_UPDATED') {
      showToast(t('toast_roster_updated'), 'info');
    }
    loadTeams(state.activeTeamId, state.activeProjectId).catch(() => {});
  } else if (type === 'SEAT_UPDATED') {
    const seats = td.team?.seats || [];
    const idx = seats.findIndex((s) => s.id === payload.id);
    if (idx !== -1) seats[idx] = { ...seats[idx], ...payload };
    scheduleRender('header', 'mission', 'lanes', 'graph');
    if (state.selectedSeatId === payload.id) scheduleRender('inspector');
  } else if (type === 'TASK_UPDATED') {
    td.tasks = upsertCapped(td.tasks || [], payload, Infinity, { prepend: true });
    scheduleRender('header', 'mission', 'lanes', 'graph', 'tasks');
  } else if (type === 'QUESTION_UPDATED') {
    td.questions = td.questions || [];
    const prev = td.questions.find((q) => q.id === payload.id);
    const prevStatus = prev ? prev.status : null;
    upsertCapped(td.questions, payload, Infinity, { prepend: true });
    // The upsert keeps a newer stored entry over an older payload; act on what was stored.
    const stored = td.questions.find((q) => q.id === payload.id) || payload;
    scheduleRender('header', 'mission', 'lanes', 'graph', 'inbox', 'chat', 'tasks');
    if (prevStatus !== 'ESCALATED_TO_USER' && stored.status === 'ESCALATED_TO_USER') {
      const escSeatId = resolveEscalationTargetSeatId(td, stored);
      if (escSeatId) {
        focusChatOnSeat(escSeatId, {
          openRightPanel: true,
          notify: true,
          questionId: stored.id,
        });
      }
    }
  } else if (type === 'NEW_MESSAGE') {
    td.messages = td.messages || [];
    const isNew = payload.id == null || !td.messages.some((m) => m.id === payload.id);
    upsertCapped(td.messages, payload, MESSAGE_CAP);
    scheduleRender('inbox');
    if (
      isNew &&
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
      scheduleRender('chat');
    }
  } else if (type === 'MISSION_UPDATED') {
    applyMissionUpdate(td, payload);
    scheduleRender('mission', 'lanes', 'inbox', 'chat');
  } else if (type === 'ACTIVITY_LOG') {
    td.activity_logs = td.activity_logs || [];
    upsertCapped(td.activity_logs, payload, ACTIVITY_LOG_CAP);
    // Lane bars are built from the activity log.
    scheduleRender('lanes');
    if (state.selectedSeatId === payload.seat_id) scheduleRender('inspector');
  } else if (type === 'TERMINAL_CHUNK') {
    const prev = state.terminalBuffers[payload.seat_id] || '';
    state.terminalBuffers[payload.seat_id] = (prev + (payload.chunk || '')).slice(-25000);
    if (
      typeof document !== 'undefined' &&
      state.selectedSeatId === payload.seat_id &&
      state.inspectorTab === 'terminal'
    ) {
      const termEl = document.getElementById('inspectorTerminal');
      if (termEl) {
        termEl.textContent = state.terminalBuffers[payload.seat_id];
        termEl.scrollTop = termEl.scrollHeight;
      }
    }
  }
}
