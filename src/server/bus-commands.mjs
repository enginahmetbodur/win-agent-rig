/**
 * Team-Bus command handling (processBusCommand) and the loop circuit breaker.
 * Imports orchestrator.mjs (circular): nothing here may run at module evaluation time.
 */

import { logEvent } from './logger.mjs';
import {
  db,
  uid,
  nowIso,
  SUPPORTED_PROVIDERS,
  defaultModelForCli,
  getAppConfig,
  getTeamById,
  getTeamSeats,
  getSeatById,
  createEphemeralSubagentSeat,
  closeEphemeralSeat,
  getTaskById,
  getTeamTasks,
  getQuestionById,
  getTeamQuestions,
  insertMessage,
  appendSeatPendingFyiNotice,
} from './db.mjs';
import {
  getGitStatusSummaryAsync,
} from './workspace.mjs';
import {
  turnKey,
  activeTurns,
  broadcast,
  emitLog,
  setSeatStatus,
  getTeamHalt,
} from './runtime.mjs';
import {
  enqueueSeatTurn,
  MAX_SUBAGENT_DEPTH,
  MAX_ACTIVE_SUBAGENTS_PER_PARENT,
} from './orchestrator.mjs';

export function busError(statusCode, message, code = '') {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

const SEAT_IDENTITY_MISMATCH = 'seat_identity_mismatch';
const TEAM_HALTED = 'team_halted';
const TASK_NOT_YOURS = 'task_not_yours';
const SPAWN_NOT_ALLOWED = 'spawn_not_allowed';
const INVALID_PAYLOAD = 'invalid_payload';
const BUS_COMMAND_FAILED = 'bus_command_failed';

function isPresent(value) {
  return value !== undefined && value !== null && value !== '';
}

/** Rejects a command whose required text field is missing, before anything is written. */
function requireText(payload, field, command) {
  if (typeof payload[field] !== 'string' || !payload[field].trim()) {
    throw busError(400, `${command} requires a non-empty "${field}"`, INVALID_PAYLOAD);
  }
}

/**
 * A seat may spawn only when its own can_spawn_subagents flag and that of every ancestor
 * (parent_seat_id chain, at most MAX_SUBAGENT_DEPTH long) are true. The ancestor walk keeps a
 * sub-agent from spawning after its parent lost the right.
 */
function seatMaySpawn(seat) {
  const seen = new Set();
  let current = seat;
  while (current && !seen.has(current.id)) {
    if (current.can_spawn_subagents === false) return false;
    seen.add(current.id);
    current = current.parent_seat_id ? getSeatById(current.parent_seat_id) : null;
  }
  return true;
}

/** Queues a follow-up turn without awaiting it; a failure is logged, never left unhandled. */
function queueTurn(teamId, seatId, prompt, meta) {
  const logFailure = (err) => {
    try {
      const message = `Error queueing turn: ${err?.message || err}`;
      emitLog(teamId, seatId, meta.taskId || '', 'STDERR', message.slice(0, 300), err?.stack || '', meta.projectId || '');
    } catch {}
  };
  try {
    const pending = enqueueSeatTurn(seatId, prompt, meta);
    if (pending && typeof pending.catch === 'function') pending.catch(logFailure);
  } catch (err) {
    logFailure(err);
  }
}

/**
 * Seat principal (seat bus token): team_id / from_seat_id / project_id come from the principal.
 * A body value that is present and different is rejected, never silently replaced.
 * Any other principal (UI token) or none (internal callers) keeps the payload as sent.
 */
function applySeatPrincipal(payload, principal) {
  if (principal?.kind !== 'seat') return payload;
  const identity = {
    team_id: String(principal.teamId || ''),
    from_seat_id: String(principal.seatId || ''),
    project_id: String(principal.projectId || ''),
  };
  for (const [field, expected] of Object.entries(identity)) {
    const sent = payload?.[field];
    if (isPresent(sent) && String(sent) !== expected) {
      throw busError(403, `Seat token identity mismatch on ${field}`, SEAT_IDENTITY_MISMATCH);
    }
  }
  return { ...payload, ...identity };
}

/**
 * Seat principal: every task / question the command references must belong to the principal's team,
 * and to the principal's project when the row has one. Unknown ids are left to the command handler.
 */
function assertSeatOwnsReferences(payload, principal) {
  if (principal?.kind !== 'seat') return;
  const teamId = String(principal.teamId || '');
  const projectId = String(principal.projectId || '');
  const owned = (row) => row.team_id === teamId && (!row.project_id || row.project_id === projectId);

  for (const field of ['task_id', 'parent_task_id', 'review_of_task_id']) {
    if (!isPresent(payload[field])) continue;
    const task = getTaskById(String(payload[field]));
    if (task && !owned(task)) {
      throw busError(403, `Task ${payload[field]} does not belong to this seat's team`, SEAT_IDENTITY_MISMATCH);
    }
  }
  for (const field of ['question_id', 'forward_question_id']) {
    if (!isPresent(payload[field])) continue;
    const question = getQuestionById(String(payload[field]));
    if (question && !owned(question)) {
      throw busError(
        403,
        `Question ${payload[field]} does not belong to this seat's team`,
        SEAT_IDENTITY_MISMATCH
      );
    }
  }
}

const DIRECT_QUESTION_OPEN = 'direct_question_open';
const QUESTION_ALREADY_ANSWERED = 'question_already_answered';
export const QUESTION_NOT_OPEN = 'question_not_open';
const ALREADY_FORWARDED = 'already_forwarded';

const NO_SEARCH_SENTENCE =
  'Everything you need is in this message; do not search files or databases for your task.';

/**
 * The "Your task" block of a resume prompt, so a seat without a session still knows its task.
 * Returns '' when there is no such task row.
 */
export function taskContextBlock(taskId) {
  const task = taskId ? getTaskById(taskId) : null;
  if (!task) return '';
  const cut = (text, max) => {
    const s = String(text || '').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  };
  const description = cut(task.description, 2000);
  const criteria = cut(task.acceptance_criteria, 800);
  return [
    '## Your task',
    `- **Task ID:** \`${task.id}\``,
    task.title ? `- **Title:** ${task.title}` : '',
    description ? `- **Description:**\n${description}` : '',
    criteria ? `- **Acceptance criteria:**\n${criteria}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const OPEN_TASKS_SQL = `('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`;

/**
 * The task id a seat-originated command may use for the caller's OWN work. A task assigned to the
 * caller is kept. A sub-agent that named another task (typically its parent's) gets the task
 * assigned to it; a non-lead seat with exactly one open task gets that one (both logged as
 * "task id corrected"). Otherwise: no open task -> '' for questions, 403 `task_not_yours` for
 * reports and spawns; several open tasks -> 403 listing them. The lead and an empty id pass through.
 */
function resolveOwnTaskId(callerSeat, givenTaskId, projectId, command, teamId) {
  const given = String(givenTaskId || '');
  if (!given || !callerSeat || callerSeat.is_lead) return given;
  const given_task = getTaskById(given);
  if (given_task && given_task.assigned_seat_id === callerSeat.id) return given;
  const corrected = (own) => {
    try {
      emitLog(
        teamId,
        callerSeat.id,
        own,
        'BUS_ACTION',
        `task id corrected: ${given} -> ${own}`,
        '',
        projectId || ''
      );
    } catch {}
    return own;
  };
  if (callerSeat.is_ephemeral) {
    const own = db
      .prepare(
        `SELECT id FROM tasks WHERE assigned_seat_id = ? ORDER BY (status IN ${OPEN_TASKS_SQL}) DESC, created_at DESC, rowid DESC LIMIT 1`
      )
      .get(callerSeat.id);
    if (own) return corrected(own.id);
  }
  const open = db
    .prepare(`SELECT id FROM tasks WHERE assigned_seat_id = ? AND status IN ${OPEN_TASKS_SQL} ORDER BY rowid`)
    .all(callerSeat.id);
  if (open.length === 1) return corrected(open[0].id);
  if (open.length === 0) {
    if (command === 'ask-manager' || command === 'ask-user') return '';
    throw busError(403, `Task ${given} is not assigned to you.`, TASK_NOT_YOURS);
  }
  throw busError(
    403,
    `Task ${given} is not assigned to you. Your open tasks: ${open.map((t) => t.id).join(', ')}.`,
    TASK_NOT_YOURS
  );
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
const MAX_QUESTION_CHARS = 4000;

/** Strips control characters (tab, LF and CR stay); `max` cuts the text and appends an ellipsis. */
export function sanitizeBusText(value, max = 0) {
  if (typeof value !== 'string') return value;
  const clean = value.replace(CONTROL_CHARS_RE, '');
  if (!max || clean.length <= max) return clean;
  // Cut on a code-point boundary: never leave half of a surrogate pair at the cap.
  let end = max;
  const last = clean.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${clean.slice(0, end)}…`;
}

/** A copy of the payload with control characters removed from the free-text fields. */
function sanitizePayloadText(payload) {
  const out = { ...payload };
  for (const field of ['question', 'context']) {
    if (field in out) out[field] = sanitizeBusText(out[field], MAX_QUESTION_CHARS);
  }
  for (const field of ['answer', 'summary']) {
    if (field in out) out[field] = sanitizeBusText(out[field]);
  }
  return out;
}

/** One line, at most `max` characters, for FYI notices. */
function clip(text, max = 200) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * The seats above `seat`: its open parent chain (sub-agents nest) and the lead, without duplicates
 * and never the seat itself.
 */
function supervisorSeatsOf(seat, projectId, leadSeat) {
  const out = [];
  const seen = new Set([seat.id]);
  let current = seat.parent_seat_id ? getSeatById(seat.parent_seat_id, projectId) : null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (!(current.is_ephemeral && current.closed_at)) out.push(current);
    current = current.parent_seat_id ? getSeatById(current.parent_seat_id, projectId) : null;
  }
  if (leadSeat && !seen.has(leadSeat.id)) out.push(leadSeat);
  return out;
}

/** Stores one FYI line for the next turn of every supervisor of `asker` (no turn is enqueued). */
function notifySupervisors(asker, projectId, leadSeat, line, extraSeatIds = []) {
  const ids = supervisorSeatsOf(asker, projectId, leadSeat).map((s) => s.id);
  for (const id of extraSeatIds) {
    if (id && id !== asker.id && !ids.includes(id)) ids.push(id);
  }
  for (const id of ids) appendSeatPendingFyiNotice(id, line, projectId);
  return ids;
}

/** [q, origin of q, origin of that, ...]: the questions a forwarded question answers at once. */
function questionChain(q) {
  const chain = [q];
  const seen = new Set([q.id]);
  let current = q;
  while (current.origin_question_id && !seen.has(current.origin_question_id)) {
    const origin = getQuestionById(current.origin_question_id);
    if (!origin) break;
    chain.push(origin);
    seen.add(origin.id);
    current = origin;
  }
  return chain;
}

/**
 * Where the user's answer to `q` goes. Returns { chain, asker } when it goes straight to a seat
 * other than the lead: a direct (ask-user) question, an agent question the lead escalated (its
 * to_seat_id is still a seat), or a forwarded question (the asker is the first question's asker).
 * Returns null when the lead handles the answer as before: the lead's own questions and the loop
 * breaker's (to_seat_id 'USER'), or when the asker is gone or a closed sub-agent.
 */
export function userAnswerDeliveryTarget(q, leadSeat) {
  if (!q) return null;
  const chain = questionChain(q);
  const first = chain[chain.length - 1];
  const projectId = q.project_id || '';
  const asker = getSeatById(first.from_seat_id, projectId);
  if (!asker || asker.team_id !== q.team_id) return null;
  if (asker.is_lead || asker.id === leadSeat?.id) return null;
  if (asker.is_ephemeral && asker.closed_at) return null;
  const escalatedAgentQuestion = Boolean(q.to_seat_id) && q.to_seat_id !== 'USER';
  if (!q.direct_to_user && chain.length === 1 && !escalatedAgentQuestion) return null;
  return { chain, asker };
}

/**
 * Lead fallback for a forwarded question whose original asker is gone or a closed sub-agent: the
 * origin questions of the chain are closed with the user's answer, every forwarding seat returns
 * to Ready (as in deliverUserAnswerToAsker) and gets an FYI line saying the asker is gone.
 */
export function releaseForwardedChainOnFallback({ q, team, leadSeat, userAnswer }) {
  const chain = questionChain(q);
  if (chain.length < 2) return [];
  const projectId = q.project_id || '';
  const now = nowIso();
  for (const item of chain.slice(1)) {
    db.prepare(
      `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER')`
    ).run(userAnswer, now, item.id);
    broadcast(team.id, 'QUESTION_UPDATED', getQuestionById(item.id), projectId);
  }
  const first = chain[chain.length - 1];
  const asker = getSeatById(first.from_seat_id, projectId);
  const askerName = asker?.name || first.from_seat_id;
  const forwardingSeatIds = [...new Set(chain.slice(0, -1).map((item) => item.from_seat_id))].filter(
    (id) => id && id !== leadSeat?.id
  );
  for (const seatId of forwardingSeatIds) {
    const seat = getSeatById(seatId, projectId);
    if (!seat) continue;
    releaseWaitingSeat(seat, projectId, leadSeat);
    appendSeatPendingFyiNotice(
      seatId,
      `FYI: the product owner answered the question you forwarded (${q.id}): "${clip(userAnswer)}", but ${askerName} is gone, so the answer went to the lead instead.`,
      projectId
    );
  }
  return forwardingSeatIds;
}

/**
 * Cancels every open question that `seatId` ASKED (the seat was stopped, removed or closed, so
 * nobody can use the answer): status CANCELLED, QUESTION_UPDATED broadcast as the team-level stop
 * does, and the lead / the addressed seat go back to Ready when they waited only on these. Works
 * from the question rows alone (the seat row may already be gone). With an empty `projectId` the
 * seat's questions of every project are covered. Returns [{ id, team_id, project_id }]; the caller
 * schedules the mission checks. Never used on server shutdown (shutdown keeps questions).
 */
export function cancelOpenQuestionsAskedBy(seatId, projectId = '') {
  if (!seatId) return [];
  const open = `('PENDING_MANAGER', 'ESCALATED_TO_USER')`;
  const rows = projectId
    ? db
        .prepare(
          `SELECT id, team_id, project_id, to_seat_id FROM questions WHERE from_seat_id = ? AND COALESCE(project_id, '') = ? AND status IN ${open}`
        )
        .all(seatId, projectId)
    : db
        .prepare(`SELECT id, team_id, project_id, to_seat_id FROM questions WHERE from_seat_id = ? AND status IN ${open}`)
        .all(seatId);
  const cancelled = [];
  const now = nowIso();
  for (const r of rows) {
    const res = db
      .prepare(`UPDATE questions SET status = 'CANCELLED', answered_at = ? WHERE id = ? AND status IN ${open}`)
      .run(now, r.id);
    if (res.changes === 0) continue;
    cancelled.push(r);
    broadcast(r.team_id, 'QUESTION_UPDATED', getQuestionById(r.id), r.project_id || '');
  }
  for (const r of cancelled) {
    const pId = r.project_id || '';
    const seats = getTeamSeats(r.team_id, pId);
    const leadSeat = seats.find((s) => s.is_lead) || seats[0];
    if (leadSeat) releaseWaitingSeat(leadSeat, pId, leadSeat);
    const addressed = r.to_seat_id && r.to_seat_id !== 'USER' ? getSeatById(r.to_seat_id, pId) : null;
    if (addressed && addressed.id !== seatId) releaseWaitingSeat(addressed, pId, leadSeat);
  }
  return cancelled;
}

/** Puts a seat that waited on a question back to Ready once nothing it waits on is open. */
function releaseWaitingSeat(seat, projectId, leadSeat) {
  const current = getSeatById(seat.id, projectId);
  if (!current || !['WAITING_MANAGER', 'WAITING_USER'].includes(current.status)) return;
  const stillWaiting = current.id === leadSeat?.id
    ? db
        .prepare(
          `SELECT 1 FROM questions WHERE team_id = ? AND COALESCE(project_id, '') = ? AND status = 'ESCALATED_TO_USER'
             AND (COALESCE(direct_to_user, 0) = 0 OR from_seat_id = ?) LIMIT 1`
        )
        .get(current.team_id, projectId, current.id)
    : db
        .prepare(
          `SELECT 1 FROM questions WHERE team_id = ? AND COALESCE(project_id, '') = ? AND from_seat_id = ?
             AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER') LIMIT 1`
        )
        .get(current.team_id, projectId, current.id);
  if (stillWaiting) return;
  setSeatStatus(current.id, 'IDLE', 'Ready (Idle)', { projectId, phase: 'IDLE', force: true });
}

/**
 * Delivers the user's answer verbatim to the seat that asked (see userAnswerDeliveryTarget): marks
 * every question of the chain ANSWERED, unblocks their tasks, resumes the asker with one turn
 * (held while paused, like any turn), returns forwarding seats and a waiting lead to Ready, and
 * leaves one FYI line for each supervisor's next turn. No lead turn is started. Returns the answered
 * question plus `delivered` (false when the asker's own question was already closed: nothing was
 * delivered or resumed).
 */
export function deliverUserAnswerToAsker({ q, chain, asker, team, leadSeat, userAnswer }) {
  const projectId = q.project_id || '';
  const now = nowIso();
  const askerQuestion = chain[chain.length - 1];
  // `q` itself was claimed atomically by the caller (handleUserQuestionAnswer). Every other chain
  // item is closed only while it is still open: one the lead already answered with answer-agent, or
  // that was cancelled, is left alone.
  let askerQuestionClosedNow = true;
  for (const item of chain) {
    const closedNow =
      item.id === q.id ||
      db
        .prepare(
          `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER')`
        )
        .run(userAnswer, now, item.id).changes > 0;
    if (item.id === askerQuestion.id) askerQuestionClosedNow = closedNow;
    if (!closedNow) continue;
    broadcast(team.id, 'QUESTION_UPDATED', getQuestionById(item.id), projectId);
    const task = item.task_id ? getTaskById(item.task_id) : null;
    if (task && task.status === 'BLOCKED_MANAGER') {
      db.prepare(`UPDATE tasks SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?`).run(now, task.id);
      broadcast(team.id, 'TASK_UPDATED', getTaskById(task.id), projectId);
    }
  }
  const taskId = askerQuestion.task_id || q.task_id || '';

  const forwardingSeatIdsEarly = chain.slice(0, -1).map((item) => item.from_seat_id);
  if (!askerQuestionClosedNow) {
    // The asker's own question was already closed (answered by the lead, or cancelled): the user's
    // answer must not resume it a second time. The forwarding seats are freed and told.
    for (const seatId of forwardingSeatIdsEarly) {
      const seat = getSeatById(seatId, projectId);
      if (seat) releaseWaitingSeat(seat, projectId, leadSeat);
    }
    if (leadSeat) releaseWaitingSeat(leadSeat, projectId, leadSeat);
    notifySupervisors(
      asker,
      projectId,
      leadSeat,
      `FYI: the product owner answered "${clip(q.question_text)}" (${q.id}): "${clip(userAnswer)}". ${asker.name}'s original question (${askerQuestion.id}) was already closed, so nothing was delivered to ${asker.name}.`,
      forwardingSeatIdsEarly
    );
    emitLog(
      team.id,
      asker.id,
      taskId,
      'BUS_ACTION',
      `👤 User answer to ${q.id} not delivered to ${asker.name}: ${askerQuestion.id} was already closed`,
      '',
      projectId
    );
    return { ...getQuestionById(q.id), delivered: false };
  }

  const msg = insertMessage({
    team_id: team.id,
    project_id: projectId,
    sender_type: 'USER',
    recipient_type: 'SEAT',
    recipient_seat_id: asker.id,
    message_type: 'ANSWER',
    content: `👤 **User Answer (${q.id}) → ${asker.name}:**\n${userAnswer}`,
    metadata: { question_id: q.id, task_id: taskId, delivered_to_seat_id: asker.id },
  });
  broadcast(team.id, 'NEW_MESSAGE', msg, projectId);

  const forwardingSeatIds = chain.slice(0, -1).map((item) => item.from_seat_id);
  for (const seatId of forwardingSeatIds) {
    const seat = getSeatById(seatId, projectId);
    if (seat) releaseWaitingSeat(seat, projectId, leadSeat);
  }
  if (leadSeat) releaseWaitingSeat(leadSeat, projectId, leadSeat);

  notifySupervisors(
    asker,
    projectId,
    leadSeat,
    `FYI: ${asker.name} asked the product owner "${clip(q.question_text)}" (${q.id}). Answer: "${clip(
      userAnswer
    )}". The answer was already delivered to ${asker.name}; do not forward it.`,
    forwardingSeatIds
  );

  emitLog(
    team.id,
    asker.id,
    taskId,
    'BUS_ACTION',
    `👤 User answer to ${q.id} delivered to ${asker.name}`,
    '',
    projectId
  );

  const reportExample = JSON.stringify({ command: 'submit-report', task_id: taskId, summary: '...' });
  const questionContext = String(askerQuestion.context_text || '').trim();
  const taskBlock = taskContextBlock(taskId);
  const resumePrompt = `# 👤 THE PRODUCT OWNER (USER) ANSWERED YOUR QUESTION
- **Question ID:** \`${askerQuestion.id}\`
- **Your Question:** ${askerQuestion.question_text}${
    questionContext ? `\n- **Context you gave:** ${questionContext.length > 600 ? `${questionContext.slice(0, 600)}…` : questionContext}` : ''
  }
- **The Product Owner's Answer (verbatim):**
${userAnswer}
${taskBlock ? `\n${taskBlock}\n` : ''}
Continue your task${taskId ? ` (\`${taskId}\`)` : ''} exactly as the answer says, and report back when finished using \`<rig-action>${reportExample}</rig-action>\`. ${NO_SEARCH_SENTENCE}`;

  queueTurn(team.id, asker.id, resumePrompt, {
    projectId,
    taskId,
    userInitiated: true,
    actionLabel: 'Resuming with the User answer',
  });

  return { ...getQuestionById(q.id), delivered: true };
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
 * Central handler for all Team-Bus orchestration actions (called via MCP, rig-bus CLI, or <rig-action> blocks).
 * `principal` comes from validateHttpSecurity: `{ kind: 'seat', teamId, seatId, projectId }` for a seat token,
 * `{ kind: 'ui' }` for the UI token; internal callers may omit it (body identity is trusted as before).
 */
export async function processBusCommand(rawPayload, options = {}) {
  try {
    return await runBusCommand(rawPayload, options || {});
  } catch (err) {
    // Every failure reaches the caller as an Error with a numeric statusCode and a string code.
    const known = err instanceof Error && Number.isInteger(err.statusCode);
    const wrapped = known ? err : busError(500, `Bus command failed: ${err?.message || err}`, BUS_COMMAND_FAILED);
    if (!known) wrapped.cause = err;
    // Ids, status and code only (a 500 also carries its message); never the command's text.
    // The payload may be hostile (a throwing getter): reading it for the log must never throw.
    let command;
    let seatId = '';
    try {
      command = rawPayload?.command;
      seatId = options?.principal?.seatId || rawPayload?.from_seat_id || '';
    } catch {}
    logEvent(wrapped.statusCode >= 500 ? 'error' : 'warn', 'bus.command_failed', {
      command,
      seat_id: seatId,
      status: wrapped.statusCode,
      code: wrapped.code || '',
      ...(wrapped.statusCode >= 500 ? { error: wrapped.message } : {}),
    });
    throw wrapped;
  }
}

async function runBusCommand(rawPayload, { principal } = {}) {
  const basePayload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const payload = sanitizePayloadText(applySeatPrincipal(basePayload, principal));
  assertSeatOwnsReferences(payload, principal);
  const { command, team_id, from_seat_id } = payload;
  const isSeatPrincipal = principal?.kind === 'seat';
  // L1: a seat token is bound to exactly one project (possibly ''); it never borrows the project of
  // another concurrent turn of the same seat.
  let projectId = isSeatPrincipal ? String(principal.projectId || '') : payload.project_id || '';
  if (!projectId && from_seat_id && !isSeatPrincipal) {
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
    // An empty project id lists every project's rows for the UI; a seat sees only its own project.
    const inScope = (row) => !isSeatPrincipal || String(row.project_id || '') === projectId;
    return {
      ok: true,
      team,
      seats,
      tasks: getTeamTasks(team.id, projectId).filter(inScope),
      questions: getTeamQuestions(team.id, projectId).filter(inScope),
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

  // A stopped team / project runs no mutating command (status above stays available). Checked before
  // the active-turn counter below, so a refused command never counts as an executed bus action.
  // Only `stopped` (team-wide or this project) refuses a command. A pause lets it run: the result
  // of a turn that ends while paused is recorded, and the turns it enqueues are held until resume.
  const halted = getTeamHalt(team.id, projectId);
  if (halted === 'stopped') {
    throw busError(409, `Team ${team.id} is ${halted}; bus command "${command}" was not run`, TEAM_HALTED);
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

    queueTurn(team.id, targetSeat.id, workerPrompt, {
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
    requireText(payload, 'question', command);
    const questionId = uid('q');
    const now = nowIso();
    const taskId = resolveOwnTaskId(senderSeat, payload.task_id, projectId, 'ask-manager', team.id);
    const existingTask = taskId ? getTaskById(taskId) : null;
    const effProjectId = projectId || existingTask?.project_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];
    const targetManagerSeat =
      (senderSeat.is_ephemeral && senderSeat.parent_seat_id
        ? getSeatById(senderSeat.parent_seat_id, effProjectId)
        : null) || leadSeat;

    // Multi-hop link: the caller passes on a question that was asked TO it. When the user answers
    // the new question, the origin question is answered with the same text (deliverUserAnswerToAsker).
    let originQuestion = null;
    if (isPresent(payload.forward_question_id)) {
      originQuestion = getQuestionById(String(payload.forward_question_id));
      if (!originQuestion || originQuestion.team_id !== team.id) {
        throw busError(404, `Question not found: ${payload.forward_question_id}`, INVALID_PAYLOAD);
      }
      if (originQuestion.to_seat_id !== senderSeat.id || originQuestion.status !== 'PENDING_MANAGER') {
        throw busError(
          409,
          `forward_question_id must name an open question that was asked to you (${originQuestion.id} is not)`,
          INVALID_PAYLOAD
        );
      }
      const alreadyForwarded = db
        .prepare(
          `SELECT id FROM questions WHERE origin_question_id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER') LIMIT 1`
        )
        .get(originQuestion.id);
      if (alreadyForwarded) {
        throw busError(
          409,
          `Question ${originQuestion.id} was already forwarded (${alreadyForwarded.id}); wait for that answer instead of forwarding it again.`,
          ALREADY_FORWARDED
        );
      }
    }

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
      `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at, origin_question_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'PENDING_MANAGER', ?, ?)`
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
      now,
      originQuestion?.id || ''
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
${options.length ? `- **Suggested Options:** ${options.join(' | ')}` : ''}${
      originQuestion
        ? `\n- **Forwarded question:** passed on from question \`${originQuestion.id}\`; if the User answers it, the answer goes straight to the original asker.`
        : ''
    }

## Make a Decision:
1. **Reply directly to the agent:**
\`\`\`xml
<rig-action>
${answerExample}
</rig-action>
\`\`\`${escalateSection}`;

    queueTurn(team.id, targetManagerSeat.id, managerPrompt, {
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
    // The user's answer already reached the asker (direct question, or delivered by the orchestrator).
    if (q.direct_to_user || q.user_answer) {
      throw busError(
        409,
        `Question ${q.id} was answered by the product owner and the answer was already delivered to the asker; do not forward it.`,
        QUESTION_ALREADY_ANSWERED
      );
    }
    if (!senderSeat.is_lead && q.to_seat_id !== senderSeat.id) {
      throw busError(
        403,
        'Only the Team Manager (Lead) seat or supervising parent seat can answer agent questions.'
      );
    }
    if (!['PENDING_MANAGER', 'ESCALATED_TO_USER'].includes(q.status)) {
      throw busError(409, `Question ${q.id} is not open (status ${q.status}); it cannot be answered.`, QUESTION_NOT_OPEN);
    }
    const effProjectId = projectId || q.project_id || '';

    const now = nowIso();
    const claimed = db
      .prepare(
        `UPDATE questions SET manager_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ? AND status IN ('PENDING_MANAGER', 'ESCALATED_TO_USER')`
      )
      .run(payload.answer, now, q.id);
    if (claimed.changes !== 1) {
      throw busError(409, `Question ${q.id} is no longer open; it cannot be answered.`, QUESTION_NOT_OPEN);
    }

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
${taskContextBlock(q.task_id) ? `\n${taskContextBlock(q.task_id)}\n` : ''}
Please continue working on your task (\`${q.task_id}\`) accordingly and report back when finished using \`<rig-action>${resumeReportExample}</rig-action>\`. ${NO_SEARCH_SENTENCE}`;

      queueTurn(team.id, workerSeat.id, resumePrompt, {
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
    requireText(payload, 'question', command);
    const now = nowIso();
    let qId = payload.question_id;
    const existingQ = qId ? getQuestionById(qId) : null;
    const effProjectId = projectId || existingQ?.project_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];

    if (existingQ) {
      if (existingQ.status === 'ESCALATED_TO_USER') {
        throw busError(409, `Question ${existingQ.id} is already escalated to the product owner.`, QUESTION_NOT_OPEN);
      }
      const escalated = db
        .prepare(
          `UPDATE questions SET escalated_to_user = 1, question_text = ?, context_text = ?, options_json = ?, status = 'ESCALATED_TO_USER' WHERE id = ? AND status = 'PENDING_MANAGER'`
        )
        .run(payload.question, payload.context || '', JSON.stringify(options), qId);
      if (escalated.changes !== 1) {
        throw busError(
          409,
          `Question ${existingQ.id} is not open (status ${existingQ.status}); it cannot be escalated.`,
          QUESTION_NOT_OPEN
        );
      }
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

  // 4b. ASK USER (any seat -> User directly; the answer comes straight back to the asker)
  if (command === 'ask-user' || command === 'ask_user') {
    requireText(payload, 'question', command);
    const taskId = resolveOwnTaskId(senderSeat, payload.task_id, projectId, 'ask-user', team.id);
    const existingTask = taskId ? getTaskById(taskId) : null;
    const effProjectId = projectId || existingTask?.project_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];
    const open = db
      .prepare(
        `SELECT id FROM questions WHERE team_id = ? AND COALESCE(project_id, '') = ? AND from_seat_id = ?
           AND COALESCE(direct_to_user, 0) = 1 AND status = 'ESCALATED_TO_USER' LIMIT 1`
      )
      .get(team.id, effProjectId, senderSeat.id);
    if (open) {
      throw busError(
        409,
        `${senderSeat.name} already has an open question for the product owner (${open.id}); wait for that answer before asking another.`,
        DIRECT_QUESTION_OPEN
      );
    }

    const qId = uid('q');
    const now = nowIso();
    db.prepare(
      `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, direct_to_user, question_text, context_text, options_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, '', 1, 1, ?, ?, ?, 'ESCALATED_TO_USER', ?)`
    ).run(
      qId,
      team.id,
      effProjectId,
      taskId,
      senderSeat.id,
      payload.question,
      payload.context || '',
      JSON.stringify(options),
      now
    );

    // Only the asker's own task is blocked (a rig-action may inherit another seat's task id).
    if (existingTask && existingTask.status === 'IN_PROGRESS' && existingTask.assigned_seat_id === senderSeat.id) {
      db.prepare(`UPDATE tasks SET status = 'BLOCKED_MANAGER', updated_at = ? WHERE id = ?`).run(now, taskId);
      broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId), effProjectId);
    }

    const questionObj = getQuestionById(qId);
    broadcast(team.id, 'QUESTION_UPDATED', questionObj, effProjectId);
    setSeatStatus(senderSeat.id, 'WAITING_USER', `🔔 Waiting for User reply (${qId})`, {
      projectId: effProjectId,
      phase: 'WAITING',
    });

    const msg = insertMessage({
      team_id: team.id,
      project_id: effProjectId,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'USER',
      message_type: 'ESCALATION',
      content: `🔔 **${senderSeat.name} asks You:**\n${payload.question}${
        payload.context ? `\n\n*Context:* ${payload.context}` : ''
      }`,
      metadata: { question_id: qId, options, task_id: taskId, direct_to_user: true },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg, effProjectId);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `🔔 ${senderSeat.name} asked the User directly: "${payload.question.slice(0, 90)}"`,
      '',
      effProjectId
    );

    notifySupervisors(
      senderSeat,
      effProjectId,
      leadSeat,
      `FYI: ${senderSeat.name} asked the product owner directly: "${clip(payload.question)}" (${qId}). Waiting for the answer.`
    );

    return { ok: true, question: questionObj };
  }

  // 5. SUBMIT REPORT (Worker Seat -> Lead Manager, or Ephemeral Sub-Agent -> Parent Seat)
  if (command === 'submit-report' || command === 'submit_report') {
    if (senderSeat.is_lead) {
      throw busError(403, 'Team Manager (Lead) cannot submit worker completion reports.');
    }
    const now = nowIso();
    const taskId = resolveOwnTaskId(senderSeat, payload.task_id, projectId, 'submit-report', team.id);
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
      // A closed sub-agent leaves no one to use the answer of a question it still had open.
      cancelOpenQuestionsAskedBy(senderSeat.id, effProjectId);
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
      queueTurn(team.id, reportTargetSeat.id, reviewPrompt, {
        projectId: effProjectId,
        taskId,
        actionLabel: `Reviewing report from ${senderSeat.name}`,
      });
    }

    return { ok: true, reported_to: reportTargetSeat.id };
  }

  // 6. SPAWN EPHEMERAL SUB-AGENT (Lead or Worker Seat -> Temporary Child Seat)
  if (command === 'spawn-subagent' || command === 'spawn_subagent') {
    if (!seatMaySpawn(senderSeat)) {
      throw busError(403, `${senderSeat.name} is not allowed to spawn sub-agents.`, SPAWN_NOT_ALLOWED);
    }
    const senderDepth = senderSeat.is_lead ? 1 : Math.max(1, Number(senderSeat.depth) || 1);
    if (senderDepth >= MAX_SUBAGENT_DEPTH) {
      throw busError(
        400,
        `Maximum sub-agent depth (${MAX_SUBAGENT_DEPTH}) reached; cannot spawn deeper sub-agents from ${senderSeat.name}.`
      );
    }

    // The project the child is created under; the per-parent count must use the same id
    // (counting under the body's project while creating under the task's project bypassed the limit).
    const parentTaskId = resolveOwnTaskId(senderSeat, payload.task_id, projectId, 'spawn-subagent', team.id);
    const parentTask = parentTaskId ? getTaskById(parentTaskId) : null;
    const effProjectId = projectId || parentTask?.project_id || '';

    const activeChildCount = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM seats
         WHERE team_id = ?
           AND parent_seat_id = ?
           AND COALESCE(is_ephemeral, 0) = 1
           AND COALESCE(ephemeral_project_id, '') = ?
           AND COALESCE(closed_at, '') = ''`
      )
      .get(team.id, senderSeat.id, effProjectId)?.cnt || 0;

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

    const createdSeat = createEphemeralSubagentSeat({
      teamId: team.id,
      projectId: effProjectId,
      parentSeat: senderSeat,
      name: String(payload.name || `Sub-Agent (${senderSeat.name.split('(')[0].trim()})`).slice(0, 80),
      role: String(payload.role || 'Focused Task Sub-Agent').slice(0, 160),
      cli: subCli,
      model: subModel,
      systemPrompt: String(payload.system_prompt || ''),
    });
    // createEphemeralSubagentSeat copies the parent's can_spawn_subagents flag in its INSERT.
    const subSeat = getSeatById(createdSeat.id, effProjectId);

    const subTaskId = uid('task');
    const now = nowIso();
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, parent_task_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, hop_count, review_of_task_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', 'IN_PROGRESS', ?, ?)`
    ).run(
      subTaskId,
      team.id,
      effProjectId,
      parentTaskId || null,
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
- **Your task ID (\`task_id\`):** \`${subTask.id}\`. Use exactly this id as \`task_id\` in \`ask-user\`, \`ask-manager\` and \`submit-report\`; it is the only task you may report on.
- **Title:** ${subTask.title}
- **Instructions:**
${subTask.description}
${subTask.acceptance_criteria ? `\n- **Acceptance Criteria:**\n${subTask.acceptance_criteria}` : ''}

When done, submit your findings via \`<rig-action>${reportExample}</rig-action>\`.`;

    queueTurn(team.id, subSeat.id, subPrompt, {
      projectId: effProjectId,
      taskId: subTask.id,
      actionLabel: `Subtask: ${subTask.title.slice(0, 40)}`,
    });

    return { ok: true, seat: subSeat, task: subTask };
  }

  throw busError(400, `Unknown bus command: ${command}`);
}
