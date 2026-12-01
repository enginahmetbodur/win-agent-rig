import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  consumeSeatPendingFyiNotice,
  restoreSeatPendingFyiNotice,
  closeEphemeralSeat,
  getTaskById,
  getQuestionById,
  insertMessage,
  updateSeatState,
  effectivePermissionMode,
  activeMissionId,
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
  getProjectRepoKindAsync,
  writeSeatMcpConfig,
  WORKTREE_UNAVAILABLE,
  PROJECT_INSIDE_OTHER_REPO,
} from './workspace.mjs';

/** Prep errors that reach the seat verbatim (the UI shows why the seat cannot run). */
function isPassThroughPrepError(message) {
  const m = String(message || '');
  return m.startsWith(WORKTREE_UNAVAILABLE) || m.startsWith(PROJECT_INSIDE_OTHER_REPO);
}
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
  getTeamHalt,
  setTeamHalt,
  holdTurn,
  clearHeldTurns,
  dropHeldTurnsOfSeat,
  clearStopped,
  nextTurnSeq,
  takeHeldTurns,
  runHeldTurns,
  heldTurnCount,
  acquireProcessSlot,
  tryAcquireProcessSlot,
  setProcessLimitResolver,
  forgetSeatRuntimeState,
  DEFAULT_MAX_CONCURRENT_PROCESSES,
} from './runtime.mjs';
import {
  runSingleCliProcess,
  extractRigActions,
  claudeDenyRules,
  COLLECTED_TEXT_TRUNCATION_MARK,
  emptyUsage,
  addUsage,
} from './cli-process.mjs';
import { logTurnEvent } from './logger.mjs';
import { protectedDataDirs } from './db-location.mjs';
import { seatConfinement, unsupportedModeMessage } from './permission-modes.mjs';

export const UNUSABLE_REPLY_QUESTION =
  'My turn ended without a usable final message (the output was too large or unreadable). I may have finished part of the work. Tell me whether to continue or to report.';

/** Empty, truncated, or more than 20% control characters (other than tab / newline / CR). */
export function isUnusableReply(finalResponse, cleanDisplay) {
  if (!String(cleanDisplay || '').trim()) return true;
  const text = String(finalResponse || '');
  if (text.includes(COLLECTED_TEXT_TRUNCATION_MARK.trim())) return true;
  const control = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  return text.length > 0 && control / text.length > 0.2;
}
import { assertSafeSessionId } from './security.mjs';
import {
  noteTurnQueued,
  noteTurnSettled,
  recordTurnUsage,
  extendLimitsOnResume,
  scheduleMissionCheck,
  stopActiveMissions,
} from './missions.mjs';
import {
  processBusCommand,
  userAnswerDeliveryTarget,
  deliverUserAnswerToAsker,
  releaseForwardedChainOnFallback,
  cancelOpenQuestionsAskedBy,
  busError,
  QUESTION_NOT_OPEN,
} from './bus-commands.mjs';

export {
  broadcast,
  emitLog,
  setSeatStatus,
  setBroadcaster,
  setWorkspacePrepWaiter,
  setServerUrl,
  getServerUrl,
  getTeamHalt,
  setTeamHalt,
  releaseHeldTurns,
  heldTurnCount,
  forgetSeatRuntimeState,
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
      // The prep writes a token-free project-side mcp.json; the turn's token-bearing config lives
      // in its own private directory outside the project (see createTurnConfigDir).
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
    // S6 residual: a prep failure is stored on the seat, not only returned.
    const error = `${WORKTREE_UNAVAILABLE}: ${err?.message || err}`;
    try {
      updateSeatState(seat.id, { project_id: projectId, worktree_path: '', current_action: error.slice(0, 200) });
    } catch {}
    return { worktree_path: '', error };
  } finally {
    if (onDemandPrepChains.get(chainKey) === job) onDemandPrepChains.delete(chainKey);
  }
}

// S16: the executor semaphore reads limits.max_concurrent_processes on every acquire.
setProcessLimitResolver(() => {
  try {
    const n = Number(getAppConfig({ includeSecrets: false })?.limits?.max_concurrent_processes);
    return Number.isFinite(n) && n >= 1 ? n : DEFAULT_MAX_CONCURRENT_PROCESSES;
  } catch {
    return DEFAULT_MAX_CONCURRENT_PROCESSES;
  }
});

// S8(d): failures a fresh session cannot fix (the CLI is not signed in). Deliberately narrower than
// isCliErrorOutput, which also matches session / conversation failures that SESSION_RECOVERY fixes.
const AUTH_FAILURE_RE =
  /not logged in|please log ?in|log in again|auth(entication)? ?login|failed to authenticate|authentication_error|oauth (session|token) (has )?expired|unauthori[sz]ed|api error:\s*401\b|please run codex login/i;

function isAuthFailure(err) {
  if (err?.code === 'auth' || err?.code === 'AUTH' || err?.kind === 'auth') return true;
  return AUTH_FAILURE_RE.test(String(err?.message || err || ''));
}

/** S15: a stored session id is resumed only when it passes the safe-id check. */
function safeSessionIdOrEmpty(sessionId) {
  try {
    return assertSafeSessionId(sessionId);
  } catch {
    return '';
  }
}

/**
 * Halt gate for a turn about to be queued. Returns 'run', 'hold' or 'drop'.
 * paused -> hold (replayed by resumeTeam); stopped (team-wide or this project) -> drop unless the
 * user started the turn, in which case the stop is cleared for this project (a user chat message or
 * question answer restarts it) and a pause, if any, still holds the turn.
 */
function haltDecision(teamId, projectId, contextMeta) {
  let halt = teamId ? getTeamHalt(teamId, projectId) : null;
  if (halt === 'stopped') {
    if (!contextMeta.userInitiated) return 'drop';
    clearStopped(teamId, projectId);
    halt = getTeamHalt(teamId, projectId);
  }
  return halt === 'paused' ? 'hold' : 'run';
}

function logDroppedTurn(teamId, seatId, contextMeta) {
  try {
    emitLog(
      teamId,
      seatId,
      contextMeta.taskId,
      'STATUS',
      `Turn dropped: team is stopped (${String(contextMeta.actionLabel || 'new message').slice(0, 60)})`,
      '',
      contextMeta.projectId || ''
    );
  } catch {}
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
  const haltTeamId = getSeatById(seatId, projectId)?.team_id || '';
  // Enqueue order: kept when a held turn relaunches, so a resume releases held turns in this order.
  const seq = Number.isFinite(contextMeta.turnSeq) ? contextMeta.turnSeq : nextTurnSeq();
  const holdMeta = { seq, seatId, projectId };
  // A held turn whose seat was deleted meanwhile is dropped on resume without an error.
  const relaunch = () =>
    getSeatById(seatId, projectId)
      ? enqueueSeatTurn(seatId, promptText, { ...contextMeta, turnSeq: seq })
      : Promise.resolve();
  const decision = haltDecision(haltTeamId, projectId, contextMeta);
  if (decision === 'hold') {
    holdTurn(haltTeamId, relaunch, holdMeta);
    return Promise.resolve();
  }
  if (decision === 'drop') {
    logDroppedTurn(haltTeamId, seatId, contextMeta);
    scheduleMissionCheck(haltTeamId, projectId);
    return Promise.resolve();
  }
  const key = turnKey(seatId, projectId);
  const enqueuedGen = seatCancelGen.get(key) || 0;
  const prev = seatQueues.get(key) || Promise.resolve();
  // Counted until the turn (and its post-turn work) settled: the mission stays ACTIVE meanwhile.
  if (haltTeamId) noteTurnQueued(haltTeamId, projectId);
  const next = prev
    .then(() => {
      if ((seatCancelGen.get(key) || 0) !== enqueuedGen) {
        return;
      }
      // A turn queued before the team was halted re-checks when it reaches the head of the queue.
      const halt = haltTeamId ? getTeamHalt(haltTeamId, projectId) : null;
      if (halt === 'paused') {
        holdTurn(haltTeamId, relaunch, holdMeta);
        return;
      }
      if (halt === 'stopped' && !contextMeta.userInitiated) {
        logDroppedTurn(haltTeamId, seatId, contextMeta);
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
        const action = isPassThroughPrepError(message)
          ? message.slice(0, 200)
          : `Error: ${message.slice(0, 80)}`;
        setSeatStatus(seatId, 'ERROR', action, {
          projectId,
          phase: 'ERROR',
          force: true,
        });
      }
    })
    .finally(() => {
      if (haltTeamId) noteTurnSettled(haltTeamId, projectId);
    });
  seatQueues.set(key, next);
  return next;
}

/**
 * Pauses a team: new turns are held until resumeTeam (released in enqueue order); running turns
 * finish and their rig-actions run (the turns those start are held too). Persisted through
 * teams.paused. Returns { halted, held_turns }.
 */
export function pauseTeam(teamId) {
  const halted = setTeamHalt(teamId, 'paused');
  return { halted, held_turns: heldTurnCount(teamId) };
}

/**
 * Clears paused and stopped (team-wide and per project) and replays the held turns in enqueue order.
 * Returns { halted: null, released_turns }.
 */
export function resumeTeam(teamId) {
  // Take the held turns first so TEAM_HALT_CHANGED reports held_turns: 0 after a resume.
  const held = takeHeldTurns(teamId);
  // A resume after a limit pause raises the mission's allowance by one configured step.
  extendLimitsOnResume(teamId);
  setTeamHalt(teamId, null);
  const released_turns = runHeldTurns(teamId, held);
  // Released turns are counted again by enqueueSeatTurn; re-check every scope of the team.
  for (const m of db.prepare(`SELECT DISTINCT project_id FROM missions WHERE team_id = ? AND status = 'ACTIVE'`).all(teamId)) {
    scheduleMissionCheck(teamId, m.project_id);
  }
  return { halted: getTeamHalt(teamId), released_turns };
}

export { MAX_SUBAGENT_DEPTH } from './runtime.mjs';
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
  // S16: a removed seat leaves no per-turnKey Map entries behind.
  for (const s of removedSeats || []) {
    const removedId = typeof s === 'string' ? s : s?.id;
    if (removedId) forgetSeatRuntimeState(removedId);
  }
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
  // Held turns of this seat (this project, or every project) must not run on a later resume.
  dropHeldTurnsOfSeat(seatId, projectId || undefined);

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

  // A question this seat asked is orphaned once it is stopped (or removed, or its sub-agent closed):
  // cancel it like the team-level stop does and free whoever waited only on it.
  for (const c of cancelOpenQuestionsAskedBy(seatId, projectId)) {
    stopped = true;
    scheduleMissionCheck(c.team_id, c.project_id || '');
  }

  const missionTeamId =
    dbSeat?.team_id || db.prepare(`SELECT team_id FROM seats WHERE id = ?`).get(seatId)?.team_id || '';
  if (missionTeamId) {
    scheduleMissionCheck(missionTeamId, projectId);
    if (!projectId) {
      // Without a project id the seat was stopped in every project: recheck each ACTIVE mission.
      for (const m of db
        .prepare(`SELECT DISTINCT project_id FROM missions WHERE team_id = ? AND status = 'ACTIVE'`)
        .all(missionTeamId)) {
        scheduleMissionCheck(missionTeamId, m.project_id || '');
      }
    }
  }
  return stopped;
}

/**
 * Stops a team. With a project id only that team + project is stopped (kill, cancel, drop held and
 * queued turns, sticky `stopped` state, mission STOPPED); without one every project of the team is.
 * `sticky: false` skips the sticky `stopped` state (stop-all already set the team-wide one).
 * S9: a stopped team/project drops agent-initiated turns until the user writes again or resumes it.
 */
export function stopTeamProcesses(teamId, projectId = '', { sticky = true } = {}) {
  clearHeldTurns(teamId, projectId ? { projectId } : {});
  if (sticky) setTeamHalt(teamId, 'stopped', projectId);
  stopActiveMissions(teamId, projectId);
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
      const rp = stopTeamProcesses(t.id, p.id, { sticky: false });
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
 * Puts a roster notice back after a turn that did not run. A newer notice (the roster changed
 * again meanwhile) already covers the whole roster, so it wins and the old text is dropped.
 */
function restoreSeatRosterNotice(seatId, text, projectId = '') {
  const current = consumeSeatPendingRosterNotice(seatId, projectId);
  setSeatPendingRosterNotice(seatId, current || text, projectId);
}

/**
 * Executes a single turn on the target CLI/provider (`agy`, `claude`, `codex`, `ollama`, or `nvidia`)
 */
/**
 * One seat turn plus its usage record: one turn_usage row is written when the turn settles (ok,
 * failed, cancelled or refused), summed over the failover attempts. A turn that ended before any
 * attempt started and was neither refused nor failed (closed seat, nothing to run) writes no row.
 */
async function runSeatTurn(seatId, promptText, contextMeta = {}) {
  const projectId = contextMeta.projectId || '';
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const teamId = getSeatById(seatId, projectId)?.team_id || '';
  const rec = {
    attempts: 0,
    cli: '',
    model: '',
    usage: emptyUsage(),
    outcome: '',
    error: '',
    mode: '',
    missionId: teamId ? activeMissionId(teamId, projectId) : '',
  };
  try {
    return await runSeatTurnInner(seatId, promptText, contextMeta, rec);
  } catch (err) {
    if (!rec.outcome) rec.outcome = 'failed';
    if (!rec.error) rec.error = err;
    throw err;
  } finally {
    try {
      const outcome = rec.outcome || (rec.attempts > 0 ? 'cancelled' : '');
      if (teamId && outcome && outcome !== 'ok') {
        // Ids, names and the error message only: never prompt text or agent output.
        logTurnEvent(`turn.${outcome}`, {
          teamId,
          projectId,
          seatId,
          cli: rec.cli || getSeatById(seatId, projectId)?.cli || '',
          model: rec.model,
          mode: rec.mode,
          outcome,
          error: outcome === 'failed' ? rec.error || 'Turn failed' : undefined,
        });
      }
      if (teamId && outcome) {
        const endedAtMs = Date.now();
        recordTurnUsage({
          team_id: teamId,
          project_id: projectId,
          mission_id: rec.missionId || activeMissionId(teamId, projectId),
          seat_id: seatId,
          cli: rec.cli,
          model: rec.model,
          started_at: startedAt,
          ended_at: new Date(endedAtMs).toISOString(),
          duration_ms: endedAtMs - startedAtMs,
          ...rec.usage,
          attempts: rec.attempts,
          outcome,
        });
      }
    } catch (err) {
      console.error(`[usage] could not record the turn of seat ${seatId}: ${err?.message || err}`);
    }
  }
}

async function runSeatTurnInner(seatId, promptText, contextMeta = {}, rec = null) {
  const projectId = contextMeta.projectId || '';
  // The cancel generation this turn was enqueued under; a stop bumps it, also while the turn is
  // still being prepared (before it is registered as active).
  const tKey = turnKey(seatId, projectId);
  const myGen = contextMeta.enqueuedGen ?? (seatCancelGen.get(tKey) || 0);
  if (projectId) {
    const prep = workspacePrepWaiter(projectId);
    if (prep) await prep;
  } else {
    // Team-scoped turn: wait for the team's own prep job (project-path change) like a project turn.
    const preSeat = getSeatById(seatId, '');
    const prep = preSeat?.team_id ? workspacePrepWaiter(`team:${preSeat.team_id}`) : null;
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
  if (rec) rec.mode = permissionMode;

  const fallbackWorkspaceDir = path.join(os.tmpdir(), 'win-agent-rig-workspaces', team.id);
  let seatWorktreePath = seat.worktree_path;
  let hasWorktree;
  if (!seat.is_lead && !seat.is_ephemeral && team.use_worktrees && team.project_path) {
    // A worker of a worktree team must never run in the owner's real tree (S6): its stored path
    // counts only when it is inside <project>/.rig-worktrees. A row that holds the project path
    // or nothing is healed by one on-demand prep. Only a project without commits (where no
    // worktree can exist) keeps using the project path.
    hasWorktree = isSeatWorktree(team.project_path, seatWorktreePath);
    // A project the owner confirmed as nested inside another repository (allow_nested_repo) can
    // have no worktree without touching the containing repository: like a project without
    // commits, its workers use the project folder.
    const confirmedNested =
      Boolean(projectId) &&
      Boolean(db.prepare(`SELECT allow_nested_repo FROM projects WHERE id = ?`).get(projectId)?.allow_nested_repo) &&
      (await getProjectRepoKindAsync(team.project_path)) === 'nested';
    if (confirmedNested) {
      seatWorktreePath = team.project_path;
    } else if (!hasWorktree && (await repoHasCommitsAsync(team.project_path))) {
      const prep = await prepareSeatWorktreeNow(team, seat, allSeats, projectId, permissionMode);
      seatWorktreePath = prep.worktree_path;
      hasWorktree = isSeatWorktree(team.project_path, seatWorktreePath);
      if (!hasWorktree) {
        const err = new Error(
          isPassThroughPrepError(prep.error)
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

  // A stop that landed while the turn was being prepared: nothing was consumed, nothing to undo.
  if ((seatCancelGen.get(tKey) || 0) !== myGen) return;

  // Notices consumed below are put back in the `finally` unless an attempt succeeded (a turn that
  // did not run, or failed, never delivered them).
  let rosterToRestore = '';
  let fyiToRestore = '';
  let seatMarkedRunning = false;
  let seatToken = '';
  let turnConfigDir = '';
  let pendingRosterNotice = '';
  let pendingFyiNotice = '';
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
  try {
    // Consume any queued roster-change notice so an idle/queued agent gets updated team context cleanly
    if (!contextMeta.isRosterNotification) {
      pendingRosterNotice = consumeSeatPendingRosterNotice(seatId, projectId);
      rosterToRestore = pendingRosterNotice;
      // FYI lines about questions other seats asked the user (no turn was started for them).
      pendingFyiNotice = consumeSeatPendingFyiNotice(seatId, projectId);
      fyiToRestore = pendingFyiNotice;
    }
    const withFyi = pendingFyiNotice
      ? `# ℹ️ TEAM UPDATES (for your information; no action needed)\n${pendingFyiNotice}\n\n---\n\n${promptText}`
      : promptText;
    const effectivePromptText = pendingRosterNotice
      ? `# 👥 TEAM ROSTER UPDATE\n${pendingRosterNotice}\n\n---\n\n${withFyi}`
      : withFyi;

    // S15: an existing session is resumed only with a validated session id; otherwise this is a
    // first turn and the full role & team constitution is prepended.
    const isHttpCli = ['ollama', 'nvidia'].includes(seat.cli);
    const canResumeSession =
      !isHttpCli && Boolean(seat.has_session) && Boolean(safeSessionIdOrEmpty(seat.session_id));
    const isFirstTurn = !canResumeSession;
    const fullPrompt = isFirstTurn
      ? `${constitution}\n\n---\n\n# 📥 NEW MESSAGE / TASK\n${effectivePromptText}`
      : `${effectivePromptText}\n\n(Reminder: Emit your orchestration actions using a <rig-action>{...}</rig-action> JSON block or MCP tool.)`;

    // A stop that landed after the preparation: the finally puts the notices back, the seat stays as is.
    if (isTurnCancelled()) return;
    setSeatStatus(
      seatId,
      'RUNNING',
      contextMeta.actionLabel || `${seat.cli.toUpperCase()} working...`,
      { projectId, phase: 'TASK' }
    );
    seatMarkedRunning = true;
    emitLog(
      team.id,
      seatId,
      contextMeta.taskId,
      'STATUS',
      `🚀 ${seat.name} (${seat.cli}) triggered: ${contextMeta.actionLabel || 'Processing new message'}`,
      effectivePromptText,
      projectId
    );

    activeTurns.set(tKey, turnCtx);

    // Per-turn seat token: the bus identity of this seat for this turn only, revoked in `finally`.
    // The server's own (UI) token is never handed to an agent.
    if (isTurnCancelled()) return;

    seatToken = issueSeatToken({ teamId: team.id, seatId: seat.id, projectId });
    // H1/M1: the only file holding the seat token lives in a private per-turn directory outside
    // the project (another seat that can read the project must not read this token, and a
    // workspace prep rewriting the project-side token-free mcp.json must not affect this turn).
    turnConfigDir = createTurnConfigDir();
    const { mcpConfigPath } = writeSeatMcpConfig(turnConfigDir, {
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
    // claude only (the executor ignores them for other CLIs): file-tool deny rules for the app's own
    // folders in every mode, and the user's extra folders for the confined modes.
    const denyRules = collectClaudeDenyRules(workDir);
    const extraDirs = Array.isArray(appConfig.security?.extra_allowed_dirs)
      ? appConfig.security.extra_allowed_dirs
      : [];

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
    const failedAttempts = [];
    // A seat whose CLI cannot run in the team's mode (agy in workspace / readonly) is refused here:
    // nothing is spawned and nothing fails over. The refusal reaches the seat's log and, through the
    // normal failure path below, the user.
    const refusedByMode = seatConfinement(seat.cli, permissionMode) === 'unsupported';
    if (refusedByMode) {
      const refusal = unsupportedModeMessage(seat.cli, permissionMode);
      failedAttempts.push({ cli: seat.cli, reason: 'PRIMARY', error: refusal });
      emitLog(team.id, seatId, contextMeta.taskId, 'STDERR', `⚠️ ${refusal}`, '', projectId);
    }
    if (!refusedByMode && isProviderRunnable(seat.cli)) {
      executionPlan.push({
        cliToRun: seat.cli,
        useExistingSession: canResumeSession,
        reason: 'PRIMARY',
      });
    }
    if (
      !refusedByMode &&
      !isHttpSeat &&
      isProviderRunnable(seat.cli) &&
      canResumeSession &&
      ['agy', 'claude', 'codex'].includes(seat.cli)
    ) {
      executionPlan.push({
        cliToRun: seat.cli,
        useExistingSession: false,
        reason: 'SESSION_RECOVERY',
      });
    }
    if (!refusedByMode && appConfig.failover?.enabled !== false) {
      const priorityList = Array.isArray(appConfig.failover?.priority)
        ? appConfig.failover.priority
        : ['agy', 'claude', 'codex', 'nvidia', 'ollama'];
      for (const candidate of priorityList) {
        if (candidate === seat.cli || !isProviderRunnable(candidate)) continue;
        // Failover never picks a provider that cannot run in the team's mode.
        if (seatConfinement(candidate, permissionMode) === 'unsupported') continue;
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
    // S8(a): once a bus action ran during an attempt, retrying would repeat side effects.
    let partialSideEffects = false;
    // S8(d): an auth failure is not fixed by a fresh session; skip SESSION_RECOVERY.
    let authFailed = false;
    const idleTimeoutMs = Math.max(0, Number(appConfig.failover?.idle_timeout_ms) || 0);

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
      if (step.reason === 'SESSION_RECOVERY' && authFailed) continue;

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
        const failedPrev = failedAttempts[failedAttempts.length - 1];
        logTurnEvent('turn.failover', {
          teamId: team.id,
          projectId,
          seatId,
          cli: failedPrev?.cli || seat.cli,
          model: seat.model,
          mode: permissionMode,
          outcome: 'failed',
          error: failedPrev?.error || 'Attempt failed',
        });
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

      // S16: wait for an executor slot before the attempt's timeout starts counting.
      // Synchronous when a slot is free, so an unsaturated turn keeps its timing.
      let releaseSlot = tryAcquireProcessSlot();
      try {
        if (!releaseSlot) releaseSlot = await acquireProcessSlot(attemptController.signal);
      } catch {
        turnAbortController.signal.removeEventListener('abort', onParentAbort);
        return;
      }
      if (isTurnCancelled()) {
        releaseSlot();
        turnAbortController.signal.removeEventListener('abort', onParentAbort);
        return;
      }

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

        if (rec) {
          rec.attempts += 1;
          rec.cli = cliToRun;
          rec.model =
            cliToRun === seat.cli
              ? String(seat.model || '')
              : String(appConfig.providers?.[cliToRun]?.default_model || '');
        }
        collectedText = await processExecutor({
          onUsage: rec
            ? (u) => {
                rec.usage = addUsage(rec.usage, u);
              }
            : null,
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
          denyRules,
          extraDirs,
          idleTimeoutMs,
          signal: attemptController.signal,
        });

        if (isTurnCancelled()) return;

        // A resolved executor result is the agent's answer. Runtime/auth errors are detected by the
        // executor (stderr, structured error events, non-zero exit) and surface as a rejection.
        const trimmedOut = (collectedText || '').trim();

        if (trimmedOut && !timedOut) {
          turnSucceeded = true;
          fyiToRestore = '';
          rosterToRestore = '';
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
        if (!timedOut && isAuthFailure(err)) authFailed = true;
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
        releaseSlot();
        clearTimeout(turnCtx.timeoutHandle);
        turnCtx.timeoutHandle = null;
        turnAbortController.signal.removeEventListener('abort', onParentAbort);
      }
      if (!turnSucceeded && turnCtx.busActionsExecuted > 0) {
        partialSideEffects = true;
        const last = failedAttempts[failedAttempts.length - 1];
        if (last) {
          last.error = `${last.error} (partial side effects: ${turnCtx.busActionsExecuted} bus action(s) already executed; no further failover)`;
        }
        break;
      }
    }

    if (isTurnCancelled()) return;
    if (rec) {
      rec.outcome = turnSucceeded ? 'ok' : refusedByMode ? 'refused' : 'failed';
      if (!turnSucceeded) rec.error = failedAttempts[failedAttempts.length - 1]?.error || '';
    }

    // If all attempts failed on a persistent worker seat and auto_reroute is enabled, re-route the task to another active worker seat WITH error context
    if (
      !turnSucceeded &&
      !seat.is_lead &&
      !seat.is_ephemeral &&
      !contextMeta.isRosterNotification &&
      appConfig.failover?.auto_reroute !== false &&
      !contextMeta.reroutedFromSeatId &&
      !partialSideEffects &&
      // A refused mode is a setting problem the user must see, not a provider failure to route around.
      !refusedByMode
    ) {
      // S8(e): the roster may have changed while the attempts ran.
      const candidateSeat = getTeamSeats(team.id, projectId).find(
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

        // A re-route is not a user action: it must not clear a stopped team.
        const { userInitiated: _u, directUserChat: _d, ...rerouteMeta } = contextMeta;
        enqueueSeatTurn(candidateSeat.id, reroutePrompt, {
          ...rerouteMeta,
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
        cancelOpenQuestionsAskedBy(seat.id, projectId);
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
      // S9: a team (or this project) stopped while the executor ran skips its rig-actions. A pause
      // does not: the result of a turn that ends while paused is recorded, and the turns it starts
      // are held until resume.
      const halt = getTeamHalt(team.id, projectId);
      if (halt === 'stopped') {
        const summary = `Bus action "${payload.command || '?'}" skipped: team halted (${halt})`;
        emitLog(team.id, seat.id, contextMeta.taskId, 'STDERR', summary, '', projectId);
        return;
      }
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
      actionBlocks.length === 0 &&
      turnCtx.busActionsExecuted === 0
    ) {
      // If a worker seat finished without emitting an explicit <rig-action> or MCP/rig-bus call,
      // automatically decide whether it asked a question or finished its task so the Lead Manager is always notified
      const activeTask = contextMeta.taskId ? getTaskById(contextMeta.taskId) : null;
      if (activeTask && activeTask.status === 'IN_PROGRESS') {
        // An empty, truncated or unreadable reply is never forwarded as a question or a summary.
        if (isUnusableReply(finalResponse, cleanDisplay)) {
          await runBusAction({
            command: 'ask-manager',
            team_id: team.id,
            project_id: projectId,
            from_seat_id: seat.id,
            task_id: activeTask.id,
            question: UNUSABLE_REPLY_QUESTION,
            context: 'Automatic fallback: the turn produced no usable final message.',
          });
          return;
        }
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
    if (fyiToRestore) {
      try {
        restoreSeatPendingFyiNotice(seatId, fyiToRestore, projectId);
      } catch {}
    }
    if (rosterToRestore) {
      try {
        restoreSeatRosterNotice(seatId, rosterToRestore, projectId);
      } catch {}
    }
    if (turnCtx.timeoutHandle) clearTimeout(turnCtx.timeoutHandle);
    // An early return (a stop) after RUNNING was set must not leave the seat RUNNING. A seat that
    // moved on (ERROR, WAITING_*, IDLE, a closed sub-agent) is left alone.
    if (seatMarkedRunning && (!activeTurns.has(tKey) || activeTurns.get(tKey) === turnCtx)) {
      try {
        if (getSeatById(seatId, projectId)?.status === 'RUNNING') {
          setSeatStatus(seatId, 'IDLE', 'Ready (Idle)', { projectId, phase: 'IDLE', force: true });
        }
      } catch {}
    }
    if (activeTurns.get(tKey) === turnCtx) activeTurns.delete(tKey);
    if (seatToken) revokeSeatToken(seatToken);
    if (turnConfigDir) removeTurnConfigDir(turnConfigDir);
  }
}

const TURN_CONFIG_ROOT = path.join(os.tmpdir(), 'win-agent-rig', 'turns');
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Deny rules for claude's file tools: the app's data folders (no access) and its code (read-only). */
function collectClaudeDenyRules(workDir) {
  return claudeDenyRules({
    protectedDirs: [...protectedDataDirs({ appRoot: APP_ROOT }), TURN_CONFIG_ROOT],
    writeProtectedDirs: [APP_ROOT],
    projectPath: workDir,
  });
}

function createTurnConfigDir() {
  const dir = path.join(TURN_CONFIG_ROOT, crypto.randomBytes(16).toString('hex'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function removeTurnConfigDir(dir) {
  try {
    fs.rmSync(assertInside(TURN_CONFIG_ROOT, dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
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

  // A question a non-lead seat asked (ask-user, an agent question the lead escalated, or a
  // forwarded one) is answered straight to that seat, verbatim; no forwarding lead turn runs.
  // Atomic claim: only an ESCALATED_TO_USER question can be answered, and only once. Two
  // simultaneous answers cannot both pass; nothing below runs (no turn, no stopped-state change)
  // for a rejected answer.
  // Claim and delivery are one unit (a savepoint): a throw anywhere after the claim (delivery target
  // lookup, the message insert, a team without a lead ...) rolls the question back to
  // ESCALATED_TO_USER, so a retry works, and is rethrown.
  let notOpen = false;
  let result = null;
  db.exec('SAVEPOINT user_answer');
  try {
    const claimed = db
      .prepare(
        `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ? AND status = 'ESCALATED_TO_USER'`
      )
      .run(userAnswer, nowIso(), q.id);
    if (claimed.changes !== 1) notOpen = true;
    else result = deliverClaimedAnswer({ q, team, leadSeat, projectId, userAnswer });
    db.exec('RELEASE user_answer');
  } catch (err) {
    try {
      db.exec('ROLLBACK TO user_answer');
      db.exec('RELEASE user_answer');
    } catch {}
    try {
      broadcast(team.id, 'QUESTION_UPDATED', getQuestionById(q.id), projectId);
    } catch {}
    throw err;
  }
  if (notOpen) {
    throw busError(
      409,
      `Question ${q.id} is not open for the product owner (status ${getQuestionById(q.id)?.status || q.status}); it cannot be answered.`,
      QUESTION_NOT_OPEN
    );
  }
  return result;
}

function deliverClaimedAnswer({ q, team, leadSeat, projectId, userAnswer }) {
  const direct = userAnswerDeliveryTarget(q, leadSeat);
  if (direct) {
    const { delivered, ...question } = deliverUserAnswerToAsker({ q, ...direct, team, leadSeat, userAnswer });
    scheduleMissionCheck(team.id, projectId);
    // delivered_to_seat_id only when something was really delivered (not when the asker's own
    // question was already closed).
    return delivered ? { ...question, delivered_to_seat_id: direct.asker.id } : question;
  }

  // A forwarded chain whose original asker is gone: close it and free the forwarding seats.
  releaseForwardedChainOnFallback({ q, team, leadSeat, userAnswer });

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
    ? `This question concerns **${originSeat.name}** (\`${originSeat.id}\`). Act on the User's answer: guide the team with \`assign-task\` (or close the work) as the answer says.`
    : `Please proceed with task delegation or execution according to the User's answer.`
}`;

  enqueueSeatTurn(leadSeat.id, promptForLead, {
    projectId,
    userInitiated: true,
    taskId: q.task_id,
    actionLabel: `Forwarding user decision to team`,
  });
  scheduleMissionCheck(team.id, projectId);

  return { ...updatedQ, delivered_to_seat_id: leadSeat.id };
}
