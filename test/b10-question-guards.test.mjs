import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b10-guards-'));
const UI_TOKEN = 'b10-guards-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = 'b10-guards-shutdown-secret-0123456789';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const missions = await import('../src/server/missions.mjs');
const { processBusCommand } = await import('../src/server/bus-commands.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const { createAppServer } = await import('../src/server/index.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
// No real agent CLI can ever be spawned from this file.
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

db.saveAppConfig({
  providers: { agy: { enabled: true }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
});

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

let calls = [];
const failingSeats = new Set();
orch.setProcessExecutorForTest(async (opts) => {
  if (failingSeats.has(opts.seat.id)) throw new Error('simulated spawn failure');
  calls.push({ seat: opts.seat.id, prompt: String(opts.promptToSend || '') });
  return 'Noted.\n<rig-action>{"command":"status"}</rig-action>';
});

async function drain() {
  for (let i = 0; i < 6; i++) {
    await Promise.allSettled([...runtime.seatQueues.values()]);
    await new Promise((r) => setImmediate(r));
  }
}

async function api(method, url, body) {
  const res = await fetch(`${baseUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

test.after(async () => {
  await drain();
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  await app.close();
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam() {
  seq += 1;
  const id = `b10t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [
    { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true },
    { id: `${id}-w1`, name: 'Worker 1', role: 'Dev', cli: 'claude', model: '' },
  ];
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
  return db.createEphemeralSubagentSeat({
    teamId: team.id,
    projectId: '',
    parentSeat: db.getSeatById(parentId, ''),
    name,
    role: 'Helper',
    cli: 'claude',
    model: '',
    systemPrompt: '',
  });
}

const bus = (team, from, body) => processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body });
const callsFor = (id) => calls.filter((c) => c.seat === id);
const seatStatus = (id) => db.getSeatById(id, '').status;
const isConflict = (code) => (err) => err.statusCode === 409 && err.code === code;

test('B10 answer: answering the same question twice resumes the asker once; the second call is a 409', async () => {
  const { team, w1 } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Ship it?' });
  calls = [];
  const first = await orch.handleUserQuestionAnswer(question.id, 'Yes, ship.');
  assert.equal(first.status, 'ANSWERED');
  await assert.rejects(() => orch.handleUserQuestionAnswer(question.id, 'No, wait.'), isConflict('question_not_open'));
  await drain();
  assert.equal(callsFor(w1).length, 1, 'the asker resumed exactly once');
  assert.ok(callsFor(w1)[0].prompt.includes('Yes, ship.'));
  assert.equal(db.getQuestionById(question.id).user_answer, 'Yes, ship.', 'the second answer did not overwrite the first');
  // Two simultaneous answers: exactly one passes.
  const { team: t2, w1: w2 } = makeTeam();
  const q2 = (await bus(t2, w2, { command: 'ask-user', question: 'Race?' })).question;
  calls = [];
  const results = await Promise.allSettled([orch.handleUserQuestionAnswer(q2.id, 'A'), orch.handleUserQuestionAnswer(q2.id, 'B')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason.statusCode === 409).length, 1);
  await drain();
  assert.equal(callsFor(w2).length, 1);
});

test('B10 answer: a CANCELLED question cannot be answered and does not clear the stopped state', async () => {
  const { team, w1 } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Delete the table?' });
  orch.stopTeamProcesses(team.id);
  assert.equal(db.getQuestionById(question.id).status, 'CANCELLED');
  assert.equal(runtime.getTeamHalt(team.id), 'stopped');
  calls = [];
  await assert.rejects(() => orch.handleUserQuestionAnswer(question.id, 'Yes'), isConflict('question_not_open'));
  await drain();
  assert.equal(runtime.getTeamHalt(team.id), 'stopped', 'the rejected answer left the team stopped');
  assert.deepEqual(calls, []);
  assert.equal(db.getQuestionById(question.id).status, 'CANCELLED');
  assert.equal(db.getQuestionById(question.id).user_answer || '', '');
  orch.resumeTeam(team.id);
});

test('B10 answer: a PENDING_MANAGER question that was never escalated cannot be answered by the user', async () => {
  const { team, w1 } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-manager', question: 'Which library?' });
  await drain();
  calls = [];
  await assert.rejects(() => orch.handleUserQuestionAnswer(question.id, 'left-pad'), isConflict('question_not_open'));
  await drain();
  assert.equal(db.getQuestionById(question.id).status, 'PENDING_MANAGER');
  assert.deepEqual(calls, [], 'no turn was started');
});

test('B10 answer-agent: 409 on an ANSWERED and on a CANCELLED question', async () => {
  const { team, w1, lead } = makeTeam();
  const q1 = (await bus(team, w1, { command: 'ask-manager', question: 'First?' })).question;
  await bus(team, lead, { command: 'answer-agent', question_id: q1.id, answer: 'Do A' });
  await drain();
  calls = [];
  await assert.rejects(() => bus(team, lead, { command: 'answer-agent', question_id: q1.id, answer: 'Do B' }), isConflict('question_not_open'));
  assert.equal(db.getQuestionById(q1.id).manager_answer, 'Do A');

  const q2 = (await bus(team, w1, { command: 'ask-manager', question: 'Second?' })).question;
  await drain();
  db.db.prepare(`UPDATE questions SET status = 'CANCELLED' WHERE id = ?`).run(q2.id);
  calls = [];
  await assert.rejects(() => bus(team, lead, { command: 'answer-agent', question_id: q2.id, answer: 'Late' }), isConflict('question_not_open'));
  await drain();
  assert.equal(db.getQuestionById(q2.id).status, 'CANCELLED');
  assert.deepEqual(calls, [], 'a refused answer-agent resumes nobody');
});

test('B10 escalate-user: 409 when the referenced question is closed or already escalated', async () => {
  const { team, w1, lead } = makeTeam();
  const answered = (await bus(team, w1, { command: 'ask-manager', question: 'Answered?' })).question;
  await bus(team, lead, { command: 'answer-agent', question_id: answered.id, answer: 'ok' });
  await assert.rejects(
    () => bus(team, lead, { command: 'escalate-user', question_id: answered.id, question: 'Again?' }),
    isConflict('question_not_open')
  );
  assert.equal(db.getQuestionById(answered.id).status, 'ANSWERED');

  const cancelled = (await bus(team, w1, { command: 'ask-manager', question: 'Cancelled?' })).question;
  db.db.prepare(`UPDATE questions SET status = 'CANCELLED' WHERE id = ?`).run(cancelled.id);
  await assert.rejects(
    () => bus(team, lead, { command: 'escalate-user', question_id: cancelled.id, question: 'Revive?' }),
    isConflict('question_not_open')
  );
  assert.equal(db.getQuestionById(cancelled.id).status, 'CANCELLED');

  const open = (await bus(team, w1, { command: 'ask-manager', question: 'Open?' })).question;
  await bus(team, lead, { command: 'escalate-user', question_id: open.id, question: 'Open, escalated?' });
  assert.equal(db.getQuestionById(open.id).status, 'ESCALATED_TO_USER');
  await assert.rejects(
    () => bus(team, lead, { command: 'escalate-user', question_id: open.id, question: 'Escalate twice?' }),
    isConflict('question_not_open')
  );
  assert.equal(db.getQuestionById(open.id).question_text, 'Open, escalated?', 'the second escalation changed nothing');
});

test('B10 forward: a second forward of the same origin is a 409', async () => {
  const { team, w1 } = makeTeam();
  const sub = makeSub(team, w1);
  const q1 = (await bus(team, sub.id, { command: 'ask-manager', question: 'May I?' })).question;
  await drain();
  const q2 = (await bus(team, w1, { command: 'ask-manager', question: 'Sub asks: may it?', forward_question_id: q1.id })).question;
  assert.equal(q2.origin_question_id, q1.id);
  await assert.rejects(
    () => bus(team, w1, { command: 'ask-manager', question: 'Sub asks again', forward_question_id: q1.id }),
    isConflict('already_forwarded')
  );
  assert.equal(
    db.db.prepare(`SELECT COUNT(*) AS n FROM questions WHERE origin_question_id = ?`).get(q1.id).n,
    1
  );
});

test('B10 forward: after the lead answers the origin with answer-agent, a later user answer to the forward does not resume the origin asker again', async () => {
  const { team, w1, lead } = makeTeam();
  const sub = makeSub(team, w1, 'Fwd Sub');
  const q1 = (await bus(team, sub.id, { command: 'ask-manager', question: 'Delete invoices?' })).question;
  await drain();
  const q2 = (await bus(team, w1, { command: 'ask-manager', question: 'Sub asks: delete invoices?', forward_question_id: q1.id })).question;
  await drain();
  await bus(team, lead, { command: 'escalate-user', question_id: q2.id, question: 'Delete invoices?' });
  // The lead answers the origin directly while the forward is still open.
  await bus(team, lead, { command: 'answer-agent', question_id: q1.id, answer: 'Archive only.' });
  await drain();
  assert.equal(callsFor(sub.id).length >= 1, true, 'answer-agent resumed the origin asker once');
  calls = [];
  const updated = await orch.handleUserQuestionAnswer(q2.id, 'Never delete.');
  assert.equal(updated.status, 'ANSWERED');
  await drain();
  assert.deepEqual(calls, [], 'no turn at all: the origin asker is not resumed a second time');
  const origin = db.getQuestionById(q1.id);
  assert.equal(origin.manager_answer, 'Archive only.');
  assert.equal(origin.user_answer || '', '', 'the closed origin question was not overwritten');
  assert.equal(seatStatus(w1), 'IDLE', 'the forwarding seat is freed');
  assert.equal(seatStatus(lead), 'IDLE');
});

test('B10 fyi: a notice consumed by a turn that fails is delivered on the next turn, exactly once', async () => {
  const { w1 } = makeTeam();
  db.appendSeatPendingFyiNotice(w1, 'FYI: line one', '');
  db.appendSeatPendingFyiNotice(w1, 'FYI: line two', '');
  failingSeats.add(w1);
  calls = [];
  await orch.enqueueSeatTurn(w1, 'turn that fails', { projectId: '' });
  await drain();
  failingSeats.delete(w1);
  assert.deepEqual(calls, [], 'the failing executor delivered nothing');
  assert.equal(
    db.db.prepare(`SELECT pending_fyi_notice FROM seats WHERE id = ?`).get(w1).pending_fyi_notice,
    'FYI: line one\nFYI: line two',
    'the consumed text is back in front'
  );
  // A line added meanwhile stays behind the restored ones.
  db.appendSeatPendingFyiNotice(w1, 'FYI: line three', '');
  await orch.enqueueSeatTurn(w1, 'next turn', { projectId: '' });
  await drain();
  const [first] = callsFor(w1);
  assert.ok(first.prompt.includes('FYI: line one\nFYI: line two\nFYI: line three'), first.prompt);
  assert.equal(first.prompt.split('FYI:').length - 1, 3);
  calls = [];
  await orch.enqueueSeatTurn(w1, 'third turn', { projectId: '' });
  await drain();
  assert.ok(!callsFor(w1)[0].prompt.includes('FYI:'), 'delivered exactly once');
});

test('B10 fyi: only the newest 20 lines are kept; a project-scoped notice for a seat without a state row is not lost', async () => {
  const { team, w1, lead } = makeTeam();
  for (let i = 1; i <= 25; i++) db.appendSeatPendingFyiNotice(w1, `FYI: n${i}`, '');
  const lines = db.consumeSeatPendingFyiNotice(w1, '').split('\n');
  assert.equal(lines.length, 20);
  assert.equal(lines[0], 'FYI: n6');
  assert.equal(lines[19], 'FYI: n25');

  const now = new Date().toISOString();
  db.db
    .prepare(`INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES ('p-b10', 'P', ?, ?, 0, ?, ?)`)
    .run(team.project_path, team.id, now, now);
  assert.equal(db.db.prepare(`SELECT 1 FROM project_seat_states WHERE project_id = 'p-b10' AND seat_id = ?`).get(lead), undefined);
  db.appendSeatPendingFyiNotice(lead, 'FYI: scoped', 'p-b10');
  assert.equal(db.consumeSeatPendingFyiNotice(lead, 'p-b10'), 'FYI: scoped');
  assert.equal(db.consumeSeatPendingFyiNotice(lead, 'p-b10'), '', 'consumed once');
  // An unknown project (no foreign-key target) neither throws nor invents state.
  db.appendSeatPendingFyiNotice(lead, 'FYI: nowhere', 'p-missing');
  assert.equal(db.consumeSeatPendingFyiNotice(lead, 'p-missing'), '');
});

test('B10 orphan: stopping a seat cancels the question it asked and lets the mission end', async () => {
  const { team, w1, lead } = makeTeam();
  const msg = () =>
    db.insertMessage({
      team_id: team.id,
      project_id: '',
      sender_type: 'USER',
      recipient_type: 'SEAT',
      recipient_seat_id: lead,
      message_type: 'CHAT',
      content: 'Goal',
    });
  const { message } = missions.recordUserChatMessage(team.id, '', 'Goal', msg);
  assert.ok(message.mission_id);
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Waiting forever?' });
  await drain();
  assert.equal(db.db.prepare(`SELECT status FROM missions WHERE id = ?`).get(message.mission_id).status, 'ACTIVE');
  assert.equal(seatStatus(w1), 'WAITING_USER');
  orch.stopSeatProcess(w1, '');
  assert.equal(db.getQuestionById(question.id).status, 'CANCELLED');
  assert.equal(seatStatus(w1), 'IDLE');
  await drain();
  const mission = db.db.prepare(`SELECT * FROM missions WHERE id = ?`).get(message.mission_id);
  assert.notEqual(mission.status, 'ACTIVE', 'the orphan question no longer keeps the mission open');
  assert.ok(mission.ended_at);
});

test('B10 orphan: a lead that waited only on the stopped worker\'s escalated question is freed', async () => {
  const { team, w1, lead } = makeTeam();
  const asked = (await bus(team, w1, { command: 'ask-manager', question: 'Which provider?' })).question;
  await drain();
  await bus(team, lead, { command: 'escalate-user', question_id: asked.id, question: 'Which provider?' });
  assert.equal(seatStatus(lead), 'WAITING_USER');
  orch.stopSeatProcess(w1, '');
  assert.equal(db.getQuestionById(asked.id).status, 'CANCELLED');
  assert.equal(seatStatus(lead), 'IDLE');
});

test('B10 mission: a failing goal insert leaves no ACTIVE mission', async () => {
  const { team } = makeTeam();
  assert.throws(
    () =>
      missions.recordUserChatMessage(team.id, '', 'A goal', () => {
        throw new Error('insert failed');
      }),
    /insert failed/
  );
  assert.equal(db.db.prepare(`SELECT COUNT(*) AS n FROM missions WHERE team_id = ?`).get(team.id).n, 0);
  // The next message still starts a mission normally.
  const { created } = missions.recordUserChatMessage(team.id, '', 'A goal', () =>
    db.insertMessage({
      team_id: team.id,
      project_id: '',
      sender_type: 'USER',
      recipient_type: 'SEAT',
      recipient_seat_id: `${team.id}-lead`,
      message_type: 'CHAT',
      content: 'A goal',
    })
  );
  assert.equal(created, true);
  const [m] = db.db.prepare(`SELECT * FROM missions WHERE team_id = ?`).all(team.id);
  assert.ok(m.goal_message_id);
  await drain();
});

test('B10 answer: 202 held while paused', async () => {
  const { team, w1 } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Deploy?' });
  orch.pauseTeam(team.id);
  try {
    calls = [];
    const r = await api('POST', `/api/questions/${question.id}/answer`, { answer: 'Not yet' });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.held, true);
    assert.equal(r.body.question.status, 'ANSWERED');
    await drain();
    assert.deepEqual(calls, [], 'nothing runs while paused');
  } finally {
    orch.resumeTeam(team.id);
  }
  await drain();
  assert.deepEqual(calls.map((c) => c.seat), [w1]);
  // Not paused: 200 without `held`; a repeated answer is an HTTP 409 JSON answer.
  const q2 = (await bus(team, w1, { command: 'ask-user', question: 'Again?' })).question;
  const ok = await api('POST', `/api/questions/${q2.id}/answer`, { answer: 'Yes' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.held, undefined);
  const again = await api('POST', `/api/questions/${q2.id}/answer`, { answer: 'No' });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'question_not_open');
  await drain();
});
