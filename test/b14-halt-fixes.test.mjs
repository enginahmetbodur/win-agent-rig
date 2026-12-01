// B14: pause keeps the result of a finished turn, held turns release in enqueue order, stop is
// scoped to a project, a stop during preparation leaves the seat IDLE, and smaller review fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b14-halt-'));
const UI_TOKEN = 'b14-halt-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = 'b14-halt-shutdown-secret-0123456789';
process.env.RIG_SKIP_CLI_PROBES = '1';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { processBusCommand, sanitizeBusText } = await import('../src/server/bus-commands.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const { createAppServer } = await import('../src/server/index.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
// No real agent CLI can ever be spawned from this file.
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

db.saveAppConfig({
  providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
});

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

const events = [];
runtime.setBroadcaster((ev) => events.push(ev));

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

// Executor seam: every call is recorded; a gate per `project::seat` key holds a turn; an output
// function per seat key (or seat id) answers it. The default answer is a plain 'ok'.
let calls = [];
const gates = new Map();
const outputs = new Map();
const keyOf = (opts) => `${opts.projectId || ''}::${opts.seat.id}`;
orch.setProcessExecutorForTest(async (opts) => {
  calls.push({ seat: opts.seat.id, projectId: opts.projectId || '', prompt: String(opts.rawPromptText || '') });
  const gate = gates.get(keyOf(opts)) || gates.get(opts.seat.id);
  if (gate) await gate.promise;
  const out = outputs.get(keyOf(opts)) || outputs.get(opts.seat.id);
  return out ? out(opts) : 'ok';
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await tick(10);
  }
  return Boolean(fn());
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
  for (const g of gates.values()) g.resolve();
  gates.clear();
  orch.setProcessExecutorForTest(async () => 'ok');
  await settle();
  orch.setProcessExecutorForTest(null);
  orch.setWorkspacePrepWaiter(null);
  setCliResolverForTest(null);
  await app.close();
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam({ workers = 1 } = {}) {
  seq += 1;
  const id = `b14t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true }];
  for (let i = 1; i <= workers; i++) {
    seats.push({ id: `${id}-w${i}`, name: `Worker ${i}`, role: 'Dev', cli: 'claude', model: '' });
  }
  const team = saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
  calls = [];
  gates.clear();
  outputs.clear();
  return { team, lead: `${id}-lead`, w1: `${id}-w1`, w2: `${id}-w2` };
}

function addProject(team, name) {
  const id = `${team.id}-${name}`;
  const dir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  const now = db.nowIso();
  db.db
    .prepare(
      `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`
    )
    .run(id, name, dir, team.id, now, now);
  db.ensureProjectSeatStates(id, team.id);
  return id;
}

function addMission(team, projectId) {
  const id = `mis-${team.id}-${projectId || 'none'}`;
  const now = db.nowIso();
  db.db
    .prepare(
      `INSERT INTO missions (id, team_id, project_id, title, goal_message_id, status, started_at, created_at) VALUES (?, ?, ?, 'goal', '', 'ACTIVE', ?, ?)`
    )
    .run(id, team.id, projectId, now, now);
  return id;
}
const missionStatus = (id) => db.db.prepare(`SELECT status FROM missions WHERE id = ?`).get(id)?.status;

function addTask(team, seatId, projectId = '') {
  const id = `task-${team.id}-${seatId}-${projectId || 'none'}`;
  const now = db.nowIso();
  db.db
    .prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'Build it', 'Build the thing', 'IN_PROGRESS', ?, ?)`
    )
    .run(id, team.id, projectId, seatId, `${team.id}-lead`, now, now);
  return id;
}

const callsFor = (seatId) => calls.filter((c) => c.seat === seatId);
const taskCount = (teamId) => db.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE team_id = ?`).get(teamId).n;

// ---- P1 ---------------------------------------------------------------------------------

test('B14 pause: a report submitted by a turn that ends while paused is recorded, the lead\'s review turn is held and runs on resume', async () => {
  const { team, lead, w1 } = makeTeam();
  const taskId = addTask(team, w1);
  gates.set(w1, deferred());
  outputs.set(w1, () => 'Finished the work, everything is done.');
  const turn = orch.enqueueSeatTurn(w1, 'do the task', { projectId: '', taskId });
  assert.ok(await waitFor(() => callsFor(w1).length === 1));
  orch.pauseTeam(team.id);
  gates.get(w1).resolve();
  await turn;
  // The auto-fallback report ran although the team is paused.
  assert.equal(db.getTaskById(taskId).status, 'COMPLETED');
  const report = db.db
    .prepare(`SELECT 1 FROM messages WHERE team_id = ? AND message_type = 'REPORT'`)
    .get(team.id);
  assert.ok(report, 'the report row was written');
  // The lead's review turn is held, not run.
  assert.equal(orch.heldTurnCount(team.id), 1);
  await tick(60);
  assert.equal(callsFor(lead).length, 0, 'no lead turn while paused');
  orch.resumeTeam(team.id);
  assert.ok(await waitFor(() => callsFor(lead).length === 1), 'the held review turn runs on resume');
  await settle();
});

test('B14 pause: stopped still discards the actions of a finished turn', async () => {
  const { team, lead, w1 } = makeTeam();
  gates.set(lead, deferred());
  outputs.set(lead, () =>
    `assigning\n<rig-action>${JSON.stringify({ command: 'assign-task', to_seat_id: w1, title: 'after-stop', description: 'x' })}</rig-action>`
  );
  const turn = orch.enqueueSeatTurn(lead, 'plan', { projectId: '' });
  assert.ok(await waitFor(() => callsFor(lead).length === 1));
  orch.stopTeamProcesses(team.id, '');
  gates.get(lead).resolve();
  await turn;
  await settle();
  assert.equal(taskCount(team.id), 0, 'the assign-task of the stopped turn did not run');
  assert.equal(callsFor(w1).length, 0);
});

// ---- P2 ---------------------------------------------------------------------------------

test('B14 pause: a turn queued before the pause is released before a turn enqueued during the pause', async () => {
  const { team, w1 } = makeTeam();
  gates.set(w1, deferred());
  const a = orch.enqueueSeatTurn(w1, 'A running', { projectId: '' });
  assert.ok(await waitFor(() => callsFor(w1).length === 1));
  const b = orch.enqueueSeatTurn(w1, 'B queued before pause', { projectId: '' });
  orch.pauseTeam(team.id);
  orch.enqueueSeatTurn(w1, 'C enqueued during pause', { projectId: '' });
  assert.equal(orch.heldTurnCount(team.id), 1, 'C is held at once; B is still queued behind A');
  gates.get(w1).resolve();
  gates.delete(w1);
  await a;
  await b;
  assert.equal(orch.heldTurnCount(team.id), 2, 'B is held when it reaches the head');
  orch.resumeTeam(team.id);
  assert.ok(await waitFor(() => callsFor(w1).length === 3));
  assert.deepEqual(
    callsFor(w1).map((c) => c.prompt),
    ['A running', 'B queued before pause', 'C enqueued during pause']
  );
  await settle();
});

// ---- P3 ---------------------------------------------------------------------------------

test('B14 stop: a stop during turn preparation leaves the seat IDLE and keeps its roster and FYI notices for the next turn', async () => {
  const { team, w1 } = makeTeam();
  db.setSeatPendingRosterNotice(w1, 'ROSTER-NOTICE-B14', '');
  db.appendSeatPendingFyiNotice(w1, 'FYI-NOTICE-B14', '');
  const prep = deferred();
  orch.setWorkspacePrepWaiter((key) => (key === `team:${team.id}` ? prep.promise : null));
  let turn;
  try {
    turn = orch.enqueueSeatTurn(w1, 'first turn', { projectId: '' });
    await tick(30);
    // The turn is still being prepared: it is not registered as active yet.
    orch.stopSeatProcess(w1, '');
    prep.resolve();
    await turn;
  } finally {
    orch.setWorkspacePrepWaiter(null);
  }
  assert.equal(callsFor(w1).length, 0, 'the cancelled turn did not run');
  assert.equal(db.getSeatById(w1, '').status, 'IDLE');
  assert.equal(db.db.prepare(`SELECT pending_roster_notice AS n FROM seats WHERE id = ?`).get(w1).n, 'ROSTER-NOTICE-B14');
  assert.equal(db.db.prepare(`SELECT pending_fyi_notice AS n FROM seats WHERE id = ?`).get(w1).n, 'FYI-NOTICE-B14');
  await orch.enqueueSeatTurn(w1, 'second turn', { projectId: '' });
  assert.equal(callsFor(w1).length, 1);
  assert.match(callsFor(w1)[0].prompt, /ROSTER-NOTICE-B14/);
  assert.match(callsFor(w1)[0].prompt, /FYI-NOTICE-B14/);
  assert.equal(db.db.prepare(`SELECT pending_fyi_notice AS n FROM seats WHERE id = ?`).get(w1).n, '', 'delivered exactly once');
});

// ---- P4 ---------------------------------------------------------------------------------

test('B14 stop: stopping project A leaves project B of the same team running and its held turns intact', async () => {
  const { team, lead } = makeTeam();
  const A = addProject(team, 'a');
  const B = addProject(team, 'b');
  const missionA = addMission(team, A);
  const missionB = addMission(team, B);

  // A turn of B that is running while A is stopped is not touched.
  gates.set(`${B}::${lead}`, deferred());
  const running = orch.enqueueSeatTurn(lead, 'b running', { projectId: B });
  assert.ok(await waitFor(() => calls.some((c) => c.projectId === B)));
  orch.stopTeamProcesses(team.id, A);
  assert.equal(orch.getTeamHalt(team.id, A), 'stopped');
  assert.equal(orch.getTeamHalt(team.id, B), null);
  assert.equal(orch.getTeamHalt(team.id, ''), null);
  assert.equal(missionStatus(missionA), 'STOPPED');
  const stateA = await api('GET', `/api/teams/${team.id}/state?project_id=${A}`);
  const stateB = await api('GET', `/api/teams/${team.id}/state?project_id=${B}`);
  assert.equal(stateA.body.team.halted, 'stopped');
  assert.equal(stateB.body.team.halted, null);
  gates.get(`${B}::${lead}`).resolve();
  gates.clear();
  await running;
  const chatB = db.db
    .prepare(`SELECT 1 FROM messages WHERE team_id = ? AND project_id = ? AND message_type = 'CHAT'`)
    .get(team.id, B);
  assert.ok(chatB, 'the running turn of B finished and posted its reply');
  assert.equal(orch.getTeamHalt(team.id, B), null);

  // An agent-started turn of A is dropped; one of B runs.
  calls = [];
  await orch.enqueueSeatTurn(lead, 'agent turn A', { projectId: A });
  await orch.enqueueSeatTurn(lead, 'agent turn B', { projectId: B });
  assert.deepEqual(calls.map((c) => c.projectId), [B]);

  // Held turns: stopping A drops A's, B's stay.
  orch.resumeTeam(team.id);
  orch.pauseTeam(team.id);
  calls = [];
  orch.enqueueSeatTurn(lead, 'held A', { projectId: A });
  orch.enqueueSeatTurn(lead, 'held B', { projectId: B });
  assert.equal(orch.heldTurnCount(team.id, A), 1);
  assert.equal(orch.heldTurnCount(team.id, B), 1);
  orch.stopTeamProcesses(team.id, A);
  assert.equal(orch.heldTurnCount(team.id, A), 0);
  assert.equal(orch.heldTurnCount(team.id, B), 1, 'B\'s held turn is intact');
  assert.equal(orch.getTeamHalt(team.id, B), 'paused', 'a pause stays team-wide');
  assert.equal(missionStatus(missionB), 'ACTIVE');
  orch.resumeTeam(team.id);
  await settle();
  assert.deepEqual(calls.map((c) => c.prompt), ['held B']);
});

test('B14 stop: a team-wide stop still stops every project', async () => {
  const { team, lead } = makeTeam();
  const A = addProject(team, 'a');
  const B = addProject(team, 'b');
  const missionA = addMission(team, A);
  const missionB = addMission(team, B);
  orch.stopTeamProcesses(team.id, '');
  assert.equal(orch.getTeamHalt(team.id, A), 'stopped');
  assert.equal(orch.getTeamHalt(team.id, B), 'stopped');
  assert.equal(orch.getTeamHalt(team.id, ''), 'stopped');
  assert.equal(missionStatus(missionA), 'STOPPED');
  assert.equal(missionStatus(missionB), 'STOPPED');
  await orch.enqueueSeatTurn(lead, 'agent A', { projectId: A });
  await orch.enqueueSeatTurn(lead, 'agent B', { projectId: B });
  assert.equal(calls.length, 0, 'both projects drop agent turns');
  orch.resumeTeam(team.id);
  assert.equal(orch.getTeamHalt(team.id, A), null);
  assert.equal(orch.getTeamHalt(team.id, B), null);
});

test('B14 stop: a user message in project A clears stopped for A only', async () => {
  const { team, lead } = makeTeam();
  const A = addProject(team, 'a');
  const B = addProject(team, 'b');
  orch.stopTeamProcesses(team.id, A);
  orch.stopTeamProcesses(team.id, B);
  assert.equal(orch.getTeamHalt(team.id, A), 'stopped');
  assert.equal(orch.getTeamHalt(team.id, B), 'stopped');
  await orch.enqueueSeatTurn(lead, 'from the user', { projectId: A, userInitiated: true });
  assert.equal(orch.getTeamHalt(team.id, A), null);
  assert.equal(orch.getTeamHalt(team.id, B), 'stopped');
  assert.deepEqual(calls.map((c) => c.projectId), [A]);
  await orch.enqueueSeatTurn(lead, 'agent B', { projectId: B });
  assert.equal(calls.length, 1, 'B still drops agent turns');
  orch.resumeTeam(team.id);
});

// ---- P5 ---------------------------------------------------------------------------------

test('B14 stop: a stopped seat\'s held turns do not run on resume', async () => {
  const { team, lead, w1, w2 } = makeTeam({ workers: 2 });
  orch.pauseTeam(team.id);
  orch.enqueueSeatTurn(lead, 'lead held', { projectId: '' });
  orch.enqueueSeatTurn(w1, 'w1 held', { projectId: '' });
  orch.enqueueSeatTurn(w2, 'w2 held', { projectId: '' });
  assert.equal(orch.heldTurnCount(team.id), 3);
  orch.stopSeatProcess(w1, '');
  assert.equal(orch.heldTurnCount(team.id), 2, 'the stopped seat\'s held turn was dropped');
  // A held turn whose seat no longer exists is dropped on resume without an error.
  db.db.prepare(`DELETE FROM seats WHERE id = ?`).run(w2);
  assert.doesNotThrow(() => orch.resumeTeam(team.id));
  await settle();
  assert.deepEqual(calls.map((c) => c.prompt), ['lead held']);
});

// ---- P6 ---------------------------------------------------------------------------------

test('B14 routes: stop of an unknown team is a 404', async () => {
  const r = await api('POST', '/api/teams/no-such-team-b14/stop', { project_id: '' });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'team_not_found');
});

// ---- P7 ---------------------------------------------------------------------------------

test('B14 limits: raising the limit starts a waiting turn without waiting for a release', async () => {
  const { team, w1, w2 } = makeTeam({ workers: 2 });
  assert.equal((await api('POST', '/api/config', { config: { limits: { max_concurrent_processes: 1 } } })).status, 200);
  try {
    gates.set(w1, deferred());
    gates.set(w2, deferred());
    const t1 = orch.enqueueSeatTurn(w1, 'first', { projectId: '' });
    assert.ok(await waitFor(() => callsFor(w1).length === 1));
    const t2 = orch.enqueueSeatTurn(w2, 'second', { projectId: '' });
    await tick(80);
    assert.equal(callsFor(w2).length, 0, 'the second turn waits for a slot');
    assert.equal((await api('POST', '/api/config', { config: { limits: { max_concurrent_processes: 4 } } })).status, 200);
    assert.ok(await waitFor(() => callsFor(w2).length === 1), 'it starts while the first turn is still running');
    gates.get(w1).resolve();
    gates.get(w2).resolve();
    await Promise.all([t1, t2]);
  } finally {
    await api('POST', '/api/config', { config: { limits: { max_concurrent_processes: 16 } } });
  }
  assert.equal(team.id.startsWith('b14t'), true);
});

// ---- P8 ---------------------------------------------------------------------------------

test('B14 routes: the team-level project route refuses a nested folder even with allow_nested_repo', async () => {
  const { team } = makeTeam();
  const outer = path.join(tempDir, 'outer-repo');
  const sub = path.join(outer, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const gitEnv = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete gitEnv[k];
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: outer, env: gitEnv, windowsHide: true });
  const before = db.db.prepare(`SELECT project_path FROM teams WHERE id = ?`).get(team.id).project_path;
  for (const flag of [true, false]) {
    const r = await api('POST', `/api/teams/${team.id}/project`, { project_path: sub, allow_nested_repo: flag });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(
      r.body.error,
      'This folder is inside another git repository. Add it as a project and allow the nested repository there.'
    );
  }
  assert.equal(db.db.prepare(`SELECT project_path FROM teams WHERE id = ?`).get(team.id).project_path, before);
});

// ---- P9 ---------------------------------------------------------------------------------

const bus = (team, from, body) => processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body });

test('B14 answer: a failing delivery leaves the question open for a retry', async () => {
  const { team, w1 } = makeTeam();
  const { question } = await bus(team, w1, { command: 'ask-user', question: 'Ship it?' });
  assert.equal(db.getQuestionById(question.id).status, 'ESCALATED_TO_USER');
  db.db.exec(
    `CREATE TRIGGER b14_fail_answer BEFORE INSERT ON messages WHEN NEW.message_type = 'ANSWER' BEGIN SELECT RAISE(ABORT, 'b14 forced failure'); END;`
  );
  try {
    await assert.rejects(() => orch.handleUserQuestionAnswer(question.id, 'Yes, ship.'), /b14 forced failure/);
  } finally {
    db.db.exec(`DROP TRIGGER b14_fail_answer`);
  }
  const after = db.getQuestionById(question.id);
  assert.equal(after.status, 'ESCALATED_TO_USER');
  assert.equal(after.user_answer || '', '');
  // A retry is not a 409 and delivers.
  calls = [];
  const retried = await orch.handleUserQuestionAnswer(question.id, 'Yes, ship.');
  assert.equal(retried.status, 'ANSWERED');
  assert.equal(retried.delivered_to_seat_id, w1);
  await settle();
  assert.equal(callsFor(w1).length, 1);
});

test('B14 answer: delivered_to is absent when nothing was delivered', async () => {
  const { team, lead, w1 } = makeTeam();
  const sub = db.createEphemeralSubagentSeat({
    teamId: team.id,
    projectId: '',
    parentSeat: db.getSeatById(w1, ''),
    name: 'Fwd Sub',
    role: 'Helper',
    cli: 'claude',
    model: '',
    systemPrompt: '',
  });
  const q1 = (await bus(team, sub.id, { command: 'ask-manager', question: 'Delete invoices?' })).question;
  await settle();
  const q2 = (await bus(team, w1, { command: 'ask-manager', question: 'Sub asks: delete invoices?', forward_question_id: q1.id })).question;
  await settle();
  await bus(team, lead, { command: 'escalate-user', question_id: q2.id, question: 'Delete invoices?' });
  // The lead answers the origin directly; the later user answer finds the asker's question closed.
  await bus(team, lead, { command: 'answer-agent', question_id: q1.id, answer: 'Archive only.' });
  await settle();
  calls = [];
  const result = await orch.handleUserQuestionAnswer(q2.id, 'Never delete.');
  assert.equal(result.status, 'ANSWERED');
  assert.equal('delivered_to_seat_id' in result, false);
  assert.equal('delivered' in result, false);
  await settle();
  assert.deepEqual(calls, []);
});

// ---- P10 --------------------------------------------------------------------------------

test('B14 sanitise: an emoji at the cut is not split', () => {
  const text = `${'a'.repeat(3999)}\u{1F600}tail`;
  const out = sanitizeBusText(text, 4000);
  assert.equal(out, `${'a'.repeat(3999)}…`);
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out), false, 'no lone high surrogate');
  // An emoji that fits whole is kept.
  const fits = sanitizeBusText(`${'a'.repeat(3998)}\u{1F600}tail`, 4000);
  assert.equal(fits, `${'a'.repeat(3998)}\u{1F600}…`);
  assert.equal(sanitizeBusText('short', 4000), 'short');
});

// ---- P11 --------------------------------------------------------------------------------

test('B14 mission: removing a seat rechecks the missions of all the team\'s projects', async () => {
  const { team, w1 } = makeTeam();
  const A = addProject(team, 'a');
  const B = addProject(team, 'b');
  const missionA = addMission(team, A);
  const missionB = addMission(team, B);
  // Nothing is running or open, so every ACTIVE mission is idle; only a recheck ends them.
  orch.stopSeatProcess(w1);
  assert.ok(await waitFor(() => missionStatus(missionA) !== 'ACTIVE' && missionStatus(missionB) !== 'ACTIVE'));
});
