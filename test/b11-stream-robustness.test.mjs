import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b11-stream-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b11-stream-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { processBusCommand, taskContextBlock } = await import('../src/server/bus-commands.mjs');
const { runSingleCliProcess, setCliResolverForTest, MAX_STREAM_LINE_CHARS } = await import('../src/server/cli-process.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

db.saveAppConfig({
  providers: { agy: { enabled: true }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 60000 },
});

async function drain() {
  for (let i = 0; i < 6; i++) {
    await Promise.allSettled([...runtime.seatQueues.values()]);
    await new Promise((r) => setImmediate(r));
  }
}

test.after(async () => {
  await drain();
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam({ workerCli = 'claude', workerModel = '' } = {}) {
  seq += 1;
  const id = `b11t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [
    { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true },
    { id: `${id}-w1`, name: 'Worker 1', role: 'Dev', cli: workerCli, model: '' },
  ];
  const team = saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
  if (workerModel) db.db.prepare(`UPDATE seats SET model = ? WHERE id = ?`).run(workerModel, `${id}-w1`);
  const taskId = `task-${id}`;
  const now = new Date().toISOString();
  db.db
    .prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, status, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, 'Build the login page', 'Create the login form with remember-me.', 'Form validates the email.', 'IN_PROGRESS', ?, ?)`
    )
    .run(taskId, id, `${id}-w1`, `${id}-lead`, now, now);
  return { team, lead: `${id}-lead`, w1: `${id}-w1`, taskId };
}

const bus = (team, from, body) => processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body });
const logs = (teamId, seatId, type) =>
  db.db.prepare(`SELECT summary, raw_text FROM activity_logs WHERE team_id = ? AND seat_id = ? AND event_type = ?`).all(teamId, seatId, type);

function runCodex(ctx, model) {
  return runSingleCliProcess({
    team: ctx.team,
    seat: { id: ctx.w1, cli: 'codex', model, session_id: '', has_session: 0 },
    projectId: '',
    cliToRun: 'codex',
    useExistingSession: false,
    promptToSend: 'prompt',
    workDir: ctx.team.project_path,
    seatMetaDir: path.join(ctx.team.project_path, '.rig-seats', ctx.team.id, ctx.w1),
    mcpConfigPath: '',
    env: process.env,
    taskId: '',
    permissionMode: 'bypass',
  });
}

test('B11 stream: a 5 MB command output followed by an agent message with a rig-action still executes the action and the reply is only the agent message', async () => {
  const ctx = makeTeam({ workerCli: 'codex', workerModel: 'fake-codex-bigtool' });
  const reply = await runCodex(ctx, 'fake-codex-bigtool');
  assert.ok(reply.startsWith('Finished.'), reply.slice(0, 80));
  assert.ok(reply.length < 1000, `reply is ${reply.length} chars: only the agent message`);
  assert.ok(!reply.includes('00000'));
  assert.equal(logs(ctx.team.id, ctx.w1, 'STDERR').filter((l) => /truncated|skipped/i.test(l.summary)).length, 0);
  // The tool event's stored detail is capped.
  const tool = logs(ctx.team.id, ctx.w1, 'TOOL_CALL')[0];
  assert.ok(tool.raw_text.length < 200_000);

  // Through the whole turn: the action in the final message is executed.
  const run = makeTeam({ workerCli: 'codex', workerModel: 'fake-codex-bigtool' });
  orch.setProcessExecutorForTest(null);
  await orch.enqueueSeatTurn(run.w1, 'do the work', { projectId: '', taskId: run.taskId });
  await drain();
  const q = db.getTeamQuestions(run.team.id, '').find((x) => x.question_text === 'Approve big?');
  assert.ok(q, 'the ask-user action after the 5 MB output was executed');
  assert.equal(q.from_seat_id, run.w1);
  assert.equal(q.direct_to_user, true);
});

test('B11 stream: a JSON line longer than the per-line limit is skipped and the next message is still read', async () => {
  const ctx = makeTeam({ workerCli: 'codex' });
  const reply = await runCodex(ctx, 'fake-codex-longline');
  assert.equal(reply.trim(), 'after the long line');
  assert.ok(9 * 1024 * 1024 > MAX_STREAM_LINE_CHARS);
  const skipped = logs(ctx.team.id, ctx.w1, 'STDERR').filter((l) => /skipped/i.test(l.summary));
  assert.equal(skipped.length, 1, JSON.stringify(skipped));
  assert.match(skipped[0].summary, /\d{7,} characters/);
});

test('B11 stream: a non-JSON line is not part of the reply', async () => {
  const ctx = makeTeam({ workerCli: 'codex' });
  const reply = await runCodex(ctx, 'fake-codex-nonjson');
  assert.equal(reply.trim(), 'real answer');
  const stdout = logs(ctx.team.id, ctx.w1, 'STDOUT');
  assert.ok(stdout.some((l) => l.summary === 'this line is not json'), 'logged as one STDOUT line');
  // A CLI that never speaks JSON keeps its plain text as the reply.
  const plain = await runCodex(ctx, 'fake-codex-plain');
  assert.equal(plain, 'plain line one\nplain line two\n');
});

test('B11 fallback: an unreadable or empty reply produces the fixed question, not the garbage text', async () => {
  const replies = ['\u0000'.repeat(300) + 'abc', '<rig-action>{not json</rig-action>', 'x'.repeat(10) + orchestratorMark()];
  for (const garbage of replies) {
    const { team, w1, taskId } = makeTeam();
    orch.setProcessExecutorForTest(async (opts) => (opts.seat.id === w1 ? garbage : 'Ack.\n<rig-action>{"command":"status"}</rig-action>'));
    await orch.enqueueSeatTurn(w1, 'work', { projectId: '', taskId });
    await drain();
    const questions = db.getTeamQuestions(team.id, '').filter((q) => q.from_seat_id === w1);
    assert.equal(questions.length, 1, JSON.stringify([garbage.slice(0, 20), db.getTeamMessages(team.id, 20, '').map((m) => m.message_type + ':' + m.content.slice(0, 80)), logs(team.id, w1, 'STDERR')]));
    assert.equal(questions[0].question_text, orch.UNUSABLE_REPLY_QUESTION);
    assert.ok(!questions[0].question_text.includes('\u0000'));
    assert.equal(db.getTaskById(taskId).status, 'BLOCKED_MANAGER');
  }
  // A readable reply is still forwarded as before.
  const { team, w1, taskId } = makeTeam();
  orch.setProcessExecutorForTest(async () => 'Which database should I use? I have a question about it.');
  await orch.enqueueSeatTurn(w1, 'work', { projectId: '', taskId });
  await drain();
  const q = db.getTeamQuestions(team.id, '').find((x) => x.from_seat_id === w1);
  assert.match(q.question_text, /Which database/);
  assert.equal(orch.isUnusableReply('\t\n\r ok', 'ok'), false);
});

function orchestratorMark() {
  return '\n[output truncated at 4 MB]\n';
}

test('B11 sanitise: control characters are stripped and long questions are cut; an empty question is a 400', async () => {
  const { team, w1, lead, taskId } = makeTeam();
  const q1 = (await bus(team, w1, { command: 'ask-manager', question: 'a\u0000b\u0007c\td\ne', context: 'x\u001Fy' })).question;
  assert.equal(q1.question_text, 'abc\td\ne');
  assert.equal(q1.context_text, 'xy');

  const long = (await bus(team, w1, { command: 'ask-user', question: 'q'.repeat(5000), context: 'c'.repeat(4500) })).question;
  assert.equal(long.question_text.length, 4001);
  assert.ok(long.question_text.endsWith('…'));
  assert.equal(long.context_text.length, 4001);

  await assert.rejects(() => bus(team, w1, { command: 'ask-manager', question: '\u0000\u0001\u0002' }), (e) => e.statusCode === 400);
  await assert.rejects(() => bus(team, w1, { command: 'ask-user', question: '\u0008' }), (e) => e.statusCode === 400);
  await assert.rejects(() => bus(team, lead, { command: 'escalate-user', question: '\u000B\u000C' }), (e) => e.statusCode === 400);

  const esc = (await bus(team, lead, { command: 'escalate-user', question: 'Go\u0000 on?' })).question;
  assert.equal(esc.question_text, 'Go on?');

  const asked = (await bus(team, w1, { command: 'ask-manager', question: 'Another?' })).question;
  const answered = (await bus(team, lead, { command: 'answer-agent', question_id: asked.id, answer: 'Yes\u0000\u0001 do it' })).question;
  assert.equal(answered.manager_answer, 'Yes do it');

  await bus(team, w1, { command: 'submit-report', task_id: taskId, summary: 'Done\u0000 and\u0007 dusted', changed_files: [] });
  assert.equal(db.getTaskById(taskId).report_summary, 'Done and dusted');
});

test('B11 resume: the user-answer prompt contains the task title, description and acceptance criteria', async () => {
  const { team, w1, taskId } = makeTeam();
  const prompts = [];
  orch.setProcessExecutorForTest(async (opts) => {
    prompts.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
    return 'Ok.\n<rig-action>{"command":"status"}</rig-action>';
  });
  const { question } = await bus(team, w1, { command: 'ask-user', task_id: taskId, question: 'Approve?', context: 'Schema change ahead' });
  await orch.handleUserQuestionAnswer(question.id, 'Approve');
  await drain();
  const p = prompts.find((x) => x.seat === w1).prompt;
  assert.match(p, /## Your task/);
  assert.ok(p.includes(`\`${taskId}\``));
  assert.ok(p.includes('Build the login page'));
  assert.ok(p.includes('Create the login form with remember-me.'));
  assert.ok(p.includes('Form validates the email.'));
  assert.ok(p.includes('Schema change ahead'), 'the question context is restated');
  assert.ok(p.includes('Everything you need is in this message; do not search files or databases for your task.'));
});

test('B11 resume: the answer-agent prompt contains the task block', async () => {
  const { team, w1, lead, taskId } = makeTeam();
  const prompts = [];
  orch.setProcessExecutorForTest(async (opts) => {
    prompts.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
    return 'Ok.\n<rig-action>{"command":"status"}</rig-action>';
  });
  const { question } = await bus(team, w1, { command: 'ask-manager', task_id: taskId, question: 'Which library?' });
  await drain();
  prompts.length = 0;
  await bus(team, lead, { command: 'answer-agent', question_id: question.id, answer: 'Use zod.' });
  await drain();
  const p = prompts.find((x) => x.seat === w1).prompt;
  assert.match(p, /REPLIED TO YOUR QUESTION/);
  assert.ok(p.includes('## Your task'));
  assert.ok(p.includes('Build the login page'));
  assert.ok(p.includes('Form validates the email.'));
  assert.ok(p.includes('do not search files or databases for your task.'));
});

test('B11 resume: no task row gives no task block', async () => {
  assert.equal(taskContextBlock('task-does-not-exist'), '');
  assert.equal(taskContextBlock(''), '');
  const { team, w1 } = makeTeam();
  const prompts = [];
  orch.setProcessExecutorForTest(async (opts) => {
    prompts.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
    return 'Ok.\n<rig-action>{"command":"status"}</rig-action>';
  });
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'No task here?' });
  await orch.handleUserQuestionAnswer(question.id, 'Right');
  await drain();
  const p = prompts.find((x) => x.seat === w1).prompt;
  assert.ok(!p.includes('## Your task'));
  assert.ok(p.includes('Right'));
});
