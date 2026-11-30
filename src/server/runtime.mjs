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
// Namespace import: setTeamPaused / loadPausedTeamIds (provided by db.mjs) are looked up at call
// time, so this module still links while they are absent.
import * as dbModule from './db.mjs';

/**
 * The deepest sub-agent level the rig allows (a persistent seat is depth 1). Single source for
 * orchestrator.mjs / bus-commands.mjs (spawn gate) and workspace.mjs (constitution text).
 */
export const MAX_SUBAGENT_DEPTH = 3;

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

// ---------------------------------------------------------------------------
// Team halt state (R3): null | 'paused' | 'stopped'.
// 'paused' is persisted to teams.paused (db.setTeamPaused) and restored at start; 'stopped' is
// in-memory only. While paused, new turns are parked in heldTurns (FIFO) and replayed on resume.
// ---------------------------------------------------------------------------

const HALT_STATES = new Set(['paused', 'stopped']);
export const haltState = new Map();
export const heldTurns = new Map();
let haltLoaded = false;

/** Fills the halt map from teams.paused once (no-op when db.loadPausedTeamIds is absent). */
export function loadHaltStateFromDb() {
  haltLoaded = true;
  const load = dbModule.loadPausedTeamIds;
  if (typeof load !== 'function') return 0;
  let ids = [];
  try {
    ids = load() || [];
  } catch {
    ids = [];
  }
  for (const id of ids) {
    if (id && !haltState.has(id)) haltState.set(String(id), 'paused');
  }
  return ids.length;
}

function ensureHaltLoaded() {
  if (!haltLoaded) loadHaltStateFromDb();
}

export function getTeamHalt(teamId) {
  ensureHaltLoaded();
  return haltState.get(String(teamId || '')) || null;
}

export function isTeamHalted(teamId) {
  return getTeamHalt(teamId) !== null;
}

export function heldTurnCount(teamId) {
  return heldTurns.get(String(teamId || ''))?.length || 0;
}

/**
 * Sets (state 'paused' | 'stopped') or clears (null) the halt state of a team. Persists the paused
 * flag through db.setTeamPaused when available and broadcasts TEAM_HALT_CHANGED. Returns the new
 * state. Clearing does not replay held turns (see releaseHeldTurns / orchestrator.resumeTeam).
 */
export function setTeamHalt(teamId, state) {
  ensureHaltLoaded();
  const id = String(teamId || '');
  if (!id) return null;
  const next = HALT_STATES.has(state) ? state : null;
  const prev = haltState.get(id) || null;
  if (next) haltState.set(id, next);
  else haltState.delete(id);
  const wasPaused = prev === 'paused';
  const isPaused = next === 'paused';
  if (wasPaused !== isPaused && typeof dbModule.setTeamPaused === 'function') {
    try {
      dbModule.setTeamPaused(id, isPaused);
    } catch (err) {
      console.error(`[halt] setTeamPaused(${id}) failed: ${err?.message || err}`);
    }
  }
  if (prev !== next) {
    broadcast(id, 'TEAM_HALT_CHANGED', {
      team_id: id,
      halted: next,
      held_turns: heldTurnCount(id),
    });
  }
  return next;
}

/**
 * Forgets a deleted team's halt state and held turns (no broadcast, no db write: the team row is
 * gone), so a team re-created with the same id does not start paused.
 */
export function clearTeamHalt(teamId) {
  const id = String(teamId || '');
  haltState.delete(id);
  return clearHeldTurns(id);
}

/** Parks a turn launcher (a zero-arg function) for a paused team. Returns the held count. */
export function holdTurn(teamId, launch) {
  const id = String(teamId || '');
  if (!heldTurns.has(id)) heldTurns.set(id, []);
  const list = heldTurns.get(id);
  list.push(launch);
  return list.length;
}

/** Drops the held turns of a team without running them. Returns how many were dropped. */
export function clearHeldTurns(teamId) {
  const id = String(teamId || '');
  const n = heldTurns.get(id)?.length || 0;
  heldTurns.delete(id);
  return n;
}

/**
 * Runs the held turns of a team in FIFO order and empties the list. Returns the number released.
 * A launcher that throws is logged and skipped.
 */
export function releaseHeldTurns(teamId) {
  return runHeldTurns(teamId, takeHeldTurns(teamId));
}

/** Removes and returns the held turn launchers of a team (FIFO order). */
export function takeHeldTurns(teamId) {
  const id = String(teamId || '');
  const list = heldTurns.get(id) || [];
  heldTurns.delete(id);
  return list;
}

/** Runs launchers taken with takeHeldTurns in order. Returns how many were run. */
export function runHeldTurns(teamId, list) {
  const id = String(teamId || '');
  for (const launch of list) {
    try {
      launch();
    } catch (err) {
      console.error(`[halt] held turn for team ${id} failed to start: ${err?.message || err}`);
    }
  }
  return list.length;
}

// ---------------------------------------------------------------------------
// Process concurrency cap (S16): limits.max_concurrent_processes, default 16.
// ---------------------------------------------------------------------------

export const DEFAULT_MAX_CONCURRENT_PROCESSES = 16;
let processLimitResolver = () => DEFAULT_MAX_CONCURRENT_PROCESSES;
let runningProcessSlots = 0;
const processSlotWaiters = [];

/** Sets the function that returns the current cap (read on every acquire). */
export function setProcessLimitResolver(fn) {
  processLimitResolver = typeof fn === 'function' ? fn : () => DEFAULT_MAX_CONCURRENT_PROCESSES;
}

export function currentProcessLimit() {
  let n;
  try {
    n = Number(processLimitResolver());
  } catch {
    n = DEFAULT_MAX_CONCURRENT_PROCESSES;
  }
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_CONCURRENT_PROCESSES;
}

export function processSlotStats() {
  return { running: runningProcessSlots, waiting: processSlotWaiters.length, limit: currentProcessLimit() };
}

/**
 * Takes a free executor slot synchronously. Returns a release function, or null when the cap is
 * reached or other turns are already waiting (FIFO). Lets callers skip an await when not saturated.
 */
export function tryAcquireProcessSlot() {
  if (runningProcessSlots < currentProcessLimit() && processSlotWaiters.length === 0) {
    runningProcessSlots += 1;
    return makeSlotRelease();
  }
  return null;
}

/**
 * Waits for a free executor slot. Resolves to a release function (idempotent). When `signal`
 * aborts while waiting, the promise rejects with an AbortError and no slot is taken.
 */
export function acquireProcessSlot(signal) {
  if (runningProcessSlots < currentProcessLimit() && processSlotWaiters.length === 0) {
    runningProcessSlots += 1;
    return Promise.resolve(makeSlotRelease());
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null };
    if (signal) {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      waiter.onAbort = () => {
        const i = processSlotWaiters.indexOf(waiter);
        if (i >= 0) processSlotWaiters.splice(i, 1);
        reject(abortError());
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    processSlotWaiters.push(waiter);
  });
}

function abortError() {
  const err = new Error('Aborted while waiting for a process slot');
  err.name = 'AbortError';
  return err;
}

function makeSlotRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    runningProcessSlots = Math.max(0, runningProcessSlots - 1);
    drainProcessSlotWaiters();
  };
}

function drainProcessSlotWaiters() {
  while (processSlotWaiters.length && runningProcessSlots < currentProcessLimit()) {
    const waiter = processSlotWaiters.shift();
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    runningProcessSlots += 1;
    waiter.resolve(makeSlotRelease());
  }
}

/** Deletes every per-turnKey Map entry of a seat (all projects). Called when a seat is deleted. */
export function forgetSeatRuntimeState(seatId) {
  const suffix = `::${seatId}`;
  for (const map of [seatQueues, seatCancelGen, lastSeatBroadcastState, pendingKills]) {
    for (const key of [...map.keys()]) {
      if (String(key).endsWith(suffix)) map.delete(key);
    }
  }
}
