import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b9-missions-'));
const UI_TOKEN = 'b9-missions-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = 'b9-missions-shutdown-secret-0123456789';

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
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

db.saveAppConfig({
  providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
});

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

// Every broadcast is recorded (no WebSocket client is needed in these tests).
const events = [];
runtime.setBroadcaster((ev) => events.push(ev));

// Scripted executor: per seat, a list of replies (string or function of the prompt); default ack.
const ACK = 'Ack.\n<rig-action>{"command":"status"}</rig-action>';
let scripts = new Map();
let gate = null;
const seen = [];
orch.setProcessExecutorForTest(async (opts) => {
  if (gate) await gate;
  const id = opts.seat.id;
  const prompt = String(opts.promptToSend || '');
  seen.push({ seat: id, prompt });
  const list = scripts.get(id) || [];
  const next = list.length ? list.shift() : ACK;
  return typeof next === 'function' ? next(prompt) : next;
});

function holdTurns() {
  let release;
  gate = new Promise((r) => (release = r));
  return () => {
    gate = null;
    release();
  };
}

async function settle() {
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
  gate = null;
  await settle();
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
  const id = `b9t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const team = saveTeam({
    id,
    name: `Team ${id}`,
    description: '',
    project_path: projDir,
    use_worktrees: false,
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true },
      { id: `${id}-w1`, name: 'Worker 1', role: 'Dev', cli: 'claude', model: '' },
    ],
  });
  scripts = new Map();
  return { team, lead: `${id}-lead`, w1: `${id}-w1` };
}

const missionsOf = (teamId) => db.db.prepare(`SELECT * FROM missions WHERE team_id = ? ORDER BY started_at`).all(teamId);
const chat = (team, message) => api('POST', `/api/teams/${team.id}/chat`, { project_id: '', message });
const taskIdIn = (prompt) => (prompt.match(/`(task-[0-9a-f]{8})`/) || [])[1];

test('B9 start: a user chat message to an idle team creates an ACTIVE mission with the stripped title and goal_message_id', async () => {
  const { team } = makeTeam();
  const release = holdTurns();
  try {
    const r = await chat(team, '## **Build** the `login` page\nwith remember-me');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [m] = missionsOf(team.id);
    assert.match(m.id, /^mis-[0-9a-f]{8}$/);
    assert.equal(m.status, 'ACTIVE');
    assert.equal(m.title, 'Build the login page');
    assert.equal(m.goal_message_id, r.body.message.id);
    assert.equal(r.body.message.mission_id, m.id);
    assert.ok(m.started_at);
    assert.equal(m.ended_at, '');
  } finally {
    release();
  }
  await settle();
});

test('B9 follow-up: a second user message while the mission is ACTIVE creates no new mission and carries its mission_id', async () => {
  const { team } = makeTeam();
  const release = holdTurns();
  try {
    await chat(team, 'First goal');
    const r2 = await chat(team, 'Also add a footer');
    const all = missionsOf(team.id);
    assert.equal(all.length, 1);
    assert.equal(r2.body.message.mission_id, all[0].id);
    assert.notEqual(all[0].goal_message_id, r2.body.message.id);
  } finally {
    release();
  }
  await settle();
});

test('B9 membership: tasks, questions and agent messages created during the mission carry its mission_id', async () => {
  const { team, lead, w1 } = makeTeam();
  const release = holdTurns();
  let qId = '';
  try {
    await chat(team, 'Goal');
    const [m] = missionsOf(team.id);
    const assigned = await processBusCommand({ command: 'assign-task', team_id: team.id, project_id: '', from_seat_id: lead, to_seat_id: w1, title: 'T', description: 'D' });
    assert.equal(assigned.task.mission_id, m.id);
    const asked = await processBusCommand({ command: 'ask-user', team_id: team.id, project_id: '', from_seat_id: w1, question: 'OK?' });
    qId = asked.question.id;
    assert.equal(asked.question.mission_id, m.id);
    const msgs = db.getTeamMessages(team.id, 50, '');
    for (const type of ['TASK_ASSIGN', 'ESCALATION']) {
      assert.equal(msgs.find((x) => x.message_type === type).mission_id, m.id, type);
    }
    assert.ok(db.getTeamTasks(team.id, '').every((t) => t.mission_id === m.id));
    assert.ok(db.getTeamQuestions(team.id, '').every((q) => q.mission_id === m.id));
  } finally {
    release();
  }
  await settle();
  await orch.handleUserQuestionAnswer(qId, 'yes');
  await settle();
});

test('B9 end: the mission stays ACTIVE between the lead turn that assigns a task and the worker turn; it ends DONE after the worker reports and the lead\'s review turn settles, with result_message_id = the lead\'s last chat reply', async () => {
  const { team, lead, w1 } = makeTeam();
  const statusWhenWorkerRan = [];
  scripts.set(lead, [
    `Assigning.\n<rig-action>{"command":"assign-task","to_seat_id":"${w1}","title":"Do it","description":"Details"}</rig-action>`,
    'All done: the page is built.',
  ]);
  scripts.set(w1, [
    (prompt) => {
      statusWhenWorkerRan.push(missionsOf(team.id)[0].status);
      return `Finished.\n<rig-action>{"command":"submit-report","task_id":"${taskIdIn(prompt)}","summary":"done","changed_files":[]}</rig-action>`;
    },
  ]);
  await chat(team, 'Build it');
  await settle();
  assert.deepEqual(statusWhenWorkerRan, ['ACTIVE']);
  const [m] = missionsOf(team.id);
  assert.equal(m.status, 'DONE');
  assert.ok(m.ended_at);
  const result = db.getTeamMessages(team.id, 50, '').find((x) => x.id === m.result_message_id);
  assert.equal(result.content, 'All done: the page is built.');
  assert.equal(result.sender_type, 'SEAT');
  assert.equal(result.recipient_type, 'USER');
});

test('B9 end: an open question keeps the mission ACTIVE; answering it and letting the turns settle ends it', async () => {
  const { team, lead } = makeTeam();
  scripts.set(lead, [
    'Need a decision.\n<rig-action>{"command":"escalate-user","question":"Which DB?"}</rig-action>',
    'Using SQLite. Done.',
  ]);
  await chat(team, 'Set up storage');
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'ACTIVE');
  const q = db.getTeamQuestions(team.id, '').find((x) => x.status === 'ESCALATED_TO_USER');
  const r = await api('POST', `/api/questions/${q.id}/answer`, { answer: 'SQLite' });
  assert.equal(r.status, 200);
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'DONE');
});

test('B9 end: a mission that goes idle with an open task ends INCOMPLETE', async () => {
  const { team, lead, w1 } = makeTeam();
  scripts.set(lead, [`Assigning.\n<rig-action>{"command":"assign-task","to_seat_id":"${w1}","title":"Half","description":"D"}</rig-action>`]);
  scripts.set(w1, ['Still working.\n<rig-action>{"command":"status"}</rig-action>']);
  await chat(team, 'Do half');
  await settle();
  const [m] = missionsOf(team.id);
  assert.equal(m.status, 'INCOMPLETE');
  assert.equal(db.getTeamTasks(team.id, '')[0].status, 'IN_PROGRESS');
});

test('B9 stop: stopping the team ends the mission as STOPPED', async () => {
  const { team } = makeTeam();
  const release = holdTurns();
  try {
    await chat(team, 'Long job');
    const r = await api('POST', `/api/teams/${team.id}/stop`, { project_id: '' });
    assert.equal(r.status, 200);
    const [m] = missionsOf(team.id);
    assert.equal(m.status, 'STOPPED');
    assert.ok(m.ended_at);
  } finally {
    release();
  }
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'STOPPED');
  assert.equal(missionsOf(team.id).length, 1);
});

test('B9 paused: a held turn keeps the mission ACTIVE', async () => {
  const { team } = makeTeam();
  assert.equal((await api('POST', `/api/teams/${team.id}/pause`, {})).status, 200);
  const r = await chat(team, 'Paused goal');
  assert.equal(r.status, 202);
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'ACTIVE');
  assert.equal((await api('POST', `/api/teams/${team.id}/resume`, {})).status, 200);
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'DONE');
});

test('B9 next: the first user message after a mission ended starts a new mission', async () => {
  const { team } = makeTeam();
  await chat(team, 'One');
  await settle();
  assert.equal(missionsOf(team.id)[0].status, 'DONE');
  const r = await chat(team, 'Two');
  await settle();
  const all = missionsOf(team.id);
  assert.equal(all.length, 2);
  assert.notEqual(all[1].id, all[0].id);
  assert.equal(all[1].title, 'Two');
  assert.equal(r.body.message.mission_id, all[1].id);
});

test('B9 state: /state returns mission and missions, and MISSION_UPDATED is broadcast on create and on end', async () => {
  const { team } = makeTeam();
  const before = events.length;
  await chat(team, 'Stateful goal');
  await settle();
  const r = await api('GET', `/api/teams/${team.id}/state`);
  assert.equal(r.status, 200);
  const [m] = missionsOf(team.id);
  assert.equal(r.body.mission.id, m.id);
  assert.equal(r.body.mission.status, 'DONE');
  assert.deepEqual(r.body.missions.map((x) => x.id), [m.id]);
  assert.ok(r.body.messages.every((x) => 'mission_id' in x));
  const updates = events.slice(before).filter((e) => e.type === 'MISSION_UPDATED' && e.team_id === team.id);
  assert.deepEqual(updates.map((e) => e.payload.status), ['ACTIVE', 'DONE']);
  assert.equal(updates[0].project_id, '');
  assert.ok(updates[0].timestamp);
});

test('B9 startup: an ACTIVE mission with nothing running and no open question is closed at start; one with an open question stays ACTIVE', async () => {
  const a = makeTeam().team;
  const b = makeTeam().team;
  const now = new Date().toISOString();
  const ins = db.db.prepare(`INSERT INTO missions (id, team_id, project_id, title, status, started_at, created_at) VALUES (?, ?, '', 'x', 'ACTIVE', ?, ?)`);
  ins.run('mis-start001', a.id, now, now);
  ins.run('mis-start002', b.id, now, now);
  db.db
    .prepare(
      `INSERT INTO questions (id, team_id, project_id, from_seat_id, to_seat_id, escalated_to_user, question_text, status, created_at)
       VALUES ('q-start-b', ?, '', ?, 'USER', 1, 'Open?', 'ESCALATED_TO_USER', ?)`
    )
    .run(b.id, `${b.id}-lead`, now);
  missions.reconcileMissionsAtStart();
  assert.equal(missions.getMissionById('mis-start001').status, 'DONE');
  assert.equal(missions.getMissionById('mis-start002').status, 'ACTIVE');
});

test('B9 migration: v8 database upgrades to v9 (and on to the latest)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { runMigrations, hasColumn, LATEST_SCHEMA_VERSION } = await import('../src/server/migrations.mjs');
  assert.equal(LATEST_SCHEMA_VERSION, 10);
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(`
      CREATE TABLE messages (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, content TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT);
      CREATE TABLE questions (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT, direct_to_user INTEGER NOT NULL DEFAULT 0, origin_question_id TEXT NOT NULL DEFAULT '');
      CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_version (version, applied_at) VALUES (8, '2026-11-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('k1', 't', 'IN_PROGRESS');
    `);
    assert.equal(runMigrations(mem), 10);
    for (const t of ['messages', 'tasks', 'questions']) assert.ok(hasColumn(mem, t, 'mission_id'), t);
    for (const c of ['id', 'team_id', 'project_id', 'title', 'goal_message_id', 'status', 'started_at', 'ended_at', 'result_message_id', 'created_at']) {
      assert.ok(hasColumn(mem, 'missions', c), c);
    }
    assert.equal(mem.prepare(`SELECT mission_id FROM tasks WHERE id = 'k1'`).get().mission_id, '');
    assert.ok(mem.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_missions_scope'`).get());
    assert.equal(runMigrations(mem), 10);
  } finally {
    mem.close();
  }
});

test('B9 forward fallback: a forwarded question whose asker is gone frees the forwarding seat with an FYI', async () => {
  const { team, lead, w1 } = makeTeam();
  const sub = db.createEphemeralSubagentSeat({ teamId: team.id, projectId: '', parentSeat: db.getSeatById(w1, ''), name: 'Gone Sub', role: 'H', cli: 'claude', model: '', systemPrompt: '' });
  const bus = (from, body) => processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body });
  const q1 = (await bus(sub.id, { command: 'ask-manager', question: 'Delete?' })).question;
  await settle();
  const q2 = (await bus(w1, { command: 'ask-manager', question: 'Sub asks: delete?', forward_question_id: q1.id })).question;
  await settle();
  await bus(lead, { command: 'escalate-user', question_id: q2.id, question: 'Delete old data?' });
  db.closeEphemeralSeat(sub.id, '', 'closed');
  const updated = await orch.handleUserQuestionAnswer(q2.id, 'Archive only');
  assert.equal(updated.delivered_to_seat_id, lead);
  assert.equal(db.getQuestionById(q1.id).status, 'ANSWERED');
  assert.equal(db.getSeatById(w1, '').status, 'IDLE');
  await settle();
  seen.length = 0;
  await orch.enqueueSeatTurn(w1, 'next', { projectId: '' });
  await settle();
  const workerPrompt = seen.find((s) => s.seat === w1).prompt;
  assert.ok(workerPrompt.includes('but Gone Sub is gone'), workerPrompt);
});
