/**
 * Mission records (schema v9). A mission starts when the user writes to a team + project that has
 * no ACTIVE mission (the /chat route's normal branch) and ends when that team + project is idle:
 * no queued, running or held turn and no open question. It then becomes DONE when every one of its
 * tasks is closed, else INCOMPLETE. Stopping the team marks it STOPPED.
 * Messages, tasks and questions created meanwhile carry its id (db.mjs: insertMessage + triggers).
 * Must not import orchestrator.mjs or bus-commands.mjs (they import this module).
 */

import { db, uid, nowIso, activeMissionId, getTeamSeats } from './db.mjs';
import { activeTurns, activeProcesses, broadcast, heldTurnCount } from './runtime.mjs';

export const MISSION_STATUSES = ['ACTIVE', 'DONE', 'INCOMPLETE', 'STOPPED'];
// Same open set as db.mjs OPEN_TASK_STATUSES_SQL / the stop sweep; everything else is closed.
const OPEN_TASK_STATUSES_SQL = `('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`;
const CLOSED_QUESTION_STATUSES_SQL = `('ANSWERED', 'CANCELLED')`;
const MISSION_LIST_LIMIT = 10;

const scopeKey = (teamId, projectId) => `${String(teamId || '')}::${String(projectId || '')}`;

/** First non-empty line of the goal without markdown emphasis / heading / quote markers, <= 120 chars. */
export function missionTitle(text) {
  const line =
    String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
  const clean = line
    .replace(/^(?:[#>]+\s*)+/, '')
    .replace(/\*\*|__|`/g, '')
    .trim();
  return clean.length > 120 ? clean.slice(0, 120) : clean;
}

export function getMissionById(id) {
  return db.prepare(`SELECT * FROM missions WHERE id = ?`).get(String(id || '')) || null;
}

/** Latest missions of a team + project, newest first. */
export function getTeamMissions(teamId, projectId = '', limit = MISSION_LIST_LIMIT) {
  return db
    .prepare(
      `SELECT * FROM missions WHERE team_id = ? AND project_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`
    )
    .all(String(teamId || ''), String(projectId || ''), limit);
}

/** The ACTIVE mission of a team + project, else the most recently ended one, else null. */
export function getCurrentMission(teamId, projectId = '') {
  const activeId = activeMissionId(teamId, projectId);
  if (activeId) return getMissionById(activeId);
  return (
    db
      .prepare(
        `SELECT * FROM missions WHERE team_id = ? AND project_id = ? AND status != 'ACTIVE'
         ORDER BY ended_at DESC, rowid DESC LIMIT 1`
      )
      .get(String(teamId || ''), String(projectId || '')) || null
  );
}

function broadcastMission(mission) {
  if (mission) broadcast(mission.team_id, 'MISSION_UPDATED', mission, mission.project_id || '');
}

/**
 * Records a user chat message (the /chat route's normal branch). With no ACTIVE mission for the
 * team + project, one is created first so the message itself belongs to it; otherwise the message
 * is a follow-up of the ACTIVE one. `insertFn` inserts the message and returns it.
 */
export function recordUserChatMessage(teamId, projectId, text, insertFn) {
  const team = String(teamId || '');
  const project = String(projectId || '');
  if (activeMissionId(team, project)) {
    return { message: insertFn(), created: false };
  }
  const now = nowIso();
  const id = uid('mis');
  // One transaction (a savepoint, so it also nests): a throwing insert leaves no ACTIVE mission
  // with an empty goal.
  let message;
  db.exec('SAVEPOINT record_user_chat');
  try {
    db.prepare(
      `INSERT INTO missions (id, team_id, project_id, title, goal_message_id, status, started_at, created_at)
       VALUES (?, ?, ?, ?, '', 'ACTIVE', ?, ?)`
    ).run(id, team, project, missionTitle(text), now, now);
    message = insertFn();
    db.prepare(`UPDATE missions SET goal_message_id = ? WHERE id = ?`).run(message?.id || '', id);
    db.exec('RELEASE record_user_chat');
  } catch (err) {
    try {
      db.exec('ROLLBACK TO record_user_chat');
      db.exec('RELEASE record_user_chat');
    } catch {}
    throw err;
  }
  broadcastMission(getMissionById(id));
  return { message, created: true };
}

// Turns queued or running per team + project (enqueueSeatTurn counts; held turns are counted by
// runtime.heldTurns). A turn's post-turn work (rig-actions, follow-up turns, auto-fallback) runs
// inside it, so a follow-up is counted before the turn that queued it settles.
const pendingTurns = new Map();

export function noteTurnQueued(teamId, projectId = '') {
  const key = scopeKey(teamId, projectId);
  pendingTurns.set(key, (pendingTurns.get(key) || 0) + 1);
}

export function noteTurnSettled(teamId, projectId = '') {
  const key = scopeKey(teamId, projectId);
  const n = (pendingTurns.get(key) || 0) - 1;
  if (n > 0) pendingTurns.set(key, n);
  else pendingTurns.delete(key);
  scheduleMissionCheck(teamId, projectId);
}

/** Idle: nothing queued, running or held for the team + project, and no open question. */
export function isTeamProjectIdle(teamId, projectId = '') {
  const team = String(teamId || '');
  const project = String(projectId || '');
  if ((pendingTurns.get(scopeKey(team, project)) || 0) > 0) return false;
  if (heldTurnCount(team) > 0) return false;
  const seatIds = new Set(getTeamSeats(team, project, { includeEphemeral: true }).map((s) => s.id));
  for (const t of activeTurns.values()) {
    if (String(t.projectId || '') === project && seatIds.has(t.seatId)) return false;
  }
  for (const key of activeProcesses.keys()) {
    const sep = key.indexOf('::');
    if (key.slice(0, sep) === project && seatIds.has(key.slice(sep + 2))) return false;
  }
  const openQuestion = db
    .prepare(
      `SELECT 1 FROM questions WHERE team_id = ? AND COALESCE(project_id, '') = ?
         AND COALESCE(status, '') NOT IN ${CLOSED_QUESTION_STATUSES_SQL} LIMIT 1`
    )
    .get(team, project);
  return !openQuestion;
}

function endMission(mission, status) {
  const now = nowIso();
  const result =
    db
      .prepare(
        `SELECT id FROM messages WHERE mission_id = ? AND sender_type = 'SEAT' AND recipient_type = 'USER' AND message_type = 'CHAT'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(mission.id)?.id || '';
  db.prepare(
    `UPDATE missions SET status = ?, ended_at = ?, result_message_id = ? WHERE id = ? AND status = 'ACTIVE'`
  ).run(status, now, result, mission.id);
  const ended = getMissionById(mission.id);
  broadcastMission(ended);
  return ended;
}

/** Ends the ACTIVE mission of a team + project when it is idle (DONE / INCOMPLETE). Returns it or null. */
export function endMissionIfIdle(teamId, projectId = '') {
  const id = activeMissionId(teamId, projectId);
  if (!id || !isTeamProjectIdle(teamId, projectId)) return null;
  const openTask = db
    .prepare(`SELECT 1 FROM tasks WHERE mission_id = ? AND status IN ${OPEN_TASK_STATUSES_SQL} LIMIT 1`)
    .get(id);
  return endMission(getMissionById(id), openTask ? 'INCOMPLETE' : 'DONE');
}

const scheduledChecks = new Set();

/**
 * Deferred idle check (setImmediate): runs after the current turn's post-turn work, re-reads the
 * state and ends the mission only if the team + project is still idle then.
 */
export function scheduleMissionCheck(teamId, projectId = '') {
  const key = scopeKey(teamId, projectId);
  if (!teamId || scheduledChecks.has(key)) return;
  scheduledChecks.add(key);
  setImmediate(() => {
    scheduledChecks.delete(key);
    try {
      endMissionIfIdle(teamId, projectId);
    } catch (err) {
      console.error(`[missions] idle check failed for ${key}: ${err?.message || err}`);
    }
  });
}

/** Stop path: the ACTIVE mission(s) become STOPPED ('' project = every project of the team, like the task sweep). */
export function stopActiveMissions(teamId, projectId = '') {
  const rows = projectId
    ? db.prepare(`SELECT * FROM missions WHERE team_id = ? AND project_id = ? AND status = 'ACTIVE'`).all(teamId, projectId)
    : db.prepare(`SELECT * FROM missions WHERE team_id = ? AND status = 'ACTIVE'`).all(teamId);
  return rows.map((m) => endMission(m, 'STOPPED'));
}

/** Server start (after seats were reset): every ACTIVE mission gets the idle rule once. */
export function reconcileMissionsAtStart() {
  const rows = db.prepare(`SELECT team_id, project_id FROM missions WHERE status = 'ACTIVE'`).all();
  const ended = [];
  for (const r of rows) {
    const m = endMissionIfIdle(r.team_id, r.project_id);
    if (m) ended.push(m);
  }
  return ended;
}
