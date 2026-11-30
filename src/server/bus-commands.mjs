/**
 * Team-Bus command handling (processBusCommand) and the loop circuit breaker.
 * Imports orchestrator.mjs (circular): nothing here may run at module evaluation time.
 */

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

function busError(statusCode, message, code = '') {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

const SEAT_IDENTITY_MISMATCH = 'seat_identity_mismatch';
const TEAM_HALTED = 'team_halted';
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
  if (isPresent(payload.question_id)) {
    const question = getQuestionById(String(payload.question_id));
    if (question && !owned(question)) {
      throw busError(
        403,
        `Question ${payload.question_id} does not belong to this seat's team`,
        SEAT_IDENTITY_MISMATCH
      );
    }
  }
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
    if (err instanceof Error && Number.isInteger(err.statusCode)) throw err;
    const wrapped = busError(500, `Bus command failed: ${err?.message || err}`, BUS_COMMAND_FAILED);
    wrapped.cause = err;
    throw wrapped;
  }
}

async function runBusCommand(rawPayload, { principal } = {}) {
  const basePayload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const payload = applySeatPrincipal(basePayload, principal);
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

  // A paused or stopped team runs no mutating command (status above stays available). Checked before
  // the active-turn counter below, so a refused command never counts as an executed bus action.
  const halted = getTeamHalt(team.id);
  if (halted) {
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
    const parentTask = payload.task_id ? getTaskById(payload.task_id) : null;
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

    queueTurn(team.id, subSeat.id, subPrompt, {
      projectId: effProjectId,
      taskId: subTask.id,
      actionLabel: `Subtask: ${subTask.title.slice(0, 40)}`,
    });

    return { ok: true, seat: subSeat, task: subTask };
  }

  throw busError(400, `Unknown bus command: ${command}`);
}
