import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b8-ask-user-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b8-ask-user-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { processBusCommand } = await import('../src/server/bus-commands.mjs');
const { buildSeatConstitution } = await import('../src/server/workspace.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
// No real agent CLI can ever be spawned from this file.
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

db.saveAppConfig({
  providers: { agy: { enabled: true }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
});

// Every turn is recorded; the reply carries a harmless rig-action so no worker auto-fallback fires.
let calls = [];
orch.setProcessExecutorForTest(async (opts) => {
  calls.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
  return 'Noted.\n<rig-action>{"command":"status"}</rig-action>';
});

async function drain() {
  for (let i = 0; i < 4; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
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
function makeTeam({ leadCli = 'claude', workerClis = ['claude'] } = {}) {
  seq += 1;
  const id = `b8t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: leadCli, model: '', is_lead: true }];
  workerClis.forEach((cli, i) => seats.push({ id: `${id}-w${i + 1}`, name: `Worker ${i + 1}`, role: 'Dev', cli, model: '' }));
  const team = saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
  const taskId = `task-${id}`;
  const now = new Date().toISOString();
  db.db
    .prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, 'Build it', 'Build the thing', 'IN_PROGRESS', ?, ?)`
    )
    .run(taskId, id, `${id}-w1`, `${id}-lead`, now, now);
  return { team, lead: `${id}-lead`, w1: `${id}-w1`, taskId };
}

function makeSub(team, parentId, name = 'Sub Helper') {
  const parentSeat = db.getSeatById(parentId, '');
  return db.createEphemeralSubagentSeat({
    teamId: team.id,
    projectId: '',
    parentSeat,
    name,
    role: 'Helper',
    cli: 'claude',
    model: '',
    systemPrompt: '',
  });
}

const bus = (team, from, body, principal) =>
  processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body }, principal ? { principal } : {});
const seatStatus = (id) => db.getSeatById(id, '').status;
const callsFor = (id) => calls.filter((c) => c.seat === id);

test('B8 ask-user: a worker\'s question is created ESCALATED_TO_USER with direct_to_user=1 and the worker waits for the user', async () => {
  const { team, w1, lead, taskId } = makeTeam();
  calls = [];
  const res = await bus(team, w1, { command: 'ask-user', task_id: taskId, question: 'May I drop the legacy table?', options: ['Yes', 'No'] });
  const q = res.question;
  assert.equal(q.status, 'ESCALATED_TO_USER');
  assert.equal(q.direct_to_user, true);
  assert.equal(q.escalated_to_user, true);
  assert.equal(q.from_seat_id, w1);
  assert.equal(q.to_seat_id, '');
  assert.equal(q.origin_question_id, '');
  const raw = db.db.prepare(`SELECT direct_to_user FROM questions WHERE id = ?`).get(q.id);
  assert.equal(raw.direct_to_user, 1);
  assert.equal(seatStatus(w1), 'WAITING_USER');
  assert.equal(db.getTaskById(taskId).status, 'BLOCKED_MANAGER');
  const esc = db.getTeamMessages(team.id, 50, '').find((m) => m.message_type === 'ESCALATION');
  assert.ok(esc, 'an ESCALATION message to the user');
  assert.equal(esc.sender_seat_id, w1);
  assert.equal(esc.recipient_type, 'USER');
  // The state route reads getTeamQuestions: both new fields are present.
  const listed = db.getTeamQuestions(team.id, '').find((x) => x.id === q.id);
  assert.equal(listed.direct_to_user, true);
  assert.equal(listed.origin_question_id, '');
  await drain();
  assert.deepEqual(calls, [], 'asking the user starts no turn');
  assert.notEqual(seatStatus(lead), 'WAITING_USER');
});

test('B8 ask-user: a sub-agent may ask; a second open direct question from the same seat is refused (409)', async () => {
  const { team, w1 } = makeTeam();
  const sub = makeSub(team, w1);
  const principal = { kind: 'seat', teamId: team.id, seatId: sub.id, projectId: '' };
  const first = await bus(team, undefined, { command: 'ask_user', question: 'Use the paid API?' }, principal);
  assert.equal(first.question.from_seat_id, sub.id);
  assert.equal(first.question.direct_to_user, true);
  await assert.rejects(
    () => bus(team, undefined, { command: 'ask-user', question: 'And another one?' }, principal),
    (err) => err.statusCode === 409 && err.code === 'direct_question_open' && err.message.includes(first.question.id)
  );
  // A seat token cannot ask as another seat.
  await assert.rejects(
    () => bus(team, w1, { command: 'ask-user', question: 'Spoofed?' }, principal),
    (err) => err.statusCode === 403
  );
  // Another seat still may ask.
  const other = await bus(team, w1, { command: 'ask-user', question: 'Worker question?' });
  assert.equal(other.question.from_seat_id, w1);
});

test('B8 answer: the user\'s answer to a direct question resumes the asker with the verbatim text and starts no lead turn', async () => {
  const { team, w1, lead, taskId } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', task_id: taskId, question: 'Ship on Friday?' });
  calls = [];
  const answer = 'Yes, ship on Friday, but do NOT run the data migration.';
  const updated = await orch.handleUserQuestionAnswer(question.id, answer);
  assert.equal(updated.status, 'ANSWERED');
  assert.equal(updated.user_answer, answer);
  assert.equal(updated.delivered_to_seat_id, w1);
  assert.equal(db.getTaskById(taskId).status, 'IN_PROGRESS');
  await drain();
  assert.equal(callsFor(w1).length, 1, JSON.stringify(calls.map((c) => c.seat)));
  assert.ok(callsFor(w1)[0].prompt.includes(answer), 'the verbatim answer reaches the asker');
  assert.equal(callsFor(lead).length, 0, 'no forwarding lead turn');
  assert.equal(seatStatus(w1), 'IDLE');
  const ans = db.getTeamMessages(team.id, 50, '').find((m) => m.message_type === 'ANSWER');
  assert.equal(ans.recipient_seat_id, w1);
});

test('B8 answer: the user\'s answer to a worker question escalated by the lead goes to the worker verbatim, no forwarding lead turn', async () => {
  const { team, w1, lead, taskId } = makeTeam();
  const asked = await bus(team, w1, { command: 'ask-manager', task_id: taskId, question: 'Which payment provider?' });
  await drain();
  await bus(team, lead, { command: 'escalate-user', question_id: asked.question.id, question: 'Which payment provider should we use?' });
  assert.equal(seatStatus(lead), 'WAITING_USER');
  calls = [];
  const answer = 'Use Stripe only; no PayPal for now.';
  const updated = await orch.handleUserQuestionAnswer(asked.question.id, answer);
  assert.equal(updated.status, 'ANSWERED');
  assert.equal(updated.user_answer, answer);
  await drain();
  assert.equal(callsFor(w1).length, 1);
  assert.ok(callsFor(w1)[0].prompt.includes(answer));
  assert.equal(callsFor(lead).length, 0, 'no forwarding lead turn');
  assert.equal(seatStatus(lead), 'IDLE', 'the lead no longer waits for the user');
  // A lead that still tries to forward it is refused instead of resuming the worker twice.
  await assert.rejects(
    () => bus(team, lead, { command: 'answer-agent', question_id: asked.question.id, answer: 'Stripe' }),
    (err) => err.statusCode === 409 && err.code === 'question_already_answered'
  );
});

test('B8 answer: a question asked by the lead still resumes the lead', async () => {
  const { team, w1, lead } = makeTeam();
  const own = await bus(team, lead, { command: 'escalate-user', question: 'Which region?' });
  calls = [];
  const updated = await orch.handleUserQuestionAnswer(own.question.id, 'EU only');
  assert.equal(updated.delivered_to_seat_id, lead);
  await drain();
  assert.equal(callsFor(lead).length, 1);
  assert.match(callsFor(lead)[0].prompt, /USER ANSWERED ESCALATED QUESTION/);
  assert.ok(callsFor(lead)[0].prompt.includes('EU only'));
  assert.equal(callsFor(w1).length, 0);

  // A loop-breaker question names a worker as from_seat_id but to_seat_id 'USER': it still goes to the lead.
  const qId = `q-loop-${team.id}`;
  db.db
    .prepare(
      `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, status, created_at)
       VALUES (?, ?, '', '', ?, 'USER', 1, 'Loop breaker', 'ESCALATED_TO_USER', ?)`
    )
    .run(qId, team.id, w1, new Date().toISOString());
  calls = [];
  await orch.handleUserQuestionAnswer(qId, 'Stop the loop');
  await drain();
  assert.deepEqual(calls.map((c) => c.seat), [lead]);
});

test('B8 notices: parent and lead get one FYI line on their next turn, the asker gets none, and no turn is enqueued for them', async () => {
  const { team, w1, lead } = makeTeam();
  const sub = makeSub(team, w1, 'Schema Sub');
  calls = [];
  const { question } = await bus(team, sub.id, { command: 'ask-user', question: 'Can I add a column to users?' });
  const answer = 'Yes, add it as nullable.';
  await orch.handleUserQuestionAnswer(question.id, answer);
  await drain();
  assert.deepEqual(calls.map((c) => c.seat), [sub.id], 'only the asker runs a turn');
  assert.ok(!calls[0].prompt.includes('FYI:'), 'the asker gets no FYI');
  assert.ok(calls[0].prompt.includes(answer));

  calls = [];
  await orch.enqueueSeatTurn(w1, 'next work item', { projectId: '' });
  await orch.enqueueSeatTurn(lead, 'next goal', { projectId: '' });
  await drain();
  for (const id of [w1, lead]) {
    const [first] = callsFor(id);
    assert.ok(first.prompt.includes(`FYI: Schema Sub asked the product owner directly: "Can I add a column to users?" (${question.id}). Waiting for the answer.`), first.prompt);
    assert.ok(first.prompt.includes(`FYI: Schema Sub asked the product owner "Can I add a column to users?" (${question.id}). Answer: "${answer}"`), first.prompt);
    assert.equal(first.prompt.split('FYI:').length - 1, 2, 'each line once');
  }
  calls = [];
  await orch.enqueueSeatTurn(w1, 'again', { projectId: '' });
  await orch.enqueueSeatTurn(lead, 'again', { projectId: '' });
  await drain();
  for (const c of calls) assert.ok(!c.prompt.includes('FYI:'), 'delivered exactly once');
});

test('B8 paused team: the answer is held until resume', async () => {
  const { team, w1, lead } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Deploy now?' });
  orch.pauseTeam(team.id);
  try {
    calls = [];
    const updated = await orch.handleUserQuestionAnswer(question.id, 'Not yet');
    assert.equal(updated.status, 'ANSWERED');
    await drain();
    assert.deepEqual(calls, [], 'nothing runs while paused');
    assert.equal(runtime.getTeamHalt(team.id), 'paused');
  } finally {
    orch.resumeTeam(team.id);
  }
  await drain();
  assert.deepEqual(calls.map((c) => c.seat), [w1], 'resume released the delivery to the asker');
  assert.ok(calls[0].prompt.includes('Not yet'));
  assert.equal(callsFor(lead).length, 0);
});

test('B8 migration: v7 database upgrades to v8 with both columns and defaults', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { runMigrations, hasColumn, LATEST_SCHEMA_VERSION } = await import('../src/server/migrations.mjs');
  assert.ok(LATEST_SCHEMA_VERSION >= 8);
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(`
      CREATE TABLE seats (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, system_prompt TEXT DEFAULT '');
      CREATE TABLE project_seat_states (project_id TEXT NOT NULL, seat_id TEXT NOT NULL, updated_at TEXT);
      CREATE TABLE questions (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, from_seat_id TEXT NOT NULL, to_seat_id TEXT NOT NULL, question_text TEXT NOT NULL, status TEXT, created_at TEXT NOT NULL);
      CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_version (version, applied_at) VALUES (7, '2026-11-01T00:00:00.000Z');
      INSERT INTO questions VALUES ('q-old', 't', 'w', 'lead', 'Old?', 'PENDING_MANAGER', '2026-11-01');
    `);
    assert.equal(runMigrations(mem), LATEST_SCHEMA_VERSION);
    assert.ok(hasColumn(mem, 'questions', 'direct_to_user'));
    assert.ok(hasColumn(mem, 'questions', 'origin_question_id'));
    assert.ok(hasColumn(mem, 'seats', 'pending_fyi_notice'));
    assert.ok(hasColumn(mem, 'project_seat_states', 'pending_fyi_notice'));
    const row = mem.prepare(`SELECT direct_to_user, origin_question_id, to_seat_id FROM questions WHERE id = 'q-old'`).get();
    assert.deepEqual({ ...row }, { direct_to_user: 0, origin_question_id: '', to_seat_id: 'lead' });
    assert.equal(runMigrations(mem), LATEST_SCHEMA_VERSION, 'idempotent');
  } finally {
    mem.close();
  }
  // The test database itself was created at the latest version.
  assert.equal(db.db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get().v, LATEST_SCHEMA_VERSION);
});

test('B8 constitution: all three roles describe ask-user; codex still has no rig-bus section', () => {
  const { team } = makeTeam({ leadCli: 'claude', workerClis: ['agy', 'codex'] });
  const sub = makeSub(team, `${team.id}-lead`);
  const seats = db.getTeamSeats(team.id, '');
  const byId = (id) => seats.find((s) => s.id === id);
  const RULE =
    "Use ask-user only when you need the product owner's approval or a decision only they can make; the question goes straight to them and their answer comes straight back to you. Use ask-manager when you are missing information your supervisor may have.";
  const lead = buildSeatConstitution(team, byId(`${team.id}-lead`), seats);
  const agyWorker = buildSeatConstitution(team, byId(`${team.id}-w1`), seats);
  const codexWorker = buildSeatConstitution(team, byId(`${team.id}-w2`), seats);
  const ephemeral = buildSeatConstitution(team, byId(sub.id), seats);
  for (const [name, text] of Object.entries({ lead, agyWorker, codexWorker, ephemeral })) {
    assert.ok(text.includes(RULE), `${name} has the ask-user rule`);
    assert.ok(text.includes('<rig-action>\n{"command":"ask-user"'), `${name} has an ask-user example`);
  }
  assert.ok(lead.includes('escalate-user'));
  assert.ok(lead.includes('Do not forward it with `answer-agent`'));
  assert.ok(lead.includes('`ask_user`'), 'lead lists the MCP tool (claude)');
  assert.match(lead, /rig-bus\.mjs" ask-user '/);
  assert.match(agyWorker, /rig-bus\.mjs" ask-user '/);
  assert.ok(agyWorker.includes('forward_question_id'));
  assert.match(ephemeral, /rig-bus\.mjs" ask-user '/);
  assert.equal(/rig-bus/i.test(codexWorker), false, 'codex: no rig-bus section');
});

test('B8 forward: answering a forwarded question also answers the origin and no relay turn runs', async () => {
  const { team, w1, lead } = makeTeam();
  const sub = makeSub(team, w1, 'Forward Sub');
  const q1 = (await bus(team, sub.id, { command: 'ask-manager', question: 'May I delete old invoices?' })).question;
  assert.equal(q1.to_seat_id, w1);
  await drain();
  // Only a question asked TO the caller can be forwarded.
  await assert.rejects(
    () => bus(team, sub.id, { command: 'ask-manager', question: 'x', forward_question_id: q1.id }),
    (err) => err.statusCode === 409
  );
  const q2 = (await bus(team, w1, { command: 'ask-manager', question: 'Sub asks: may it delete old invoices?', forward_question_id: q1.id })).question;
  assert.equal(q2.origin_question_id, q1.id);
  assert.equal(seatStatus(w1), 'WAITING_MANAGER');
  await drain();
  await bus(team, lead, { command: 'escalate-user', question_id: q2.id, question: 'May we delete invoices older than 10 years?' });
  calls = [];
  const answer = 'Only archive them; never delete.';
  await orch.handleUserQuestionAnswer(q2.id, answer);
  await drain();
  assert.deepEqual(calls.map((c) => c.seat), [sub.id], 'only the origin asker runs; no relay turn');
  assert.ok(calls[0].prompt.includes(answer));
  for (const id of [q1.id, q2.id]) {
    const q = db.getQuestionById(id);
    assert.equal(q.status, 'ANSWERED');
    assert.equal(q.user_answer, answer);
  }
  assert.equal(seatStatus(w1), 'IDLE', 'the forwarding seat is back to ready');
  assert.equal(seatStatus(lead), 'IDLE');
  calls = [];
  await orch.enqueueSeatTurn(w1, 'next', { projectId: '' });
  await drain();
  assert.ok(callsFor(w1)[0].prompt.includes(`FYI: Forward Sub asked the product owner`), callsFor(w1)[0].prompt);
});
