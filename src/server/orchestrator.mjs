import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  db,
  uid,
  nowIso,
  defaultModelForCli,
  getAppConfig,
  getTeamById,
  getTeamSeats,
  getSeatById,
  setSeatPendingRosterNotice,
  consumeSeatPendingRosterNotice,
  closeEphemeralSeat,
  getTaskById,
  getQuestionById,
  insertMessage,
  updateSeatState,
  effectivePermissionMode,
} from './db.mjs';
import { issueSeatToken, revokeSeatToken } from './seat-tokens.mjs';
import { buildChildEnv } from './child-env.mjs';
import {
  killProcessTree,
  killProcessTreeSync,
} from './cli-runner.mjs';
import {
  assertInside,
  buildSeatConstitution,
  getGitStatusSummaryAsync,
  prepareTeamWorkspacesAsync,
  repoHasCommitsAsync,
  writeSeatMcpConfig,
  WORKTREE_UNAVAILABLE,
} from './workspace.mjs';
import {
  turnKey,
  activeProcesses,
  activeTurns,
  seatQueues,
  seatCancelGen,
  workspacePrepWaiter,
  broadcast,
  emitLog,
  setSeatStatus,
  getServerUrl,
  trackPendingKill,
  waitForPendingKill,
} from './runtime.mjs';
import {
  runSingleCliProcess,
  extractRigActions,
} from './cli-process.mjs';
import {
  processBusCommand,
} from './bus-commands.mjs';

export {
  broadcast,
  emitLog,
  setSeatStatus,
  setBroadcaster,
  setWorkspacePrepWaiter,
  setServerUrl,
  getServerUrl,
} from './runtime.mjs';
export { isValidRealModel, isCliErrorOutput, buildHttpMessages } from './cli-process.mjs';
export { processBusCommand } from './bus-commands.mjs';

/**
 * Starts killing a process tree without blocking the event loop. killProcessTree may return a
 * Promise<boolean>; its rejection is swallowed so callers can stay synchronous.
 */
// Upper bound for waiting on the previous attempt's tree kill before the next attempt starts.
const PENDING_KILL_WAIT_MS = 5000;

let killTree = killProcessTree;
/** Test seam: replaces the asynchronous tree kill used by startKill (null restores it). */
export function setKillProcessTreeForTest(fn) {
  killTree = typeof fn === 'function' ? fn : killProcessTree;
}

function startKill(proc) {
  try {
    const result = killTree(proc);
    if (result && typeof result.then === 'function') {
      return result.catch(() => false);
    }
    return Promise.resolve(result !== false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Kills a process tree before returning (exit handler only). Never throws. */
function killNowSync(proc) {
  try {
    return killProcessTreeSync(proc);
  } catch {
    return false;
  }
}

/** A stored worker path counts as its worktree only when it exists strictly inside <project>/.rig-worktrees. */
function isSeatWorktree(projectPath, worktreePath) {
  if (!projectPath || !worktreePath || !fs.existsSync(worktreePath)) return false;
  try {
    assertInside(path.join(path.resolve(projectPath), '.rig-worktrees'), worktreePath);
    return true;
  } catch {
    return false;
  }
}

// On-demand worktree preps run one at a time per repository (concurrent `git worktree add` calls
// in one repository can collide on git's lock files).
const onDemandPrepChains = new Map();

/**
 * Runs the workspace prep for one worker seat now (same prep the project-change route schedules),
 * stores the result on the seat and returns `{ worktree_path, error }`.
 */
async function prepareSeatWorktreeNow(team, seat, allSeats, projectId, permissionMode) {
  const chainKey = path.resolve(team.project_path).toLowerCase();
  const prev = onDemandPrepChains.get(chainKey) || Promise.resolve();
  const job = prev
    .catch(() => {})
    .then(async () => {
      const roster = allSeats.filter((s) => !s.is_ephemeral);
      // The prep writes mcp.json without a token; the turn writes its own seat token.
      const [result] = await prepareTeamWorkspacesAsync(team, roster.length ? roster : [seat], {
        projectId,
        permissionMode,
        onlySeatIds: [seat.id],
      });
      if (!result) return { worktree_path: '', error: '' };
      updateSeatState(
        seat.id,
        result.error
          ? { project_id: projectId, worktree_path: '', current_action: result.error }
          : { project_id: projectId, worktree_path: result.worktree_path }
      );
      return { worktree_path: result.worktree_path || '', error: result.error || '' };
    });
  onDemandPrepChains.set(chainKey, job);
  try {
    return await job;
  } catch (err) {
    return { worktree_path: '', error: `${WORKTREE_UNAVAILABLE}: ${err?.message || err}` };
  } finally {
    if (onDemandPrepChains.get(chainKey) === job) onDemandPrepChains.delete(chainKey);
  }
}

let processExecutor = runSingleCliProcess;
export function setProcessExecutorForTest(fn) {
  processExecutor = typeof fn === 'function' ? fn : runSingleCliProcess;
}

/**
 * Enqueues a prompt turn for a specific seat (agy, claude, codex, ollama, or nvidia)
 */
export function enqueueSeatTurn(seatId, promptText, contextMeta = {}) {
  const projectId = contextMeta.projectId || '';
  const key = turnKey(seatId, projectId);
  const enqueuedGen = seatCancelGen.get(key) || 0;
  const prev = seatQueues.get(key) || Promise.resolve();
  const next = prev
    .then(() => {
      if ((seatCancelGen.get(key) || 0) !== enqueuedGen) {
        return;
      }
      return runSeatTurn(seatId, promptText, { ...contextMeta, enqueuedGen });
    })
    .catch((err) => {
      if ((seatCancelGen.get(key) || 0) !== enqueuedGen) {
        return;
      }
      const seat = getSeatById(seatId, projectId);
      if (seat) {
        emitLog(
          seat.team_id,
          seatId,
          contextMeta.taskId,
          'STDERR',
          `Error: ${err.message}`,
          err.stack || '',
          projectId
        );
        const message = String(err?.message || err);
        // A missing worktree keeps its message as the action so the UI shows why the seat stopped.
        const action = message.startsWith(WORKTREE_UNAVAILABLE)
          ? message.slice(0, 200)
          : `Error: ${message.slice(0, 80)}`;
        setSeatStatus(seatId, 'ERROR', action, {
          projectId,
          phase: 'ERROR',
          force: true,
        });
      }
    });
  seatQueues.set(key, next);
  return next;
}

export const MAX_SUBAGENT_DEPTH = 3;
export const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 3;

export function buildFailoverHandoffPrompt(
  basePrompt,
  failedAttempts = [],
  nextCli = '',
  failedSeatLabel = ''
) {
  if (!Array.isArray(failedAttempts) || failedAttempts.length === 0) {
    return basePrompt;
  }
  const lines = failedAttempts.map(
    (a, idx) =>
      `${idx + 1}. **${String(a.cli || 'unknown').toUpperCase()}** (${a.reason || 'ATTEMPT'}): ${String(
        a.error || 'No response'
      ).slice(0, 500)}`
  );
  const handoffHeader = [
    '# ⚡ FAILOVER / FAILSAFE HANDOFF',
    failedSeatLabel
      ? `The previous agent (**${failedSeatLabel}**) failed to produce a valid response. You are taking over this task.`
      : `Previous provider attempt(s) failed; failover switched execution to **${String(
          nextCli || ''
        ).toUpperCase()}**.`,
    '',
    '### Previous Error(s) Encountered:',
    ...lines,
    '',
    '### Original Request That Triggered the Failure:',
  ].join('\n');
  return `${handoffHeader}\n${basePrompt}`;
}

function formatPersistentRosterMarkdown(seats = []) {
  return (seats || [])
    .filter((s) => !s.is_ephemeral)
    .map(
      (s) =>
        `- **${s.name}** (\`seat_id: "${s.id}"\`, CLI: \`${s.cli}\`, Model: \`${
          s.model || defaultModelForCli(s.cli)
        }\`, Role: ${s.role}${s.is_lead ? ' [TEAM MANAGER / LEAD]' : ''})`
    )
    .join('\n');
}

export function notifyTeamRosterChanged({
  teamId,
  addedSeats = [],
  removedSeats = [],
  projectIds = null,
}) {
  if ((!addedSeats || addedSeats.length === 0) && (!removedSeats || removedSeats.length === 0)) {
    return { notifiedSeats: [] };
  }
  const team = getTeamById(teamId);
  if (!team) return { notifiedSeats: [] };

  const persistentSeats = getTeamSeats(teamId, '', { includeEphemeral: false });
  const leadSeat = persistentSeats.find((s) => s.is_lead) || persistentSeats[0];

  let targetProjectIds = Array.isArray(projectIds) ? projectIds : null;
  if (!targetProjectIds) {
    const rows = db.prepare(`SELECT id FROM projects WHERE team_id = ?`).all(teamId);
    targetProjectIds = rows.length > 0 ? rows.map((r) => r.id) : [''];
  }

  const changeLines = [];
  if (addedSeats.length > 0) {
    changeLines.push(
      `### ➕ Added Member(s)\n${addedSeats
        .map((s) => `- **${s.name}** (\`${s.id}\`, CLI: \`${s.cli}\`, Model: \`${s.model}\`, Role: ${s.role})`)
        .join('\n')}`
    );
  }
  if (removedSeats.length > 0) {
    changeLines.push(
      `### ➖ Removed Member(s)\n${removedSeats
        .map((s) => `- **${s.name}** (\`${s.id}\`, CLI: \`${s.cli}\`, Role: ${s.role})`)
        .join('\n')}`
    );
  }

  const noticeText = `${changeLines.join('\n\n')}\n\n### 👥 Updated Team Roster (${team.name})\n${formatPersistentRosterMarkdown(persistentSeats)}`;
  const notifiedSeats = [];

  for (const projectId of targetProjectIds) {
    const sysMsg = insertMessage({
      team_id: teamId,
      project_id: projectId,
      sender_type: 'SYSTEM',
      recipient_type: 'TEAM',
      message_type: 'ROSTER_CHANGE',
      content: `👥 **Team Roster Updated**\n\n${noticeText}`,
      metadata: {
        added_ids: addedSeats.map((s) => s.id),
        removed_ids: removedSeats.map((s) => s.id),
      },
    });
    broadcast(teamId, 'NEW_MESSAGE', sysMsg, projectId);
    broadcast(
      teamId,
      'TEAM_ROSTER_UPDATED',
      {
        team_id: teamId,
        added: addedSeats,
        removed: removedSeats,
        seats: persistentSeats,
      },
      projectId
    );

    if (leadSeat) {
      emitLog(
        teamId,
        leadSeat.id,
        '',
        'BUS_ACTION',
        `👥 Team roster updated (+${addedSeats.length} / -${removedSeats.length})`,
        noticeText,
        projectId
      );
    }

    const scopedSeats = getTeamSeats(teamId, projectId, { includeEphemeral: false });
    for (const s of scopedSeats) {
      setSeatPendingRosterNotice(s.id, noticeText, projectId);
      if (s.has_session) {
        const immediatePrompt = `# 👥 IMMEDIATE TEAM ROSTER UPDATE NOTICE\n${noticeText}\n\nAcknowledge this roster change briefly in context so your team directory stays up to date.`;
        enqueueSeatTurn(s.id, immediatePrompt, {
          projectId,
          isRosterNotification: true,
          actionLabel: 'Syncing updated team roster',
        });
        notifiedSeats.push(s.id);
      }
    }
  }

  return { notifiedSeats: [...new Set(notifiedSeats)], notice: noticeText };
}

export function stopSeatProcess(
  seatId,
  projectId = '',
  { cancelTasks = true, stopChildren = true } = {}
) {
  let stopped = false;
  const matchingKeys = new Set();

  for (const key of activeTurns.keys()) {
    if (projectId ? key === turnKey(seatId, projectId) : key.endsWith(`::${seatId}`)) {
      matchingKeys.add(key);
    }
  }
  for (const key of activeProcesses.keys()) {
    if (projectId ? key === turnKey(seatId, projectId) : key.endsWith(`::${seatId}`)) {
      matchingKeys.add(key);
    }
  }
  if (projectId) {
    const exactKey = turnKey(seatId, projectId);
    seatCancelGen.set(exactKey, (seatCancelGen.get(exactKey) || 0) + 1);
  } else {
    for (const key of seatQueues.keys()) {
      if (key.endsWith(`::${seatId}`)) {
        matchingKeys.add(key);
      }
    }
    const bareKey = turnKey(seatId, '');
    seatCancelGen.set(bareKey, (seatCancelGen.get(bareKey) || 0) + 1);
  }

  for (const key of matchingKeys) {
    seatCancelGen.set(key, (seatCancelGen.get(key) || 0) + 1);
    const turn = activeTurns.get(key);
    if (turn) {
      turn.cancelled = true;
      if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle);
      try {
        turn.abortController?.abort(new Error('Stopped by user'));
      } catch {}
      stopped = true;
    }
    const proc = activeProcesses.get(key);
    if (proc) {
      startKill(proc);
      activeProcesses.delete(key);
      stopped = true;
    }
    const pId = key.split('::')[0] || '';
    const seatObj = getSeatById(seatId, pId);
    if (seatObj?.is_ephemeral) {
      const closedSub = closeEphemeralSeat(seatId, pId, 'Stopped by user');
      if (closedSub) {
        broadcast(closedSub.team_id, 'SEAT_UPDATED', { ...closedSub, project_id: pId }, pId);
      }
    } else {
      setSeatStatus(seatId, 'IDLE', 'Stopped by user', {
        projectId: pId,
        phase: 'IDLE',
        force: true,
      });
    }
  }

  if (stopChildren) {
    const childRows = projectId
      ? db
          .prepare(
            `SELECT id, ephemeral_project_id FROM seats WHERE parent_seat_id = ? AND COALESCE(is_ephemeral, 0) = 1 AND ephemeral_project_id = ?`
          )
          .all(seatId, projectId)
      : db
          .prepare(
            `SELECT id, ephemeral_project_id FROM seats WHERE parent_seat_id = ? AND COALESCE(is_ephemeral, 0) = 1`
          )
          .all(seatId);
    for (const ch of childRows) {
      if (stopSeatProcess(ch.id, projectId || ch.ephemeral_project_id || '', { cancelTasks, stopChildren: true })) {
        stopped = true;
      }
    }
  }

  if (cancelTasks) {
    const now = nowIso();
    const activeTaskRows = projectId
      ? db
          .prepare(
            `SELECT id, team_id, project_id FROM tasks WHERE assigned_seat_id = ? AND project_id = ? AND status IN ('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`
          )
          .all(seatId, projectId)
      : db
          .prepare(
            `SELECT id, team_id, project_id FROM tasks WHERE assigned_seat_id = ? AND status IN ('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`
          )
          .all(seatId);
    for (const tk of activeTaskRows) {
      db.prepare(`UPDATE tasks SET status = 'CANCELLED', updated_at = ? WHERE id = ?`).run(
        now,
        tk.id
      );
      broadcast(tk.team_id, 'TASK_UPDATED', getTaskById(tk.id), tk.project_id || '');
      stopped = true;
    }
  }

  // Ensure DB state transitions to IDLE / CLOSED even if no active in-memory process was attached
  const dbSeat = getSeatById(seatId, projectId);
  if (
    dbSeat &&
    (['RUNNING', 'WAITING_MANAGER', 'WAITING_USER'].includes(dbSeat.status) ||
      (dbSeat.is_ephemeral && !dbSeat.closed_at && dbSeat.status !== 'CLOSED'))
  ) {
    if (dbSeat.is_ephemeral) {
      const closedSub = closeEphemeralSeat(seatId, projectId, 'Stopped by user');
      if (closedSub) {
        broadcast(closedSub.team_id, 'SEAT_UPDATED', { ...closedSub, project_id: projectId }, projectId);
      }
    } else {
      setSeatStatus(seatId, 'IDLE', 'Stopped by user', {
        projectId,
        phase: 'IDLE',
        force: true,
      });
    }
    stopped = true;
  }

  return stopped;
}

export function stopTeamProcesses(teamId, projectId = '') {
  const seats = getTeamSeats(teamId, projectId, { includeEphemeral: true });
  let stoppedSeats = 0;
  for (const s of seats) {
    if (stopSeatProcess(s.id, projectId, { cancelTasks: true, stopChildren: true })) {
      stoppedSeats += 1;
    }
  }

  const now = nowIso();
  const remainingTasks = projectId
    ? db
        .prepare(
          `SELECT id, team_id, project_id FROM tasks WHERE team_id = ? AND project_id = ? AND status IN ('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`
        )
        .all(teamId, projectId)
    : db
        .prepare(
          `SELECT id, team_id, project_id FROM tasks WHERE team_id = ? AND status IN ('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`
        )
        .all(teamId);
  for (const tk of remainingTasks) {
    db.prepare(`UPDATE tasks SET status = 'CANCELLED', updated_at = ? WHERE id = ?`).run(
      now,
      tk.id
    );
    broadcast(tk.team_id, 'TASK_UPDATED', getTaskById(tk.id), tk.project_id || '');
  }

  const openQuestions = projectId
    ? db
        .prepare(
          `SELECT id, team_id, project_id FROM questions WHERE team_id = ? AND project_id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER')`
        )
        .all(teamId, projectId)
    : db
        .prepare(
          `SELECT id, team_id, project_id FROM questions WHERE team_id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER')`
        )
        .all(teamId);
  for (const q of openQuestions) {
    db.prepare(`UPDATE questions SET status = 'CANCELLED', answered_at = ? WHERE id = ?`).run(
      now,
      q.id
    );
    broadcast(q.team_id, 'QUESTION_UPDATED', getQuestionById(q.id), q.project_id || '');
  }

  return {
    stopped_seats: stoppedSeats,
    cancelled_tasks: remainingTasks.length,
    cancelled_questions: openQuestions.length,
  };
}

export function stopAllProcesses() {
  const teamRows = db.prepare(`SELECT id FROM teams`).all();
  let stoppedSeats = 0;
  let cancelledTasks = 0;
  let cancelledQuestions = 0;

  for (const t of teamRows) {
    const r = stopTeamProcesses(t.id, '');
    stoppedSeats += r.stopped_seats;
    cancelledTasks += r.cancelled_tasks;
    cancelledQuestions += r.cancelled_questions;
    const projRows = db.prepare(`SELECT id FROM projects WHERE team_id = ?`).all(t.id);
    for (const p of projRows) {
      const rp = stopTeamProcesses(t.id, p.id);
      stoppedSeats += rp.stopped_seats;
      cancelledTasks += rp.cancelled_tasks;
      cancelledQuestions += rp.cancelled_questions;
    }
  }

  // Also sweep any orphaned/reassigned project_seat_states left active
  try {
    db.prepare(
      `UPDATE project_seat_states
       SET status = 'IDLE', phase = 'IDLE', current_action = 'Stopped (Shutdown)', updated_at = ?
       WHERE status IN ('RUNNING', 'WAITING_MANAGER', 'WAITING_USER')`
    ).run(nowIso());
  } catch {}

  for (const [key, turn] of activeTurns.entries()) {
    seatCancelGen.set(key, (seatCancelGen.get(key) || 0) + 1);
    turn.cancelled = true;
    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle);
    try {
      turn.abortController?.abort(new Error('Stopped all processes'));
    } catch {}
  }
  for (const [key, proc] of activeProcesses.entries()) {
    startKill(proc);
    activeProcesses.delete(key);
  }

  return {
    stopped_seats: stoppedSeats,
    cancelled_tasks: cancelledTasks,
    cancelled_questions: cancelledQuestions,
  };
}

// SQL predicate: the column is RUNNING or any WAITING_* state
const busyStatusSql = (col) => `(${col} = 'RUNNING' OR ${col} LIKE 'WAITING\\_%' ESCAPE '\\')`;

/**
 * Server/app shutdown (not an emergency stop): aborts every turn, starts killing every child
 * process tree at once, sets non-ephemeral seats and project seat states that are RUNNING or
 * WAITING_* to IDLE and closes open ephemeral sub-agent seats. Tasks and questions are NOT
 * touched, so the work resumes after a restart. Synchronous; the returned object carries a
 * non-enumerable `kills` promise that settles when every kill attempt has finished.
 * With `sync: true` (the process 'exit' handler, where no further event-loop turn runs) every
 * tree is killed before this returns.
 */
export function shutdownAllProcesses({ reason = '', sync = false } = {}) {
  const why = String(reason || 'shutdown');
  const abortError = new Error(`Server shutting down (${why})`);
  const action = 'Stopped (Shutdown)';

  const keys = new Set([...activeTurns.keys(), ...activeProcesses.keys(), ...seatQueues.keys()]);
  for (const key of keys) {
    seatCancelGen.set(key, (seatCancelGen.get(key) || 0) + 1);
  }

  // Kill before aborting: an aborted executor removes its child from activeProcesses at once and
  // only starts an asynchronous kill, which `kills` (and the sync mode) would then miss.
  const kills = [];
  for (const [key, proc] of activeProcesses.entries()) {
    kills.push(sync ? Promise.resolve(killNowSync(proc)) : startKill(proc));
    activeProcesses.delete(key);
  }

  let abortedTurns = 0;
  for (const turn of activeTurns.values()) {
    turn.cancelled = true;
    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle);
    try {
      turn.abortController?.abort(abortError);
    } catch {}
    abortedTurns += 1;
  }

  let idledSeats = 0;
  let closedEphemeralSeats = 0;
  let dbError = '';
  try {
    const baseRows = db
      .prepare(
        `SELECT id FROM seats WHERE COALESCE(is_ephemeral, 0) = 0 AND ${busyStatusSql('status')}`
      )
      .all();
    for (const row of baseRows) {
      setSeatStatus(row.id, 'IDLE', action, { phase: 'IDLE', force: true });
      idledSeats += 1;
    }

    const pssRows = db
      .prepare(
        `SELECT pss.project_id, pss.seat_id FROM project_seat_states pss
         JOIN seats s ON s.id = pss.seat_id
         WHERE COALESCE(s.is_ephemeral, 0) = 0 AND ${busyStatusSql('pss.status')}`
      )
      .all();
    for (const row of pssRows) {
      setSeatStatus(row.seat_id, 'IDLE', action, {
        projectId: row.project_id,
        phase: 'IDLE',
        force: true,
      });
      idledSeats += 1;
    }

    const ephemeralRows = db
      .prepare(
        `SELECT id, ephemeral_project_id FROM seats
         WHERE COALESCE(is_ephemeral, 0) = 1 AND COALESCE(closed_at, '') = '' AND status != 'CLOSED'`
      )
      .all();
    for (const row of ephemeralRows) {
      const pId = row.ephemeral_project_id || '';
      const closed = closeEphemeralSeat(row.id, pId, action);
      if (closed) {
        broadcast(closed.team_id, 'SEAT_UPDATED', { ...closed, project_id: pId }, pId);
      }
      closedEphemeralSeats += 1;
    }
  } catch (err) {
    dbError = String(err?.message || err);
  }

  const result = {
    reason: why,
    aborted_turns: abortedTurns,
    killed_processes: kills.length,
    idled_seats: idledSeats,
    closed_ephemeral_seats: closedEphemeralSeats,
  };
  if (dbError) result.db_error = dbError;
  Object.defineProperty(result, 'kills', {
    value: Promise.allSettled(kills),
    enumerable: false,
  });
  return result;
}


/**
 * Executes a single turn on the target CLI/provider (`agy`, `claude`, `codex`, `ollama`, or `nvidia`)
 */
async function runSeatTurn(seatId, promptText, contextMeta = {}) {
  const projectId = contextMeta.projectId || '';
  if (projectId) {
    const prep = workspacePrepWaiter(projectId);
    if (prep) await prep;
  }
  const seat = getSeatById(seatId, projectId);
  if (!seat) throw new Error(`Seat not found: ${seatId}`);
  if (seat.status === 'CLOSED' || seat.closed_at) return;
  const team = getTeamById(seat.team_id, projectId);
  if (!team) throw new Error(`Team not found: ${seat.team_id}`);
  const allSeats = getTeamSeats(team.id, projectId);
  const appConfig = getAppConfig({ includeSecrets: true });
  // One mode for the whole turn: every failover attempt and the constitution use the team's mode.
  const permissionMode = effectivePermissionMode(team, appConfig);

  const fallbackWorkspaceDir = path.join(os.tmpdir(), 'win-agent-rig-workspaces', team.id);
  let seatWorktreePath = seat.worktree_path;
  let hasWorktree;
  if (!seat.is_lead && !seat.is_ephemeral && team.use_worktrees && team.project_path) {
    // A worker of a worktree team must never run in the owner's real tree (S6): its stored path
    // counts only when it is inside <project>/.rig-worktrees. A row that holds the project path
    // or nothing is healed by one on-demand prep. Only a project without commits (where no
    // worktree can exist) keeps using the project path.
    hasWorktree = isSeatWorktree(team.project_path, seatWorktreePath);
    if (!hasWorktree && (await repoHasCommitsAsync(team.project_path))) {
      const prep = await prepareSeatWorktreeNow(team, seat, allSeats, projectId, permissionMode);
      seatWorktreePath = prep.worktree_path;
      hasWorktree = isSeatWorktree(team.project_path, seatWorktreePath);
      if (!hasWorktree) {
        const err = new Error(
          prep.error && prep.error.startsWith(WORKTREE_UNAVAILABLE)
            ? prep.error
            : `${WORKTREE_UNAVAILABLE}: no worktree for seat ${seat.name || seat.id}; refusing to run in the project directory`
        );
        err.code = 'WORKTREE_UNAVAILABLE';
        throw err;
      }
    }
  } else {
    hasWorktree = Boolean(seatWorktreePath) && fs.existsSync(seatWorktreePath);
  }
  const workDir = hasWorktree ? seatWorktreePath : team.project_path || fallbackWorkspaceDir;
  if (!fs.existsSync(workDir)) {
    fs.mkdirSync(workDir, { recursive: true });
  }

  const constitution = buildSeatConstitution(team, seat, allSeats, { permissionMode });
  const rigSeatsRoot = path.join(workDir, '.rig-seats');
  const seatMetaDir = assertInside(rigSeatsRoot, path.join(rigSeatsRoot, team.id, seat.id));
  fs.mkdirSync(seatMetaDir, { recursive: true });

  // Consume any queued roster-change notice so an idle/queued agent gets updated team context cleanly
  const pendingRosterNotice = contextMeta.isRosterNotification
    ? ''
    : consumeSeatPendingRosterNotice(seatId, projectId);
  const effectivePromptText = pendingRosterNotice
    ? `# 👥 TEAM ROSTER UPDATE\n${pendingRosterNotice}\n\n---\n\n${promptText}`
    : promptText;

  // If this is the first turn in this seat's session, prepend the full role & team constitution
  const isFirstTurn = !seat.has_session;
  const fullPrompt = isFirstTurn
    ? `${constitution}\n\n---\n\n# 📥 NEW MESSAGE / TASK\n${effectivePromptText}`
    : `${effectivePromptText}\n\n(Reminder: Emit your orchestration actions using a <rig-action>{...}</rig-action> JSON block or MCP tool.)`;

  setSeatStatus(
    seatId,
    'RUNNING',
    contextMeta.actionLabel || `${seat.cli.toUpperCase()} working...`,
    { projectId, phase: 'TASK' }
  );
  emitLog(
    team.id,
    seatId,
    contextMeta.taskId,
    'STATUS',
    `🚀 ${seat.name} (${seat.cli}) triggered: ${contextMeta.actionLabel || 'Processing new message'}`,
    promptText,
    projectId
  );

  const tKey = turnKey(seatId, projectId);
  const myGen = contextMeta.enqueuedGen ?? (seatCancelGen.get(tKey) || 0);
  const turnAbortController = new AbortController();
  const turnCtx = {
    turnId: uid('turn'),
    seatId,
    projectId,
    busActionsExecuted: 0,
    lastBusCommand: '',
    cancelled: false,
    abortController: turnAbortController,
    timeoutHandle: null,
  };
  const isTurnCancelled = () =>
    turnCtx.cancelled ||
    turnAbortController.signal.aborted ||
    (seatCancelGen.get(tKey) || 0) !== myGen;

  activeTurns.set(tKey, turnCtx);

  // Per-turn seat token: the bus identity of this seat for this turn only, revoked in `finally`.
  // The server's own (UI) token is never handed to an agent.
  let seatToken = '';
  try {
    if (isTurnCancelled()) return;

    seatToken = issueSeatToken({ teamId: team.id, seatId: seat.id, projectId });
    const { mcpConfigPath } = writeSeatMcpConfig(seatMetaDir, {
      teamId: team.id,
      seatId: seat.id,
      projectId,
      token: seatToken,
    });
    const env = buildChildEnv(
      process.env,
      {
        // Published by createAppServer.start() after listening; never read from process.env
        RIG_SERVER_URL: getServerUrl(),
        RIG_TEAM_ID: team.id,
        RIG_PROJECT_ID: projectId,
        RIG_SEAT_ID: seat.id,
        RIG_TASK_ID: contextMeta.taskId || '',
        RIG_BUS_TOKEN: seatToken,
        FORCE_COLOR: '0',
      },
      Array.isArray(appConfig.security?.extra_env_passthrough)
        ? appConfig.security.extra_env_passthrough
        : [],
      { policy: appConfig.security?.child_env === 'minimal' ? 'minimal' : 'inherit' }
    );
    const seatPrincipal = { kind: 'seat', teamId: team.id, seatId: seat.id, projectId };

    const turnTimeoutMs = Number(appConfig.failover?.turn_timeout_ms) || 600000;
    const isHttpSeat = ['ollama', 'nvidia'].includes(seat.cli);
    const allowHttpFailover = Boolean(appConfig.failover?.allow_http_failover);

    const isProviderRunnable = (provId) => {
      const p = appConfig.providers?.[provId];
      if (!p || !p.enabled) return false;
      if (provId === 'nvidia' && !String(p.api_key || '').trim()) return false;
      return true;
    };

    // Build smart execution plan:
    // 1) Primary provider (only if enabled/runnable; HTTP seats always start stateless with system + history)
    // 2) If primary CLI had an existing session that may have expired, retry primary with a fresh session
    // 3) If failover is enabled, try remaining active providers in configured priority order
    //    (HTTP providers are skipped for CLI coding seats unless allow_http_failover is enabled)
    const executionPlan = [];
    if (isProviderRunnable(seat.cli)) {
      executionPlan.push({
        cliToRun: seat.cli,
        useExistingSession: !isHttpSeat && Boolean(seat.has_session),
        reason: 'PRIMARY',
      });
    }
    if (
      !isHttpSeat &&
      isProviderRunnable(seat.cli) &&
      seat.has_session &&
      ['agy', 'claude', 'codex'].includes(seat.cli)
    ) {
      executionPlan.push({
        cliToRun: seat.cli,
        useExistingSession: false,
        reason: 'SESSION_RECOVERY',
      });
    }
    if (appConfig.failover?.enabled !== false) {
      const priorityList = Array.isArray(appConfig.failover?.priority)
        ? appConfig.failover.priority
        : ['agy', 'claude', 'codex', 'nvidia', 'ollama'];
      for (const candidate of priorityList) {
        if (candidate === seat.cli || !isProviderRunnable(candidate)) continue;
        if (!isHttpSeat && !allowHttpFailover && ['ollama', 'nvidia'].includes(candidate)) {
          continue;
        }
        executionPlan.push({
          cliToRun: candidate,
          useExistingSession: false,
          reason: 'FAILOVER',
        });
      }
    }

    let collectedText = '';
    let turnSucceeded = false;
    let succeededCli = '';
    const failedAttempts = [];

    for (let attemptIdx = 0; attemptIdx < executionPlan.length; attemptIdx++) {
      if (isTurnCancelled()) return;
      // The previous attempt's executor rejected at once on abort/timeout; its tree kill may still
      // be running. The next attempt uses the same directory, so wait for it (capped).
      const pendingKill = attemptIdx > 0 ? waitForPendingKill(tKey, PENDING_KILL_WAIT_MS) : null;
      if (pendingKill) {
        await pendingKill;
        if (isTurnCancelled()) return;
      }

      const step = executionPlan[attemptIdx];
      const cliToRun = step.cliToRun;
      const isFailover = step.reason === 'FAILOVER';

      if (step.reason === 'SESSION_RECOVERY') {
        emitLog(
          team.id,
          seatId,
          contextMeta.taskId,
          'STATUS',
          `🔄 Session Recovery: ${seat.cli.toUpperCase()} previous session did not respond; retrying with a fresh session...`,
          '',
          projectId
        );
        setSeatStatus(seatId, 'RUNNING', `🔄 ${cliToRun.toUpperCase()} (Fresh Session) working...`, {
          projectId,
          phase: 'TASK',
          has_session: false,
          session_id: '',
        });
      } else if (isFailover) {
        emitLog(
          team.id,
          seatId,
          contextMeta.taskId,
          'STATUS',
          `⚡ Automatic Failover: ${seat.cli.toUpperCase()} did not respond; switching to active ${cliToRun.toUpperCase()} provider (forwarding error context).`,
          failedAttempts.map((a) => `${a.cli}: ${a.error}`).join('\n'),
          projectId
        );
        setSeatStatus(seatId, 'RUNNING', `⚡ ${cliToRun.toUpperCase()} (Failover) working...`, {
          projectId,
          phase: 'TASK',
        });
      }

      const attemptController = new AbortController();
      const onParentAbort = () => {
        try {
          attemptController.abort(turnAbortController.signal.reason || new Error('Cancelled'));
        } catch {}
      };
      turnAbortController.signal.addEventListener('abort', onParentAbort, { once: true });

      let timedOut = false;
      turnCtx.timeoutHandle = setTimeout(() => {
        timedOut = true;
        try {
          attemptController.abort(new Error(`Turn timed out after ${turnTimeoutMs}ms`));
        } catch {}
        const proc = activeProcesses.get(tKey);
        if (proc) {
          trackPendingKill(tKey, startKill(proc));
        }
      }, turnTimeoutMs);

      try {
        const attemptBasePrompt =
          failedAttempts.length > 0
            ? buildFailoverHandoffPrompt(effectivePromptText, failedAttempts, cliToRun)
            : effectivePromptText;
        const attemptPrompt =
          !isHttpSeat && step.useExistingSession && failedAttempts.length === 0
            ? fullPrompt
            : `${constitution}\n\n---\n\n# 📥 NEW MESSAGE / TASK\n${attemptBasePrompt}`;

        collectedText = await processExecutor({
          team,
          seat,
          projectId,
          cliToRun,
          useExistingSession: step.useExistingSession,
          isFailover,
          constitution,
          rawPromptText: attemptBasePrompt,
          promptToSend: attemptPrompt,
          workDir,
          seatMetaDir,
          mcpConfigPath,
          env,
          taskId: contextMeta.taskId,
          turnId: turnCtx.turnId,
          appConfig,
          permissionMode,
          signal: attemptController.signal,
        });

        if (isTurnCancelled()) return;

        // A resolved executor result is the agent's answer. Runtime/auth errors are detected by the
        // executor (stderr, structured error events, non-zero exit) and surface as a rejection.
        const trimmedOut = (collectedText || '').trim();

        if (trimmedOut && !timedOut) {
          turnSucceeded = true;
          succeededCli = cliToRun;
          break; // Success!
        }
        if (timedOut) {
          failedAttempts.push({
            cli: cliToRun,
            reason: step.reason,
            error: `Turn timed out after ${turnTimeoutMs}ms`,
          });
        } else {
          failedAttempts.push({
            cli: cliToRun,
            reason: step.reason,
            error: `${cliToRun.toUpperCase()} returned an empty response`,
          });
        }
      } catch (err) {
        if (isTurnCancelled()) return;
        const msg = timedOut ? `Turn timed out after ${turnTimeoutMs}ms` : err.message;
        failedAttempts.push({
          cli: cliToRun,
          reason: step.reason,
          error: String(msg || 'Unknown CLI execution error').slice(0, 400),
        });
        emitLog(
          team.id,
          seatId,
          contextMeta.taskId,
          'STDERR',
          `⚠️ ${cliToRun.toUpperCase()} execution error: ${msg}`,
          '',
          projectId
        );
      } finally {
        clearTimeout(turnCtx.timeoutHandle);
        turnCtx.timeoutHandle = null;
        turnAbortController.signal.removeEventListener('abort', onParentAbort);
      }
    }

    if (isTurnCancelled()) return;

    // If all attempts failed on a persistent worker seat and auto_reroute is enabled, re-route the task to another active worker seat WITH error context
    if (
      !turnSucceeded &&
      !seat.is_lead &&
      !seat.is_ephemeral &&
      !contextMeta.isRosterNotification &&
      appConfig.failover?.auto_reroute !== false &&
      !contextMeta.reroutedFromSeatId
    ) {
      const candidateSeat = allSeats.find(
        (s) =>
          !s.is_lead &&
          !s.is_ephemeral &&
          s.id !== seat.id &&
          s.status === 'IDLE' &&
          (isProviderRunnable(s.cli) || appConfig.failover?.enabled !== false)
      );
      if (candidateSeat) {
        // The re-routed turn must not overlap with this seat's dying CLI either.
        const pendingKill = waitForPendingKill(tKey, PENDING_KILL_WAIT_MS);
        if (pendingKill) {
          await pendingKill;
          if (isTurnCancelled()) return;
        }
        const activeTask = contextMeta.taskId ? getTaskById(contextMeta.taskId) : null;
        if (activeTask) {
          const now = nowIso();
          db.prepare(`UPDATE tasks SET assigned_seat_id = ?, updated_at = ? WHERE id = ?`).run(
            candidateSeat.id,
            now,
            activeTask.id
          );
          broadcast(team.id, 'TASK_UPDATED', getTaskById(activeTask.id), projectId);
        }

        setSeatStatus(seatId, 'ERROR', `⛔ Unresponsive -> Task re-routed to ${candidateSeat.name}`, {
          projectId,
          phase: 'ERROR',
          has_session: false,
          session_id: '',
          force: true,
        });

        const errPreview = failedAttempts[failedAttempts.length - 1]?.error || 'No valid response';
        const rerouteSummary = `🔄 Auto Re-route: **${seat.name}** (${seat.cli.toUpperCase()}) failed (\`${errPreview.slice(
          0,
          140
        )}\`). Re-routed task with error context to **${candidateSeat.name}** (${candidateSeat.cli.toUpperCase()}).`;
        emitLog(team.id, seatId, contextMeta.taskId, 'BUS_ACTION', rerouteSummary, errPreview, projectId);

        const rerouteMsg = insertMessage({
          team_id: team.id,
          project_id: projectId,
          sender_type: 'SEAT',
          sender_seat_id: seat.id,
          recipient_type: 'SEAT',
          recipient_seat_id: candidateSeat.id,
          message_type: 'TASK_ASSIGN',
          content: rerouteSummary,
          metadata: {
            task_id: contextMeta.taskId || '',
            from_seat_id: seat.id,
            to_seat_id: candidateSeat.id,
            failure_errors: failedAttempts,
          },
        });
        broadcast(team.id, 'NEW_MESSAGE', rerouteMsg, projectId);

        const reroutePrompt = buildFailoverHandoffPrompt(
          effectivePromptText,
          failedAttempts,
          candidateSeat.cli,
          `${seat.name} (${seat.cli.toUpperCase()})`
        );

        enqueueSeatTurn(candidateSeat.id, reroutePrompt, {
          ...contextMeta,
          projectId,
          reroutedFromSeatId: seat.id,
          actionLabel: `Re-routed from ${seat.name}: ${(contextMeta.actionLabel || 'Task').slice(0, 35)}`,
        });
        return;
      }
    }

    if (!turnSucceeded) {
      if (seat.is_ephemeral) {
        const closedSub = closeEphemeralSeat(seat.id, projectId, '⛔ Failed (closed)');
        if (closedSub) {
          broadcast(team.id, 'SEAT_UPDATED', { ...closedSub, project_id: projectId }, projectId);
        }
        const failErr = failedAttempts[failedAttempts.length - 1]?.error || 'Sub-agent failed';
        const parentSeat = seat.parent_seat_id ? getSeatById(seat.parent_seat_id, projectId) : null;
        if (contextMeta.taskId) {
          db.prepare(
            `UPDATE tasks SET status = 'FAILED', report_summary = ?, updated_at = ? WHERE id = ?`
          ).run(failErr, nowIso(), contextMeta.taskId);
          broadcast(team.id, 'TASK_UPDATED', getTaskById(contextMeta.taskId), projectId);
        }
        if (parentSeat) {
          const failReport = insertMessage({
            team_id: team.id,
            project_id: projectId,
            sender_type: 'SEAT',
            sender_seat_id: seat.id,
            recipient_type: 'SEAT',
            recipient_seat_id: parentSeat.id,
            message_type: 'REPORT',
            content: `⛔ Sub-agent **${seat.name}** failed: ${failErr}`,
            metadata: { task_id: contextMeta.taskId || '', failed: true },
          });
          broadcast(team.id, 'NEW_MESSAGE', failReport, projectId);
          if (!parentSeat.is_ephemeral || !parentSeat.closed_at) {
            enqueueSeatTurn(
              parentSeat.id,
              `# ⛔ SUB-AGENT FAILED (${seat.name})\nTask \`${contextMeta.taskId || ''}\` failed with error:\n${failErr}`,
              { projectId, actionLabel: `Sub-agent failed: ${seat.name}` }
            );
          }
        }
        return;
      }

      setSeatStatus(seatId, 'ERROR', '⛔ All provider attempts failed', {
        projectId,
        phase: 'ERROR',
        has_session: false,
        force: true,
      });
      if (seat.is_lead || contextMeta.directUserChat) {
        const summaryErr = failedAttempts
          .map((a) => `- **${a.cli.toUpperCase()}**: ${a.error}`)
          .join('\n') || 'All provider attempts failed.';
        const errChatMsg = insertMessage({
          team_id: team.id,
          project_id: projectId,
          sender_type: 'SEAT',
          sender_seat_id: seat.id,
          recipient_type: 'USER',
          message_type: 'ERROR',
          content: `⛔ **Execution Failed (${seat.name})**\n${summaryErr}`,
          metadata: { task_id: contextMeta.taskId || '', failure_errors: failedAttempts },
        });
        broadcast(team.id, 'NEW_MESSAGE', errChatMsg, projectId);
      }
      return;
    }

    const executedActionHashes = new Set();
    const finalResponse = (collectedText || '').trim();

    // One rejected bus action (e.g. 403 seat_identity_mismatch for another team's task) is logged
    // and skipped; it never fails the turn or the actions after it.
    const runBusAction = async (payload) => {
      try {
        await processBusCommand(payload, { principal: seatPrincipal });
      } catch (err) {
        const code = err?.code ? ` [${err.code}]` : '';
        const summary = `⚠️ Bus action "${payload.command || '?'}" failed${code}: ${err?.message || err}`;
        emitLog(team.id, seat.id, contextMeta.taskId, 'STDERR', summary.slice(0, 300), summary, projectId);
      }
    };

    // Extract any <rig-action>{...}</rig-action> JSON blocks from collectedText
    const actionBlocks = extractRigActions(finalResponse);
    for (const act of actionBlocks) {
      const hash = JSON.stringify(act);
      if (!executedActionHashes.has(hash)) {
        executedActionHashes.add(hash);
        await runBusAction({
          ...act,
          team_id: team.id,
          project_id: projectId,
          from_seat_id: seat.id,
          task_id: act.task_id || contextMeta.taskId || '',
        });
      }
    }

    // Preserve WAITING_MANAGER / WAITING_USER / CLOSED if MCP, rig-bus, or <rig-action> transitioned the seat during this turn.
    // Never mark HTTP seats or failover turns as holding an active native CLI session.
    const latestSeat = getSeatById(seatId, projectId);
    const canKeepSession =
      !isHttpSeat &&
      succeededCli === seat.cli &&
      ['agy', 'claude', 'codex'].includes(seat.cli);
    if (
      latestSeat &&
      latestSeat.status !== 'WAITING_MANAGER' &&
      latestSeat.status !== 'WAITING_USER' &&
      latestSeat.status !== 'CLOSED'
    ) {
      setSeatStatus(seatId, 'IDLE', 'Ready (Idle)', {
        projectId,
        phase: 'IDLE',
        has_session: canKeepSession ? true : latestSeat.has_session,
        force: true,
      });
    }

    // Clean display text (without raw <rig-action> XML tags for cleaner chat bubble)
    const cleanDisplay = finalResponse
      .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
      .trim();

    if ((seat.is_lead || contextMeta.directUserChat) && cleanDisplay && !contextMeta.isRosterNotification) {
      const msg = insertMessage({
        team_id: team.id,
        project_id: projectId,
        sender_type: 'SEAT',
        sender_seat_id: seat.id,
        recipient_type: 'USER',
        message_type: 'CHAT',
        content: cleanDisplay,
        metadata: { cli: seat.cli, task_id: contextMeta.taskId || '' },
      });
      broadcast(team.id, 'NEW_MESSAGE', msg, projectId);
    } else if (
      !seat.is_lead &&
      !contextMeta.isRosterNotification &&
      cleanDisplay &&
      actionBlocks.length === 0 &&
      turnCtx.busActionsExecuted === 0
    ) {
      // If a worker seat finished without emitting an explicit <rig-action> or MCP/rig-bus call,
      // automatically decide whether it asked a question or finished its task so the Lead Manager is always notified
      const activeTask = contextMeta.taskId ? getTaskById(contextMeta.taskId) : null;
      if (activeTask && activeTask.status === 'IN_PROGRESS') {
        const looksLikeQuestion =
          cleanDisplay.includes('?') &&
          (cleanDisplay.toLowerCase().includes('question') ||
            cleanDisplay.toLowerCase().includes('confirm') ||
            cleanDisplay.toLowerCase().includes('unclear') ||
            cleanDisplay.toLowerCase().includes('which') ||
            cleanDisplay.split('\n').slice(-3).join(' ').includes('?'));

        if (looksLikeQuestion) {
          await runBusAction({
            command: 'ask-manager',
            team_id: team.id,
            project_id: projectId,
            from_seat_id: seat.id,
            task_id: activeTask.id,
            question: cleanDisplay.slice(-600),
            context: 'Question detected in worker agent output.',
          });
        } else {
          await runBusAction({
            command: 'submit-report',
            team_id: team.id,
            project_id: projectId,
            from_seat_id: seat.id,
            task_id: activeTask.id,
            summary: cleanDisplay,
            changed_files: await getGitStatusSummaryAsync(workDir),
          });
        }
      }
    }
  } finally {
    if (turnCtx.timeoutHandle) clearTimeout(turnCtx.timeoutHandle);
    activeTurns.delete(tKey);
    if (seatToken) revokeSeatToken(seatToken);
  }
}


/**
 * Handles when the User answers an escalated question in the Web Dashboard
 */
export async function handleUserQuestionAnswer(questionId, userAnswer) {
  const q = getQuestionById(questionId);
  if (!q) throw new Error(`Question not found: ${questionId}`);
  const projectId = q.project_id || '';
  const team = getTeamById(q.team_id, projectId);
  const seats = getTeamSeats(team.id, projectId);
  const leadSeat = seats.find((s) => s.is_lead) || seats[0];

  const now = nowIso();
  db.prepare(
    `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ?`
  ).run(userAnswer, now, q.id);

  const updatedQ = getQuestionById(q.id);
  broadcast(team.id, 'QUESTION_UPDATED', updatedQ, projectId);

  const msg = insertMessage({
    team_id: team.id,
    project_id: projectId,
    sender_type: 'USER',
    recipient_type: 'SEAT',
    recipient_seat_id: leadSeat.id,
    message_type: 'ANSWER',
    content: `👤 **User Answer (${q.id}):**\n${userAnswer}`,
    metadata: { question_id: q.id },
  });
  broadcast(team.id, 'NEW_MESSAGE', msg, projectId);

  const originSeat = getSeatById(q.from_seat_id, projectId);

  // Wake up Lead Manager so it can route the user's answer to the waiting worker (or act on it)
  const promptForLead = `# 👤 USER ANSWERED ESCALATED QUESTION
- **Question ID (\`question_id\`):** \`${q.id}\`
- **Question:** ${q.question_text}
- **Originally Asked By:** ${originSeat ? `${originSeat.name} (\`${originSeat.id}\`)` : leadSeat.name}
- **Product Owner's (User) Answer:**
${userAnswer}

${
  originSeat && originSeat.id !== leadSeat.id
    ? `Please forward this decision to **${originSeat.name}** (\`${originSeat.id}\`) by emitting:\n\`\`\`xml\n<rig-action>\n{"command":"answer-agent","question_id":"${q.id}","answer":"..."}\n</rig-action>\n\`\`\``
    : `Please proceed with task delegation or execution according to the User's answer.`
}`;

  enqueueSeatTurn(leadSeat.id, promptForLead, {
    projectId,
    taskId: q.task_id,
    actionLabel: `Forwarding user decision to team`,
  });

  return updatedQ;
}
