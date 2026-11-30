/**
 * Shared mutable orchestrator state and low-level helpers (seat status, logging, broadcast).
 * This module must not import orchestrator.mjs, cli-process.mjs or bus-commands.mjs.
 */

import {
  nowIso,
  getSeatById,
  updateSeatState,
  insertActivityLog,
} from './db.mjs';
import {
  RIG_BUS_TOKEN,
} from './security.mjs';

export function turnKey(seatId, projectId = '') {
  return `${projectId || ''}::${seatId}`;
}

// Active running child processes per turnKey
export const activeProcesses = new Map();
// Active turn metadata per turnKey (tracks bus actions executed mid-turn, cancellation, abort)
export const activeTurns = new Map();
// Per-seat/project execution queue so turns for the same seat in a project run sequentially
export const seatQueues = new Map();
// Cancellation generation counter per turnKey so cancelled queued turns skip cleanly
export const seatCancelGen = new Map();
// Last broadcast signature per turnKey to avoid redundant SQLite writes/WS traffic on streaming deltas
export const lastSeatBroadcastState = new Map();

// Tree kills still running after an executor rejected on abort/timeout, per turnKey. runSeatTurn
// waits for them (capped) before it starts the next attempt for the same seat.
export const pendingKills = new Map();

/** Records a kill in flight for `key`; the entry is removed when it settles. Returns the promise. */
export function trackPendingKill(key, killPromise) {
  const p = Promise.resolve(killPromise).catch(() => false);
  pendingKills.set(key, p);
  p.then(() => {
    if (pendingKills.get(key) === p) pendingKills.delete(key);
  });
  return p;
}

/**
 * Returns a promise that resolves when the pending kill for `key` settled, or after `capMs`.
 * Returns null (synchronously, so the caller does not yield) when no kill is pending.
 */
export function waitForPendingKill(key, capMs = 5000) {
  const p = pendingKills.get(key);
  if (!p) return null;
  let timer = null;
  const cap = new Promise((resolve) => {
    timer = setTimeout(resolve, capMs);
    timer.unref?.();
  });
  return Promise.race([p, cap]).finally(() => clearTimeout(timer));
}

export let activeBusToken = RIG_BUS_TOKEN;
export function setBusToken(token) {
  activeBusToken = token || RIG_BUS_TOKEN;
}

// Base URL of the running HTTP server ('' until the server listens). The server never reads
// process.env.RIG_SERVER_URL; createAppServer.start() sets this after listening.
let serverUrl = '';
export function setServerUrl(url) {
  serverUrl = typeof url === 'string' ? url : '';
}
export function getServerUrl() {
  return serverUrl;
}

let broadcastFn = () => {};
export function setBroadcaster(fn) {
  broadcastFn = fn;
}

export let workspacePrepWaiter = async () => {};
export function setWorkspacePrepWaiter(fn) {
  workspacePrepWaiter = typeof fn === 'function' ? fn : async () => {};
}

export function broadcast(teamId, type, payload, projectId = '') {
  broadcastFn({
    team_id: teamId,
    project_id: projectId || payload?.project_id || '',
    type,
    payload,
    timestamp: nowIso(),
  });
}

export function emitLog(
  teamId,
  seatId,
  taskId,
  eventType,
  summary,
  rawText = '',
  projectId = ''
) {
  const entry = insertActivityLog({
    team_id: teamId,
    project_id: projectId,
    seat_id: seatId,
    task_id: taskId || '',
    event_type: eventType,
    summary,
    raw_text: rawText,
  });
  broadcast(teamId, 'ACTIVITY_LOG', entry, projectId);
  return entry;
}

export function setSeatStatus(seatId, status, currentAction, extra = {}) {
  const isBool = typeof extra === 'boolean';
  const projectId = !isBool ? extra.projectId || '' : '';
  const phase = !isBool ? extra.phase : undefined;
  const hasSession = isBool ? extra : extra.has_session;
  const sessionId = !isBool ? extra.session_id : undefined;
  const model = !isBool ? extra.model : undefined;
  const worktreePath = !isBool ? extra.worktree_path : undefined;
  const force = !isBool && Boolean(extra.force);

  const key = turnKey(seatId, projectId);
  const sig = JSON.stringify({
    status: status ?? null,
    phase: phase ?? null,
    currentAction: currentAction ?? null,
    hasSession: hasSession ?? null,
    sessionId: sessionId ?? null,
    model: model ?? null,
    worktreePath: worktreePath ?? null,
  });
  if (!force && lastSeatBroadcastState.get(key) === sig) {
    return getSeatById(seatId, projectId);
  }
  lastSeatBroadcastState.set(key, sig);

  const updated = updateSeatState(seatId, {
    project_id: projectId,
    status,
    phase,
    current_action: currentAction,
    has_session: hasSession,
    session_id: sessionId,
    model,
    worktree_path: worktreePath,
  });
  if (updated) {
    broadcast(
      updated.team_id,
      'SEAT_UPDATED',
      {
        ...updated,
        project_id: projectId,
      },
      projectId
    );
  }
  return updated;
}
