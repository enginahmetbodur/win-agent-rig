import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  db,
  uid,
  nowIso,
  SUPPORTED_PROVIDERS,
  PROVIDER_MODEL_CATALOG,
  defaultModelForCli,
  getAppConfig,
  getTeamById,
  getTeamSeats,
  getSeatById,
  updateSeatState,
  setSeatPendingRosterNotice,
  consumeSeatPendingRosterNotice,
  createEphemeralSubagentSeat,
  closeEphemeralSeat,
  getTaskById,
  getTeamTasks,
  getQuestionById,
  getTeamQuestions,
  getTeamMessages,
  insertMessage,
  insertActivityLog,
} from './db.mjs';
import {
  RIG_BUS_TOKEN,
  assertSafeModel,
  assertSafeSessionId,
} from './security.mjs';
import {
  resolveWindowsCliSpawn,
  killProcessTree,
} from './cli-runner.mjs';
import {
  buildSeatConstitution,
  getGitStatusSummaryAsync,
  writeSeatMcpConfig,
} from './workspace.mjs';

function turnKey(seatId, projectId = '') {
  return `${projectId || ''}::${seatId}`;
}

// Active running child processes per turnKey
const activeProcesses = new Map();
// Active turn metadata per turnKey (tracks bus actions executed mid-turn, cancellation, abort)
const activeTurns = new Map();
// Per-seat/project execution queue so turns for the same seat in a project run sequentially
const seatQueues = new Map();
// Cancellation generation counter per turnKey so cancelled queued turns skip cleanly
const seatCancelGen = new Map();
// Last broadcast signature per turnKey to avoid redundant SQLite writes/WS traffic on streaming deltas
const lastSeatBroadcastState = new Map();

const INVALID_MODEL_NAMES = new Set([
  '<synthetic>',
  'synthetic',
  'unknown',
  'none',
  'null',
  'undefined',
]);

export function isValidRealModel(modelName) {
  if (!modelName || typeof modelName !== 'string') return false;
  const trimmed = modelName.trim();
  if (!trimmed) return false;
  if (INVALID_MODEL_NAMES.has(trimmed.toLowerCase())) return false;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return false;
  return true;
}

export function isCliErrorOutput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower.includes('no longer supported') ||
    lower.includes('please run "agy update"') ||
    lower.includes('failed to authenticate') ||
    lower.includes('oauth session expired') ||
    lower.includes('oauth token has expired') ||
    lower.includes('authentication_error') ||
    lower.includes('not logged in') ||
    lower.includes('please log in') ||
    lower.includes('please run claude auth login') ||
    lower.includes('please run codex login') ||
    lower.includes('failed to start conversation: backend returned an empty conversation id') ||
    /api error:\s*401\b/i.test(trimmed) ||
    /^error:\s*failed to start conversation/i.test(trimmed)
  );
}

let processExecutor = runSingleCliProcess;
export function setProcessExecutorForTest(fn) {
  processExecutor = typeof fn === 'function' ? fn : runSingleCliProcess;
}

let activeBusToken = RIG_BUS_TOKEN;
export function setBusToken(token) {
  activeBusToken = token || RIG_BUS_TOKEN;
}

let broadcastFn = () => {};
export function setBroadcaster(fn) {
  broadcastFn = fn;
}

let workspacePrepWaiter = async () => {};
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
        setSeatStatus(seatId, 'ERROR', `Error: ${err.message.slice(0, 80)}`, {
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
      killProcessTree(proc);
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
    killProcessTree(proc);
    activeProcesses.delete(key);
  }

  return {
    stopped_seats: stoppedSeats,
    cancelled_tasks: cancelledTasks,
    cancelled_questions: cancelledQuestions,
  };
}

export function shutdownAllProcesses() {
  for (const [key, turn] of activeTurns.entries()) {
    seatCancelGen.set(key, (seatCancelGen.get(key) || 0) + 1);
    turn.cancelled = true;
    if (turn.timeoutHandle) clearTimeout(turn.timeoutHandle);
    try {
      turn.abortController?.abort(new Error('Server shutting down'));
    } catch {}
  }
  for (const [key, proc] of activeProcesses.entries()) {
    killProcessTree(proc);
    activeProcesses.delete(key);
  }
}

/**
 * Normalizes model IDs for CLI tools so invalid/legacy display strings never break CLI invocation
 */
function resolveCliModelArg(cliToRun, rawModel) {
  const m = String(rawModel || '').trim();
  if (!m) return '';
  if (cliToRun === 'agy') {
    if (m === 'gemini-4-carbon') return 'gemini-4-carbon-high';
    if (m === 'gemini-4-neon') return 'gemini-4-neon-high';
    if (m === 'gemini-4-hydrogen') return 'gemini-4-hydrogen-high';
    if (m === 'gemini-4-argon') return 'gemini-4-argon-high';
    if (m === 'gemini-3.8-flash') return 'gemini-3.8-flash-high';
    if (m === 'claude-opus-5-5') return 'claude-opus-5-5-high';
    if (m === 'claude-sonnet-5-5') return 'claude-sonnet-5-5-high';
    return PROVIDER_MODEL_CATALOG.agy.includes(m) ? m : 'gemini-4-neon-high';
  }
  if (cliToRun === 'codex') {
    if (m === 'codex-o3' || m === 'codex-default' || m === 'default') return '';
    return assertSafeModel(m);
  }
  return assertSafeModel(m);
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

  const fallbackWorkspaceDir = path.join(os.tmpdir(), 'win-agent-rig-workspaces', team.id);
  const workDir =
    seat.worktree_path && fs.existsSync(seat.worktree_path)
      ? seat.worktree_path
      : team.project_path || fallbackWorkspaceDir;
  if (!fs.existsSync(workDir)) {
    fs.mkdirSync(workDir, { recursive: true });
  }

  const constitution = buildSeatConstitution(team, seat, allSeats);
  const seatMetaDir = path.join(workDir, '.rig-seats', team.id, seat.id);
  fs.mkdirSync(seatMetaDir, { recursive: true });

  const busToken = contextMeta.busToken || activeBusToken || process.env.RIG_BUS_TOKEN || RIG_BUS_TOKEN;
  const { mcpConfigPath } = writeSeatMcpConfig(seatMetaDir, {
    teamId: team.id,
    seatId: seat.id,
    projectId,
    token: busToken,
  });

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

  const env = {
    ...process.env,
    RIG_SERVER_URL: process.env.RIG_SERVER_URL || 'http://127.0.0.1:4321',
    RIG_TEAM_ID: team.id,
    RIG_PROJECT_ID: projectId,
    RIG_SEAT_ID: seat.id,
    RIG_TASK_ID: contextMeta.taskId || '',
    RIG_BUS_TOKEN: busToken,
    FORCE_COLOR: '0',
  };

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

  try {
    if (isTurnCancelled()) return;

    const appConfig = getAppConfig({ includeSecrets: true });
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
          killProcessTree(proc);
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
          signal: attemptController.signal,
        });

        if (isTurnCancelled()) return;

        const trimmedOut = (collectedText || '').trim();
        const hasFatalCliError = isCliErrorOutput(trimmedOut);

        if (trimmedOut && !hasFatalCliError && !timedOut) {
          turnSucceeded = true;
          succeededCli = cliToRun;
          break; // Success!
        }
        if (hasFatalCliError) {
          failedAttempts.push({
            cli: cliToRun,
            reason: step.reason,
            error: trimmedOut.slice(0, 400),
          });
          emitLog(
            team.id,
            seatId,
            contextMeta.taskId,
            'STDERR',
            `🔐 ${cliToRun.toUpperCase()} runtime/auth error: ${trimmedOut.slice(0, 220)}`,
            trimmedOut,
            projectId
          );
        } else if (timedOut) {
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

    // Extract any <rig-action>{...}</rig-action> JSON blocks from collectedText
    const actionBlocks = extractRigActions(finalResponse);
    for (const act of actionBlocks) {
      const hash = JSON.stringify(act);
      if (!executedActionHashes.has(hash)) {
        executedActionHashes.add(hash);
        await processBusCommand({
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
          await processBusCommand({
            command: 'ask-manager',
            team_id: team.id,
            project_id: projectId,
            from_seat_id: seat.id,
            task_id: activeTask.id,
            question: cleanDisplay.slice(-600),
            context: 'Question detected in worker agent output.',
          });
        } else {
          await processBusCommand({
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
  }
}

export function buildHttpMessages({
  teamId,
  projectId = '',
  seat,
  constitution = '',
  promptText = '',
  isFailover = false,
}) {
  const sysContent = isFailover
    ? `${constitution}\n\n[FAILOVER NOTICE: Running on tool-less HTTP provider — no local filesystem or shell tools are available. Do not claim edits you could not execute; ask your manager if file edits are required.]`
    : constitution;

  const messages = [];
  if (sysContent) {
    messages.push({ role: 'system', content: sysContent });
  }

  const recent = getTeamMessages(teamId, 40, projectId)
    .filter(
      (m) =>
        m.sender_seat_id === seat.id ||
        m.recipient_seat_id === seat.id ||
        (seat.is_lead && (m.sender_type === 'USER' || m.recipient_type === 'USER'))
    )
    .slice(-12);

  let charBudget = 16000;
  const historyMsgs = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    const content = String(m.content || '').trim();
    if (!content) continue;
    if (content.length > charBudget && historyMsgs.length > 0) break;
    charBudget -= content.length;
    historyMsgs.unshift({
      role: m.sender_seat_id === seat.id ? 'assistant' : 'user',
      content,
    });
  }

  // Avoid duplicating the current prompt if it was just saved into `messages` (e.g. /chat)
  if (
    historyMsgs.length > 0 &&
    historyMsgs[historyMsgs.length - 1].role === 'user' &&
    historyMsgs[historyMsgs.length - 1].content === String(promptText || '').trim()
  ) {
    historyMsgs.pop();
  }

  messages.push(...historyMsgs);
  if (promptText) {
    messages.push({ role: 'user', content: promptText });
  }
  return messages;
}

async function runHttpProviderProcess({
  team,
  seat,
  projectId = '',
  cliToRun,
  isFailover = false,
  constitution = '',
  rawPromptText = '',
  promptToSend,
  taskId,
  appConfig,
  signal,
}) {
  const cfg = appConfig || getAppConfig({ includeSecrets: true });
  const provCfg = cfg.providers?.[cliToRun] || {};
  const modelToUse =
    cliToRun === seat.cli && seat.model
      ? seat.model
      : provCfg.default_model || defaultModelForCli(cliToRun);

  const messages = buildHttpMessages({
    teamId: team.id,
    projectId,
    seat,
    constitution,
    promptText: rawPromptText || promptToSend,
    isFailover,
  });

  const abortController = new AbortController();
  const onAbort = () => {
    try {
      abortController.abort(signal?.reason || new Error('Aborted'));
    } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const procKey = turnKey(seat.id, projectId);
  activeProcesses.set(procKey, {
    kill: () => abortController.abort(),
  });

  try {
    if (cliToRun === 'nvidia') {
      const endpoint = String(provCfg.endpoint || 'https://integrate.api.nvidia.com/v1').replace(
        /\/+$/,
        ''
      );
      const apiKey = String(provCfg.api_key || '').trim();
      if (!apiKey) {
        throw new Error('NVIDIA NIM API Token is not configured. Please add your token in Configuration.');
      }

      setSeatStatus(seat.id, 'RUNNING', `🟩 NVIDIA NIM (${modelToUse}) working...`, {
        projectId,
        phase: 'TASK',
        ...(isFailover ? {} : { model: modelToUse }),
      });

      const res = await fetch(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelToUse,
          messages,
          temperature: 0.2,
          max_tokens: 4096,
        }),
        signal: abortController.signal,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = data?.error?.message || data?.detail || `HTTP ${res.status}`;
        throw new Error(`NVIDIA NIM error: ${errMsg}`);
      }

      const choice = data?.choices?.[0]?.message || {};
      let content = String(choice.content || '');
      const reasoning = String(choice.reasoning_content || '');

      const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/i);
      const thoughtText = reasoning || (thinkMatch ? thinkMatch[1].trim() : '');
      if (thinkMatch) {
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      }

      if (thoughtText) {
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking (NVIDIA)...`, {
          projectId,
          phase: 'THOUGHT',
        });
        emitLog(
          team.id,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${thoughtText.slice(0, 240)}`,
          thoughtText,
          projectId
        );
      }

      if (content) {
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: content + '\n',
          },
          projectId
        );
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary,
            projectId
          );
        }
      }

      return content;
    }

    if (cliToRun === 'ollama') {
      const endpoint = String(provCfg.endpoint || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      setSeatStatus(seat.id, 'RUNNING', `🦙 Ollama (${modelToUse}) working...`, {
        projectId,
        phase: 'TASK',
        ...(isFailover ? {} : { model: modelToUse }),
      });

      // Try OpenAI-compatible /v1/chat/completions first, fallback to /api/chat
      let res = await fetch(`${endpoint}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelToUse,
          messages,
          stream: false,
        }),
        signal: abortController.signal,
      });

      let content = '';
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        content = String(data?.choices?.[0]?.message?.content || '');
      } else {
        res = await fetch(`${endpoint}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelToUse,
            messages,
            stream: false,
          }),
          signal: abortController.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || `Ollama connection error (HTTP ${res.status})`);
        }
        content = String(data?.message?.content || '');
      }

      const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/i);
      if (thinkMatch) {
        const thoughtText = thinkMatch[1].trim();
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        if (thoughtText) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'THOUGHT',
            `💭 ${thoughtText.slice(0, 240)}`,
            thoughtText,
            projectId
          );
        }
      }

      if (content) {
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: content + '\n',
          },
          projectId
        );
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary,
            projectId
          );
        }
      }

      return content;
    }

    throw new Error(`Unknown HTTP provider: ${cliToRun}`);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    activeProcesses.delete(procKey);
  }
}

async function runSingleCliProcess({
  team,
  seat,
  projectId = '',
  cliToRun,
  useExistingSession,
  isFailover = false,
  constitution = '',
  rawPromptText = '',
  promptToSend,
  workDir,
  seatMetaDir,
  mcpConfigPath,
  env,
  taskId,
  turnId = '',
  appConfig,
  signal,
}) {
  if (cliToRun === 'ollama' || cliToRun === 'nvidia') {
    return runHttpProviderProcess({
      team,
      seat,
      projectId,
      cliToRun,
      isFailover,
      constitution,
      rawPromptText,
      promptToSend,
      taskId,
      appConfig,
      signal,
    });
  }

  let collectedText = '';
  let collectedStderr = '';
  let streamErrorMsg = '';
  const cliModelArg = cliToRun === seat.cli ? resolveCliModelArg(cliToRun, seat.model) : '';
  let safeSessionId = '';
  if (useExistingSession && seat.session_id) {
    try {
      safeSessionId = assertSafeSessionId(seat.session_id);
    } catch {
      safeSessionId = '';
    }
  }
  const procKey = turnKey(seat.id, projectId);
  let promptOverflowFile = '';

  let exitCode = 0;
  try {
    exitCode = await new Promise((resolve, reject) => {
      let child;

      if (cliToRun === 'agy') {
        // Antigravity CLI 1.4.8+ with stream-json and closed stdin (shell-free spawn)
        const resolved = resolveWindowsCliSpawn('agy');
        const args = [
          ...resolved.prefixArgs,
          '--dangerously-skip-permissions',
          '--output-format',
          'stream-json',
        ];
        if (useExistingSession && safeSessionId) {
          args.push('--conversation', safeSessionId);
        } else if (useExistingSession) {
          args.push('--continue');
        }
        if (cliModelArg) {
          args.push('--model', cliModelArg);
        }

        // Prevent hitting Windows CreateProcessW 32,767 char CLI arg limit
        let agyPromptArg = promptToSend;
        if (promptToSend.length > 16000) {
          const metaDir = seatMetaDir || path.join(workDir, '.rig-seats', team.id, seat.id);
          fs.mkdirSync(metaDir, { recursive: true });
          promptOverflowFile = path.join(metaDir, `turn-${turnId || uid('p')}.md`);
          fs.writeFileSync(promptOverflowFile, promptToSend, 'utf8');
          agyPromptArg = `Read and follow all instructions in "${promptOverflowFile}" carefully.`;
        }
        args.push('-p', agyPromptArg);

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        // Immediately close stdin so agy never waits on stdin EOF
        child.stdin.end();
      } else if (cliToRun === 'claude') {
        // Claude Code CLI with stream-json and stdin prompt (shell-free spawn)
        const resolved = resolveWindowsCliSpawn('claude');
        const args = [...resolved.prefixArgs];
        if (useExistingSession && safeSessionId) {
          args.push('--resume', safeSessionId);
        } else if (useExistingSession) {
          args.push('-c');
        }
        args.push('-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions');
        if (fs.existsSync(mcpConfigPath)) {
          args.push('--mcp-config', mcpConfigPath);
        }
        if (cliModelArg) {
          args.push('--model', cliModelArg);
        }

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        child.stdin.write(promptToSend, 'utf8');
        child.stdin.end();
      } else if (cliToRun === 'codex') {
        // OpenAI Codex CLI with --json and stdin prompt (shell-free spawn)
        // Official syntax: codex exec [OPTIONS] [PROMPT] OR codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]
        const resolved = resolveWindowsCliSpawn('codex');
        const args = [...resolved.prefixArgs, 'exec'];
        if (useExistingSession) {
          args.push('resume');
        }
        args.push(
          '--json',
          '--dangerously-bypass-approvals-and-sandbox',
          '--skip-git-repo-check'
        );
        if (cliModelArg) {
          args.push('-m', cliModelArg);
        }
        if (useExistingSession && safeSessionId) {
          args.push(safeSessionId);
        } else if (useExistingSession) {
          args.push('--last');
        }
        args.push('-');

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        child.stdin.write(promptToSend, 'utf8');
        child.stdin.end();
      } else {
        reject(new Error(`Unsupported CLI: ${cliToRun}`));
        return;
      }

      activeProcesses.set(procKey, child);
      let stdoutBuffer = '';
      let agyTranscriptTimer = null;
      const seenAgySteps = new Set();

      const onAbort = () => {
        if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
        killProcessTree(child);
        activeProcesses.delete(procKey);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          reject(signal.reason || new Error('Aborted'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const startAgyTranscriptTailer = (convId) => {
        if (!convId || agyTranscriptTimer) return;
        const home = os.homedir();
        const candidatePaths = [
          path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
          path.join(home, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
        ];

        let activeTranscriptPath = '';
        let byteOffset = 0;
        let lineRemainder = '';
        let polling = false;

        agyTranscriptTimer = setInterval(async () => {
          if (polling) return;
          polling = true;
          try {
            if (!activeTranscriptPath) {
              activeTranscriptPath = candidatePaths.find((p) => fs.existsSync(p)) || '';
            }
            if (!activeTranscriptPath) return;

            const stat = await fs.promises.stat(activeTranscriptPath).catch(() => null);
            if (!stat) return;
            if (stat.size < byteOffset) {
              byteOffset = 0;
              lineRemainder = '';
            }
            if (stat.size === byteOffset) return;

            const bytesToRead = stat.size - byteOffset;
            const buf = Buffer.allocUnsafe(bytesToRead);
            const fh = await fs.promises.open(activeTranscriptPath, 'r');
            try {
              const { bytesRead } = await fh.read(buf, 0, bytesToRead, byteOffset);
              byteOffset += bytesRead;
              const chunk = lineRemainder + buf.subarray(0, bytesRead).toString('utf8');
              const lines = chunk.split(/\r?\n/);
              lineRemainder = lines.pop() || '';
              for (const l of lines) {
                if (!l.trim()) continue;
                const step = JSON.parse(l);
                if (seenAgySteps.has(step.step_index)) continue;
                seenAgySteps.add(step.step_index);

                if (step.type === 'PLANNER_RESPONSE') {
                  if (step.thinking) {
                    setSeatStatus(seat.id, 'RUNNING', `💭 Thinking: ${step.thinking.slice(0, 55)}...`, {
                      projectId,
                      phase: 'THOUGHT',
                    });
                    emitLog(
                      team.id,
                      seat.id,
                      taskId,
                      'THOUGHT',
                      `💭 ${step.thinking.slice(0, 220)}`,
                      step.thinking,
                      projectId
                    );
                  }
                  if (Array.isArray(step.tool_calls)) {
                    for (const tc of step.tool_calls) {
                      const argsShort = JSON.stringify(tc.args || {}).slice(0, 90);
                      setSeatStatus(seat.id, 'RUNNING', `🛠️ Tool: ${tc.name}`, {
                        projectId,
                        phase: 'TOOL',
                      });
                      emitLog(
                        team.id,
                        seat.id,
                        taskId,
                        'TOOL_CALL',
                        `🛠️ ${tc.name} (${argsShort})`,
                        JSON.stringify(tc, null, 2),
                        projectId
                      );
                    }
                  }
                }
              }
            } finally {
              await fh.close();
            }
          } catch {} finally {
            polling = false;
          }
        }, 900);
      };

      const onStreamError = (msg) => {
        if (!streamErrorMsg && msg) {
          streamErrorMsg = String(msg).trim();
        }
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        if (cliToRun === 'agy' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            if (evt.event === 'init' && evt.conversation_id) {
              startAgyTranscriptTailer(evt.conversation_id);
            }
            handleAgyStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt, replaceAll = false) => {
                if (replaceAll) {
                  if (!collectedText.trim()) collectedText = txt;
                } else {
                  collectedText += txt;
                }
              },
              projectId,
              isFailover,
              onStreamError
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        if (cliToRun === 'claude' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            handleClaudeStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt, replaceAll = false) => {
                if (replaceAll) {
                  if (!collectedText.trim()) collectedText = txt;
                } else {
                  collectedText += txt + '\n';
                }
              },
              projectId,
              isFailover,
              onStreamError
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        if (cliToRun === 'codex' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            handleCodexStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt) => {
                collectedText += txt + '\n';
              },
              projectId,
              isFailover,
              onStreamError
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        if (isCliErrorOutput(trimmed)) {
          onStreamError(trimmed);
        }
        collectedText += line + '\n';
        emitLog(team.id, seat.id, taskId, 'STDOUT', line.slice(0, 220), line, projectId);
      };

      child.stdout.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: str,
          },
          projectId
        );

        stdoutBuffer += str;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || '';
        for (const l of lines) {
          handleLine(l);
        }
      });

      child.stderr.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        collectedStderr = (collectedStderr + str).slice(-4000);
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stderr',
            chunk: str,
          },
          projectId
        );
        const clean = str.trim();
        if (
          clean &&
          !clean.includes('ExperimentalWarning') &&
          !clean.includes('failed to refresh available models') &&
          !clean.includes('rmcp::transport::worker')
        ) {
          if (isCliErrorOutput(clean)) {
            onStreamError(clean);
          }
          emitLog(team.id, seat.id, taskId, 'STDERR', clean.slice(0, 200), clean, projectId);
        }
      });

      child.on('error', (err) => {
        if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        activeProcesses.delete(procKey);
        reject(err);
      });

      child.on('close', (code) => {
        if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (stdoutBuffer.trim()) {
          handleLine(stdoutBuffer);
        }
        activeProcesses.delete(procKey);
        resolve(code);
      });
    });
  } finally {
    if (promptOverflowFile) {
      try {
        fs.rmSync(promptOverflowFile, { force: true });
      } catch {}
    }
  }

  if (streamErrorMsg) {
    throw new Error(streamErrorMsg.slice(0, 400));
  }
  if (isCliErrorOutput(collectedText)) {
    throw new Error(collectedText.trim().slice(0, 400));
  }
  if (exitCode !== 0 && (!collectedText.trim() || isCliErrorOutput(collectedStderr))) {
    throw new Error(
      collectedStderr.trim().slice(0, 400) || `${cliToRun} exited with code ${exitCode}`
    );
  }

  return collectedText;
}

function handleAgyStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null
) {
  if (evt.event === 'error' || evt.error || evt.result?.is_error) {
    const errMsg =
      evt.error?.message ||
      (typeof evt.error === 'string' ? evt.error : '') ||
      evt.result?.error ||
      evt.result?.response ||
      evt.message ||
      'AGY stream error';
    onError?.(String(errMsg));
    return;
  }
  if (evt.event === 'init') {
    const convId = evt.conversation_id || '';
    const safeModel = isValidRealModel(seat.model) ? seat.model : 'gemini-4-argon-high';
    setSeatStatus(seat.id, 'RUNNING', '🚀 Antigravity session started...', {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: convId || undefined,
            model: safeModel,
          }),
    });
  } else if (evt.event === 'step_update' && evt.step_update) {
    const su = evt.step_update;
    if (su.text_delta) {
      appendText(su.text_delta, false);
      if (su.text_delta.trim()) {
        setSeatStatus(seat.id, 'RUNNING', '✍️ Generating response (AGY)...', {
          projectId,
          phase: 'RESPONSE',
        });
      }
    }
  } else if (evt.event === 'result' && evt.result) {
    if (typeof evt.result.response === 'string' && evt.result.response.trim()) {
      if (isCliErrorOutput(evt.result.response)) {
        onError?.(evt.result.response);
        return;
      }
      appendText(evt.result.response, true);
      const cleanSummary = evt.result.response
        .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
        .trim();
      if (cleanSummary) {
        emitLog(
          teamId,
          seat.id,
          taskId,
          'RESPONSE',
          `✅ Response completed (${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''})`,
          cleanSummary,
          projectId
        );
      }
    }
  }
}

function handleClaudeStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null
) {
  if (evt.type === 'system' && evt.subtype === 'init') {
    const initModel = isValidRealModel(evt.model)
      ? evt.model
      : isValidRealModel(seat.model)
        ? seat.model
        : 'claude-opus-5-5';
    setSeatStatus(seat.id, 'RUNNING', `🟣 Claude (${evt.model || 'opus'}) active...`, {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: evt.session_id || undefined,
            model: initModel,
          }),
    });
  } else if (evt.type === 'assistant' && evt.message?.content) {
    const rawMsgModel = evt.message.model;
    const isSyntheticMsg = String(rawMsgModel || '').trim().toLowerCase() === '<synthetic>';
    const detectedModel =
      !isFailover && isValidRealModel(rawMsgModel) ? rawMsgModel.trim() : undefined;
    for (const block of evt.message.content) {
      if (block.type === 'thinking' && block.thinking) {
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking...`, {
          projectId,
          phase: 'THOUGHT',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${block.thinking.slice(0, 260)}`,
          block.thinking,
          projectId
        );
      } else if (block.type === 'tool_use') {
        const toolSummary = `🛠️ Tool: ${block.name}`;
        setSeatStatus(seat.id, 'RUNNING', toolSummary, {
          projectId,
          phase: 'TOOL',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'TOOL_CALL',
          `${toolSummary} (${JSON.stringify(block.input || {}).slice(0, 160)})`,
          JSON.stringify(block, null, 2),
          projectId
        );
      } else if (block.type === 'text' && block.text) {
        if (isSyntheticMsg || evt.error || isCliErrorOutput(block.text)) {
          onError?.(block.text);
          continue;
        }
        appendText(block.text, false);
        setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response...`, {
          projectId,
          phase: 'RESPONSE',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        const cleanTxt = block.text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanTxt) {
          emitLog(
            teamId,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
            cleanTxt,
            projectId
          );
        }
      }
    }
  } else if (evt.type === 'result') {
    const resultStr =
      typeof evt.result === 'string'
        ? evt.result
        : evt.result
          ? JSON.stringify(evt.result)
          : '';
    if (evt.is_error || evt.subtype === 'error_during_execution' || isCliErrorOutput(resultStr)) {
      onError?.(resultStr || evt.error || 'Claude returned an error result');
      return;
    }
    if (typeof evt.result === 'string' && evt.result) {
      appendText(evt.result, true);
    }
  }
}

function handleCodexStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null
) {
  if (evt.type === 'thread.started' && evt.thread_id) {
    const safeModel = isValidRealModel(seat.model) ? seat.model : 'gpt-6.2-sol';
    setSeatStatus(seat.id, 'RUNNING', '🟢 Codex session started...', {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: evt.thread_id,
            model: safeModel,
          }),
    });
    return;
  }

  const item = evt.item || evt;
  const type = item.type || evt.type || '';
  if (type === 'error' || evt.type === 'turn.failed' || evt.error) {
    onError?.(evt.error?.message || item.message || evt.message || 'Codex stream error');
    return;
  }

  if (type.includes('reasoning') || type === 'thought') {
    const text = item.text || item.summary || JSON.stringify(item);
    setSeatStatus(seat.id, 'RUNNING', `💭 Reasoning...`, { projectId, phase: 'THOUGHT' });
    emitLog(
      teamId,
      seat.id,
      taskId,
      'THOUGHT',
      `💭 ${String(text).slice(0, 260)}`,
      String(text),
      projectId
    );
  } else if (type.includes('command_execution') || type.includes('tool') || item.command) {
    const cmdStr = Array.isArray(item.command) ? item.command.join(' ') : item.command || item.name || type;
    setSeatStatus(seat.id, 'RUNNING', `🛠️ Command: ${String(cmdStr).slice(0, 60)}`, {
      projectId,
      phase: 'TOOL',
    });
    emitLog(
      teamId,
      seat.id,
      taskId,
      'TOOL_CALL',
      `🛠️ ${String(cmdStr).slice(0, 180)}`,
      JSON.stringify(evt, null, 2),
      projectId
    );
  } else if (type === 'agent_message' || type === 'message' || item.text) {
    const text = String(item.text || item.content || '');
    if (text) {
      appendText(text);
      setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response (Codex)...`, {
        projectId,
        phase: 'RESPONSE',
      });
      const cleanTxt = text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
      if (cleanTxt) {
        emitLog(
          teamId,
          seat.id,
          taskId,
          'RESPONSE',
          `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
          cleanTxt,
          projectId
        );
      }
    }
  }
}

function extractRigActions(text) {
  const actions = [];
  const regex = /<rig-action>([\s\S]*?)<\/rig-action>/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].trim();
    try {
      actions.push(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON inside tag
    }
  }
  return actions;
}

function busError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function triggerLoopCircuitBreaker({
  team,
  projectId = '',
  leadSeat,
  taskId = '',
  hopCount,
  maxHops,
  originSeat = null,
  keepTaskCompleted = false,
}) {
  const now = nowIso();
  if (taskId && !keepTaskCompleted) {
    db.prepare(`UPDATE tasks SET status = 'BLOCKED_MANAGER', updated_at = ? WHERE id = ?`).run(
      now,
      taskId
    );
    broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId), projectId);
  }

  const questionId = uid('q');
  const questionText = `Automatic loop breaker: Task ${taskId || '(general)'} reached the maximum agent turn limit (${hopCount}/${maxHops} hops). Please review and provide guidance.`;
  const contextText = originSeat
    ? `Triggered on interaction involving ${originSeat.name} (${originSeat.id}).`
    : 'Triggered to prevent unbounded agent ping-pong.';

  db.prepare(
    `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'USER', 1, ?, ?, '[]', 'ESCALATED_TO_USER', ?)`
  ).run(
    questionId,
    team.id,
    projectId,
    taskId || '',
    originSeat?.id || leadSeat.id,
    questionText,
    contextText,
    now
  );

  const questionObj = getQuestionById(questionId);
  broadcast(team.id, 'QUESTION_UPDATED', questionObj, projectId);
  setSeatStatus(leadSeat.id, 'WAITING_USER', `🛑 Loop breaker (${hopCount}/${maxHops} hops)`, {
    projectId,
    phase: 'WAITING',
    force: true,
  });

  const msg = insertMessage({
    team_id: team.id,
    project_id: projectId,
    sender_type: 'SEAT',
    sender_seat_id: leadSeat.id,
    recipient_type: 'USER',
    message_type: 'ESCALATION',
    content: `🛑 **Loop Circuit Breaker Triggered:**\n${questionText}`,
    metadata: { question_id: questionId, task_id: taskId, hop_count: hopCount },
  });
  broadcast(team.id, 'NEW_MESSAGE', msg, projectId);

  emitLog(
    team.id,
    leadSeat.id,
    taskId,
    'BUS_ACTION',
    `🛑 Circuit breaker triggered at hop ${hopCount}/${maxHops} — escalated to User`,
    '',
    projectId
  );

  return {
    ok: true,
    circuit_breaker_triggered: true,
    hop_count: hopCount,
    max_hops: maxHops,
    question: questionObj,
  };
}

/**
 * Central handler for all Team-Bus orchestration actions (called via MCP, rig-bus CLI, or <rig-action> blocks)
 */
export async function processBusCommand(payload) {
  const { command, team_id, from_seat_id } = payload;
  let projectId = payload.project_id || '';
  if (!projectId && from_seat_id) {
    for (const t of activeTurns.values()) {
      if (t.seatId === from_seat_id) {
        projectId = t.projectId || '';
        break;
      }
    }
  }

  const team = getTeamById(team_id, projectId);
  if (!team) throw busError(404, `Team not found: ${team_id}`);

  const seats = getTeamSeats(team.id, projectId);
  const leadSeat = seats.find((s) => s.is_lead) || seats[0];

  if (command === 'status') {
    return {
      ok: true,
      team,
      seats,
      tasks: getTeamTasks(team.id, projectId),
      questions: getTeamQuestions(team.id, projectId),
    };
  }

  // Mutating commands must carry a valid from_seat_id belonging to this team (no silent Lead escalation!)
  if (!from_seat_id) {
    throw busError(403, `Missing from_seat_id for bus command: ${command}`);
  }
  const senderSeat = getSeatById(from_seat_id, projectId);
  if (!senderSeat || senderSeat.team_id !== team.id) {
    throw busError(403, `Invalid or foreign from_seat_id "${from_seat_id}" for team ${team.id}`);
  }

  // Record that a bus command executed during this active turn so turn completion
  // does not double-fire heuristic fallback actions or overwrite WAITING_* states.
  const activeTurn = activeTurns.get(turnKey(senderSeat.id, projectId));
  if (activeTurn) {
    activeTurn.busActionsExecuted += 1;
    activeTurn.lastBusCommand = command;
  }

  const appConfig = getAppConfig({ includeSecrets: false });
  const maxHops = Number(appConfig.failover?.max_task_hops) || 8;

  // 1. ASSIGN TASK (Lead Manager -> Worker Seat)
  if (command === 'assign-task' || command === 'assign_task') {
    if (!senderSeat.is_lead) {
      throw busError(403, 'Only the Team Manager (Lead) seat can assign tasks.');
    }
    const targetSeat = getSeatById(payload.to_seat_id, projectId);
    if (!targetSeat || targetSeat.team_id !== team.id) {
      throw busError(400, `Target seat not found in team ${team.id}: ${payload.to_seat_id}`);
    }
    if (targetSeat.id === senderSeat.id) {
      throw busError(400, 'Self-assignment is not allowed: Team Manager cannot assign a task to itself.');
    }

    const parentTask = payload.parent_task_id ? getTaskById(payload.parent_task_id) : null;
    const initialHop = parentTask ? (Number(parentTask.hop_count) || 0) + 1 : 0;
    if (initialHop >= maxHops) {
      return triggerLoopCircuitBreaker({
        team,
        projectId,
        leadSeat,
        taskId: parentTask.id,
        hopCount: initialHop,
        maxHops,
        originSeat: targetSeat,
      });
    }

    const taskId = uid('task');
    const now = nowIso();
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, parent_task_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, hop_count, review_of_task_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?)`
    ).run(
      taskId,
      team.id,
      projectId,
      payload.parent_task_id || null,
      targetSeat.id,
      senderSeat.id,
      payload.title || 'New Task',
      payload.description || '',
      payload.acceptance_criteria || '',
      initialHop,
      payload.review_of_task_id || '',
      now,
      now
    );

    const task = getTaskById(taskId);
    broadcast(team.id, 'TASK_UPDATED', task, projectId);

    const msg = insertMessage({
      team_id: team.id,
      project_id: projectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: targetSeat.id,
      message_type: 'TASK_ASSIGN',
      content: `📋 **Task Assigned (${targetSeat.name}):** ${task.title}\n\n${task.description}`,
      metadata: { task_id: taskId, to_seat_id: targetSeat.id },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, projectId);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `📋 Manager -> ${targetSeat.name} assigned task: "${task.title}"`,
      '',
      projectId
    );

    const askExample = JSON.stringify({
      command: 'ask-manager',
      task_id: task.id,
      question: '...',
      context: '...',
    });
    const reportExample = JSON.stringify({
      command: 'submit-report',
      task_id: task.id,
      summary: '...',
      changed_files: [],
    });

    // Automatically wake up the worker CLI seat to execute the task
    const workerPrompt = `# 📋 NEW TASK ASSIGNED TO YOU BY TEAM MANAGER (${senderSeat.name})
- **Task ID (\`task_id\`):** \`${task.id}\`
- **Title:** ${task.title}
- **Detailed Description:**
${task.description}
${task.acceptance_criteria ? `\n- **Acceptance Criteria:**\n${task.acceptance_criteria}` : ''}

Please begin working within your area of expertise.
- If anything is ambiguous or requires clarification, do not guess; ask your manager using \`<rig-action>${askExample}</rig-action>\`.
- When you complete the task, report back to your manager using \`<rig-action>${reportExample}</rig-action>\`.`;

    enqueueSeatTurn(targetSeat.id, workerPrompt, {
      projectId,
      taskId: task.id,
      actionLabel: `Task: ${task.title.slice(0, 45)}`,
    });

    return { ok: true, task };
  }

  // 2. ASK MANAGER (Worker Seat -> Lead Manager, or Ephemeral Sub-Agent -> Parent Seat)
  if (command === 'ask-manager' || command === 'ask_manager') {
    if (senderSeat.is_lead) {
      throw busError(403, 'Team Manager (Lead) cannot invoke ask-manager; use escalate-user instead.');
    }
    const questionId = uid('q');
    const now = nowIso();
    const taskId = payload.task_id || '';
    const existingTask = taskId ? getTaskById(taskId) : null;
    const effProjectId = projectId || existingTask?.project_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];
    const targetManagerSeat =
      (senderSeat.is_ephemeral && senderSeat.parent_seat_id
        ? getSeatById(senderSeat.parent_seat_id, effProjectId)
        : null) || leadSeat;

    let nextHop = 0;
    if (existingTask) {
      nextHop = (Number(existingTask.hop_count) || 0) + 1;
      db.prepare(`UPDATE tasks SET hop_count = ?, updated_at = ? WHERE id = ?`).run(
        nextHop,
        now,
        taskId
      );
      if (nextHop >= maxHops) {
        return triggerLoopCircuitBreaker({
          team,
          projectId: effProjectId,
          leadSeat,
          taskId,
          hopCount: nextHop,
          maxHops,
          originSeat: senderSeat,
        });
      }
    }

    db.prepare(
      `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'PENDING_MANAGER', ?)`
    ).run(
      questionId,
      team.id,
      effProjectId,
      taskId,
      senderSeat.id,
      targetManagerSeat.id,
      payload.question,
      payload.context || '',
      JSON.stringify(options),
      now
    );

    if (taskId) {
      db.prepare(`UPDATE tasks SET status = 'BLOCKED_MANAGER', updated_at = ? WHERE id = ?`).run(
        now,
        taskId
      );
      broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId), effProjectId);
    }

    setSeatStatus(
      senderSeat.id,
      'WAITING_MANAGER',
      `❓ Waiting for ${targetManagerSeat.name} (${questionId})`,
      {
        projectId: effProjectId,
        phase: 'WAITING',
      }
    );

    const questionObj = getQuestionById(questionId);
    broadcast(team.id, 'QUESTION_UPDATED', questionObj, effProjectId);

    const msg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: targetManagerSeat.id,
      message_type: 'QUESTION',
      content: `❓ **${senderSeat.name} asks ${targetManagerSeat.name}:**\n${payload.question}${
        payload.context ? `\n\n*Context:* ${payload.context}` : ''
      }`,
      metadata: { question_id: questionId, task_id: taskId },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, effProjectId);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `❓ ${senderSeat.name} asked ${targetManagerSeat.name}: "${payload.question.slice(0, 90)}"`,
      '',
      effProjectId
    );

    const answerExample = JSON.stringify({
      command: 'answer-agent',
      question_id: questionId,
      answer: 'Your clear technical answer and instructions...',
    });
    const escalateSection = targetManagerSeat.is_lead
      ? `\n2. **If this question requires a Product Owner (User) decision**, escalate it to the User:\n\`\`\`xml\n<rig-action>\n${JSON.stringify({
          command: 'escalate-user',
          question_id: questionId,
          question: payload.question,
          context: `${senderSeat.name} asks: ${payload.context || ''}`,
          options,
        })}\n</rig-action>\n\`\`\``
      : '';

    const managerPrompt = `# ❓ QUESTION FROM ${
      senderSeat.is_ephemeral ? 'SUB-AGENT' : 'WORKER AGENT'
    } (${senderSeat.name} - \`${senderSeat.id}\`)
- **Question ID (\`question_id\`):** \`${questionId}\`
- **Related Task ID (\`task_id\`):** \`${taskId || 'None'}\`
- **Asking Specialist:** ${senderSeat.name} (${senderSeat.role}, CLI: \`${senderSeat.cli}\`)
- **Question:** ${payload.question}
- **Technical Context:** ${payload.context || 'Not specified'}
${options.length ? `- **Suggested Options:** ${options.join(' | ')}` : ''}

## Make a Decision:
1. **Reply directly to the agent:**
\`\`\`xml
<rig-action>
${answerExample}
</rig-action>
\`\`\`${escalateSection}`;

    enqueueSeatTurn(targetManagerSeat.id, managerPrompt, {
      projectId: effProjectId,
      taskId,
      actionLabel: `Evaluating question from ${senderSeat.name}`,
    });

    return { ok: true, question: questionObj };
  }

  // 3. ANSWER AGENT (Lead Manager -> Worker Seat, or Parent Seat -> Ephemeral Sub-Agent)
  if (command === 'answer-agent' || command === 'answer_agent') {
    const q = getQuestionById(payload.question_id);
    if (!q) throw busError(404, `Question not found: ${payload.question_id}`);
    if (!senderSeat.is_lead && q.to_seat_id !== senderSeat.id) {
      throw busError(
        403,
        'Only the Team Manager (Lead) seat or supervising parent seat can answer agent questions.'
      );
    }
    const effProjectId = projectId || q.project_id || '';

    const now = nowIso();
    db.prepare(
      `UPDATE questions SET manager_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ?`
    ).run(payload.answer, now, q.id);

    let hitBreaker = false;
    if (q.task_id) {
      const existingTask = getTaskById(q.task_id);
      if (existingTask) {
        const nextHop = (Number(existingTask.hop_count) || 0) + 1;
        db.prepare(`UPDATE tasks SET hop_count = ?, status = 'IN_PROGRESS', updated_at = ? WHERE id = ?`).run(
          nextHop,
          now,
          q.task_id
        );
        broadcast(team.id, 'TASK_UPDATED', getTaskById(q.task_id), effProjectId);
        if (nextHop >= maxHops) {
          hitBreaker = nextHop;
        }
      }
    }

    const updatedQ = getQuestionById(q.id);
    broadcast(team.id, 'QUESTION_UPDATED', updatedQ, effProjectId);

    const workerSeat = getSeatById(q.from_seat_id, effProjectId);
    const msg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: q.from_seat_id,
      message_type: 'ANSWER',
      content: `💡 **${senderSeat.name} -> ${workerSeat?.name || q.from_seat_id} Reply:**\n${payload.answer}`,
      metadata: { question_id: q.id, task_id: q.task_id },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, effProjectId);

    emitLog(
      team.id,
      senderSeat.id,
      q.task_id,
      'BUS_ACTION',
      `💡 ${senderSeat.name} answered ${workerSeat?.name || q.from_seat_id}'s question`,
      '',
      effProjectId
    );

    if (hitBreaker) {
      return triggerLoopCircuitBreaker({
        team,
        projectId: effProjectId,
        leadSeat,
        taskId: q.task_id,
        hopCount: hitBreaker,
        maxHops,
        originSeat: workerSeat,
      });
    }

    if (workerSeat) {
      const resumeReportExample = JSON.stringify({
        command: 'submit-report',
        task_id: q.task_id,
        summary: '...',
      });
      const resumePrompt = `# 💡 ${senderSeat.name.toUpperCase()} REPLIED TO YOUR QUESTION
- **Question ID:** \`${q.id}\`
- **Your Question:** ${q.question_text}
- **Reply & Instructions:**
${payload.answer}

Please continue working on your task (\`${q.task_id}\`) accordingly and report back when finished using \`<rig-action>${resumeReportExample}</rig-action>\`.`;

      enqueueSeatTurn(workerSeat.id, resumePrompt, {
        projectId: effProjectId,
        taskId: q.task_id,
        actionLabel: `Resuming with ${senderSeat.name} reply`,
      });
    }

    return { ok: true, question: updatedQ };
  }

  // 4. ESCALATE TO USER (Lead Manager -> User)
  if (command === 'escalate-user' || command === 'escalate_to_user') {
    if (!senderSeat.is_lead) {
      throw busError(403, 'Only the Team Manager (Lead) seat can escalate questions to the User.');
    }
    const now = nowIso();
    let qId = payload.question_id;
    const existingQ = qId ? getQuestionById(qId) : null;
    const effProjectId = projectId || existingQ?.project_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];

    if (existingQ) {
      db.prepare(
        `UPDATE questions SET escalated_to_user = 1, question_text = ?, context_text = ?, options_json = ?, status = 'ESCALATED_TO_USER' WHERE id = ?`
      ).run(
        payload.question,
        payload.context || '',
        JSON.stringify(options),
        qId
      );
    } else {
      qId = uid('q');
      db.prepare(
        `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'USER', 1, ?, ?, ?, 'ESCALATED_TO_USER', ?)`
      ).run(
        qId,
        team.id,
        effProjectId,
        payload.task_id || '',
        leadSeat.id,
        payload.question,
        payload.context || '',
        JSON.stringify(options),
        now
      );
    }

    const updatedQ = getQuestionById(qId);
    broadcast(team.id, 'QUESTION_UPDATED', updatedQ, effProjectId);
    setSeatStatus(leadSeat.id, 'WAITING_USER', `🔔 Waiting for User reply (${qId})`, {
      projectId: effProjectId,
      phase: 'WAITING',
    });

    const msg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: leadSeat.id,
      recipient_type: 'USER',
      message_type: 'ESCALATION',
      content: `🔔 **Team Manager asks You:**\n${payload.question}${
        payload.context ? `\n\n*Context:* ${payload.context}` : ''
      }`,
      metadata: { question_id: qId, options },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, effProjectId);

    emitLog(
      team.id,
      leadSeat.id,
      updatedQ.task_id,
      'BUS_ACTION',
      `🔔 Manager escalated question to User: "${payload.question.slice(0, 90)}"`,
      '',
      effProjectId
    );

    return { ok: true, question: updatedQ };
  }

  // 5. SUBMIT REPORT (Worker Seat -> Lead Manager, or Ephemeral Sub-Agent -> Parent Seat)
  if (command === 'submit-report' || command === 'submit_report') {
    if (senderSeat.is_lead) {
      throw busError(403, 'Team Manager (Lead) cannot submit worker completion reports.');
    }
    const now = nowIso();
    const taskId = payload.task_id || '';
    const existingTask = taskId ? getTaskById(taskId) : null;
    const effProjectId = projectId || existingTask?.project_id || '';
    const changedFiles = Array.isArray(payload.changed_files)
      ? payload.changed_files
      : await getGitStatusSummaryAsync(senderSeat.worktree_path);

    const reportTargetSeat =
      (senderSeat.is_ephemeral && senderSeat.parent_seat_id
        ? getSeatById(senderSeat.parent_seat_id, effProjectId)
        : null) || leadSeat;

    let hitBreaker = 0;
    if (existingTask) {
      const nextHop = (Number(existingTask.hop_count) || 0) + 1;
      db.prepare(
        `UPDATE tasks SET status = 'COMPLETED', hop_count = ?, report_summary = ?, changed_files = ?, updated_at = ? WHERE id = ?`
      ).run(nextHop, payload.summary || '', JSON.stringify(changedFiles), now, taskId);
      broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId), effProjectId);
      if (nextHop >= maxHops) {
        hitBreaker = nextHop;
      }
    }

    if (senderSeat.is_ephemeral) {
      const closedSub = closeEphemeralSeat(
        senderSeat.id,
        effProjectId,
        '✅ Completed & reported (closed)'
      );
      if (closedSub) {
        broadcast(team.id, 'SEAT_UPDATED', { ...closedSub, project_id: effProjectId }, effProjectId);
      }
    } else {
      setSeatStatus(senderSeat.id, 'IDLE', '✅ Task completed and reported', {
        projectId: effProjectId,
        phase: 'REPORT',
        force: true,
      });
    }

    const msg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: reportTargetSeat.id,
      message_type: 'REPORT',
      content: `✅ **${senderSeat.name} Submitted Report:**\n${payload.summary}`,
      metadata: {
        task_id: taskId,
        changed_files: changedFiles,
        ephemeral_closed: Boolean(senderSeat.is_ephemeral),
      },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, effProjectId);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `✅ ${senderSeat.name} submitted completion report to ${reportTargetSeat.name}`,
      '',
      effProjectId
    );

    if (hitBreaker) {
      return triggerLoopCircuitBreaker({
        team,
        projectId: effProjectId,
        leadSeat,
        taskId,
        hopCount: hitBreaker,
        maxHops,
        originSeat: senderSeat,
        keepTaskCompleted: true,
      });
    }

    // Notify Parent Seat (for ephemeral sub-agent) or Lead Manager (for worker seat)
    const taskObj = taskId ? getTaskById(taskId) : null;
    const workerBranch = team.use_worktrees && !senderSeat.is_ephemeral ? `rig/${team.id}/${senderSeat.id}` : 'HEAD';
    const reviewPrompt = senderSeat.is_ephemeral
      ? `# ✅ SUB-AGENT (${senderSeat.name} - \`${senderSeat.id}\`) COMPLETED SUBTASK
- **Task ID:** \`${taskId || 'Subtask'}\`
- **Subtask Title:** ${taskObj?.title || 'Focused Subtask'}
- **Modified Files:** ${changedFiles.length ? changedFiles.join(', ') : 'None / Not specified'}
- **Sub-Agent Report:**
${payload.summary}

This temporary sub-agent has automatically closed. Incorporate these findings into your ongoing work.`
      : `# ✅ WORKER AGENT (${senderSeat.name} - \`${senderSeat.id}\`) SUBMITTED A COMPLETION REPORT
- **Task ID:** \`${taskId || 'General'}\`
- **Task Title:** ${taskObj?.title || 'Not specified'}
- **Specialist:** ${senderSeat.name} (${senderSeat.role}, CLI: \`${senderSeat.cli}\`)
- **Worktree / Branch:** \`${senderSeat.worktree_path}\` (\`${workerBranch}\`)
- **Modified Files:** ${changedFiles.length ? changedFiles.join(', ') : 'None / Not specified'}
- **Report Summary:**
${payload.summary}

## Next Steps:
1. If work was done in an isolated worktree branch (\`${workerBranch}\`), review changes (\`git diff HEAD..${workerBranch}\`) and merge verified work when ready.
2. If there is a follow-up or dependent task for another specialist seat (e.g., Frontend, Backend, or QA/Review), assign it via \`<rig-action>{"command":"assign-task",...}</rig-action>\`.
3. If all tasks for the user's goal are complete, provide a clear final summary to the User (Product Owner).`;

    if (!reportTargetSeat.is_ephemeral || !reportTargetSeat.closed_at) {
      enqueueSeatTurn(reportTargetSeat.id, reviewPrompt, {
        projectId: effProjectId,
        taskId,
        actionLabel: `Reviewing report from ${senderSeat.name}`,
      });
    }

    return { ok: true, reported_to: reportTargetSeat.id };
  }

  // 6. SPAWN EPHEMERAL SUB-AGENT (Lead or Worker Seat -> Temporary Child Seat)
  if (command === 'spawn-subagent' || command === 'spawn_subagent') {
    const senderDepth = senderSeat.is_lead ? 1 : Math.max(1, Number(senderSeat.depth) || 1);
    if (senderDepth >= MAX_SUBAGENT_DEPTH) {
      throw busError(
        400,
        `Maximum sub-agent depth (${MAX_SUBAGENT_DEPTH}) reached; cannot spawn deeper sub-agents from ${senderSeat.name}.`
      );
    }

    const activeChildCount = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM seats
         WHERE team_id = ?
           AND parent_seat_id = ?
           AND COALESCE(is_ephemeral, 0) = 1
           AND COALESCE(ephemeral_project_id, '') = ?
           AND COALESCE(closed_at, '') = ''`
      )
      .get(team.id, senderSeat.id, projectId || '')?.cnt || 0;

    if (activeChildCount >= MAX_ACTIVE_SUBAGENTS_PER_PARENT) {
      throw busError(
        400,
        `Active sub-agent limit (${MAX_ACTIVE_SUBAGENTS_PER_PARENT}) reached for ${senderSeat.name}.`
      );
    }

    const requestedCli = String(payload.cli || senderSeat.cli || 'agy').toLowerCase();
    const subCli = SUPPORTED_PROVIDERS.includes(requestedCli) ? requestedCli : senderSeat.cli;
    const subModel =
      String(payload.model || '').trim() ||
      (subCli === senderSeat.cli ? senderSeat.model || defaultModelForCli(subCli) : defaultModelForCli(subCli));

    const parentTask = payload.task_id ? getTaskById(payload.task_id) : null;
    const effProjectId = projectId || parentTask?.project_id || '';
    const subSeat = createEphemeralSubagentSeat({
      teamId: team.id,
      projectId: effProjectId,
      parentSeat: senderSeat,
      name: String(payload.name || `Sub-Agent (${senderSeat.name.split('(')[0].trim()})`).slice(0, 80),
      role: String(payload.role || 'Focused Task Sub-Agent').slice(0, 160),
      cli: subCli,
      model: subModel,
      systemPrompt: String(payload.system_prompt || ''),
    });

    const subTaskId = uid('task');
    const now = nowIso();
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, parent_task_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, hop_count, review_of_task_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', 'IN_PROGRESS', ?, ?)`
    ).run(
      subTaskId,
      team.id,
      effProjectId,
      payload.task_id || null,
      subSeat.id,
      senderSeat.id,
      payload.title || 'Sub-Agent Subtask',
      payload.description || '',
      payload.acceptance_criteria || '',
      now,
      now
    );

    const subTask = getTaskById(subTaskId);
    broadcast(team.id, 'SEAT_ADDED', { ...subSeat, project_id: effProjectId }, effProjectId);
    broadcast(team.id, 'TASK_UPDATED', subTask, effProjectId);

    const assignMsg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: subSeat.id,
      message_type: 'TASK_ASSIGN',
      content: `🔹 **Sub-Agent Spawned (${subSeat.name}):** ${subTask.title}\n\n${subTask.description}`,
      metadata: { task_id: subTaskId, parent_seat_id: senderSeat.id, is_ephemeral: true },
    });
    broadcast(team.id, 'NEW_MESSAGE', assignMsg, effProjectId);

    emitLog(
      team.id,
      senderSeat.id,
      subTaskId,
      'BUS_ACTION',
      `🔹 ${senderSeat.name} spawned sub-agent ${subSeat.name} (${subSeat.id}): "${subTask.title}"`,
      '',
      effProjectId
    );

    const reportExample = JSON.stringify({
      command: 'submit-report',
      task_id: subTask.id,
      summary: '...',
      changed_files: [],
    });
    const subPrompt = `# 🔹 NEW SUBTASK FROM YOUR PARENT AGENT (${senderSeat.name})
- **Subtask ID (\`task_id\`):** \`${subTask.id}\`
- **Title:** ${subTask.title}
- **Instructions:**
${subTask.description}
${subTask.acceptance_criteria ? `\n- **Acceptance Criteria:**\n${subTask.acceptance_criteria}` : ''}

When done, submit your findings via \`<rig-action>${reportExample}</rig-action>\`.`;

    enqueueSeatTurn(subSeat.id, subPrompt, {
      projectId: effProjectId,
      taskId: subTask.id,
      actionLabel: `Subtask: ${subTask.title.slice(0, 40)}`,
    });

    return { ok: true, seat: subSeat, task: subTask };
  }

  throw busError(400, `Unknown bus command: ${command}`);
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
