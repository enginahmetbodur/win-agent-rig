import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-integration-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-integration-token-0123456789';

const { db, nowIso, getSeatById, getTaskById, saveAppConfig } = await import('../src/server/db.mjs');
const { enqueueSeatTurn, setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { isAgyCliFailureText, setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const { WORKTREE_UNAVAILABLE } = await import('../src/server/workspace.mjs');

const executorCalls = [];
function recordingExecutor(args) {
  executorCalls.push({ seatId: args.seat.id, cwd: args.workDir, cli: args.cliToRun });
  return Promise.resolve('done');
}

const startedPids = new Set();

test.after(() => {
  setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  for (const pid of startedPids) {
    try {
      process.kill(pid, 0);
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {}
  }
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}
});

function git(cwd, args) {
  const resolved = path.resolve(cwd);
  assert.ok(
    resolved.toLowerCase().startsWith(path.resolve(tempDir).toLowerCase() + path.sep),
    `refusing to run git outside the test temp dir: ${resolved}`
  );
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', '-c', 'commit.gpgsign=false', ...args],
    { cwd: resolved, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function makeRepo(name) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function insertTeam(teamId, projectPath, { useWorktrees }) {
  db.prepare(
    `INSERT INTO teams (id, name, project_path, lead_seat_id, use_worktrees, created_at) VALUES (?, ?, ?, '', ?, ?)`
  ).run(teamId, `Team ${teamId}`, projectPath, useWorktrees ? 1 : 0, nowIso());
}

function insertSeat(seatId, teamId, { isLead = false, worktreePath = '', cli = 'claude', model = 'claude-opus-5-5' } = {}) {
  db.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase, current_action, system_prompt, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'IDLE', 'IDLE', 'Ready (Idle)', '', ?)`
  ).run(seatId, teamId, `Seat ${seatId}`, isLead ? 'Lead' : 'Dev', cli, model, isLead ? 1 : 0, worktreePath, nowIso());
}

function insertProject(projectId, teamId, projectPath, { useWorktrees }) {
  db.prepare(
    `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(projectId, `Project ${projectId}`, projectPath, teamId, useWorktrees ? 1 : 0, nowIso(), nowIso());
}

function insertSeatState(projectId, seatId, worktreePath) {
  db.prepare(
    `INSERT INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, updated_at)
     VALUES (?, ?, ?, 0, '', 'IDLE', 'IDLE', 'Ready (Idle)', ?)`
  ).run(projectId, seatId, worktreePath, nowIso());
}

function configure({ agy = false, failover = false } = {}) {
  saveAppConfig({
    providers: { agy: { enabled: agy }, claude: { enabled: true }, codex: { enabled: true } },
    failover: failover
      ? { enabled: true, auto_reroute: false, priority: ['agy', 'claude', 'codex'], turn_timeout_ms: 60000 }
      : { enabled: false, auto_reroute: false, turn_timeout_ms: 60000 },
  });
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// Item 1 — a failed worktree fails the turn (S6)
// ---------------------------------------------------------------------------------------------

test('worker turn fails with worktree unavailable when its worktree could not be created', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('s6-fail');
  insertTeam('team-s6', repo, { useWorktrees: true });
  insertSeat('s6-lead', 'team-s6', { isLead: true, worktreePath: repo });
  // The base seat row still carries the project path; the project-scoped state stores '' (the
  // prep result for a worktree that could not be created). '' must win over the base path.
  insertSeat('s6-worker', 'team-s6', { worktreePath: repo });
  insertProject('proj-s6', 'team-s6', repo, { useWorktrees: true });
  insertSeatState('proj-s6', 's6-lead', repo);
  insertSeatState('proj-s6', 's6-worker', '');
  // The turn now retries the prep once (H1); keep it failing: the seat branch is checked out in
  // another worktree, so `git worktree add` cannot succeed.
  git(repo, ['worktree', 'add', '-q', '-b', 'rig/team-s6/s6-worker', path.join(tempDir, 's6-fail-elsewhere')]);

  assert.equal(getSeatById('s6-worker', 'proj-s6').worktree_path, '', 'stored empty path is kept');

  db.prepare(
    `INSERT INTO tasks (id, team_id, project_id, title, description, assigned_seat_id, status, created_at, updated_at)
     VALUES ('task-s6', 'team-s6', 'proj-s6', 'S6 task', 'work', 's6-worker', 'IN_PROGRESS', ?, ?)`
  ).run(nowIso(), nowIso());

  const before = executorCalls.length;
  await enqueueSeatTurn('s6-worker', 'do the work', { projectId: 'proj-s6', taskId: 'task-s6' });

  assert.equal(executorCalls.length, before, 'no CLI process was started');
  assert.notEqual(getTaskById('task-s6').status, 'COMPLETED', 'the task is not marked completed');
  const seat = getSeatById('s6-worker', 'proj-s6');
  assert.equal(seat.status, 'ERROR');
  assert.ok(
    seat.current_action.startsWith(WORKTREE_UNAVAILABLE),
    `action text starts with "${WORKTREE_UNAVAILABLE}": ${seat.current_action}`
  );
  assert.equal(fs.existsSync(path.join(repo, '.rig-seats', 'team-s6', 's6-worker')), false);
});

test('worker turn also fails when its stored worktree directory no longer exists', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('s6-missing');
  insertTeam('team-s6m', repo, { useWorktrees: true });
  insertSeat('s6m-worker', 'team-s6m', { worktreePath: path.join(repo, '.rig-worktrees', 'gone') });
  // The turn now retries the prep once (H1); keep it failing (branch checked out elsewhere).
  git(repo, ['worktree', 'add', '-q', '-b', 'rig/team-s6m/s6m-worker', path.join(tempDir, 's6-missing-elsewhere')]);

  const before = executorCalls.length;
  await enqueueSeatTurn('s6m-worker', 'do the work', {});
  assert.equal(executorCalls.length, before, 'no CLI process was started');
  const seat = getSeatById('s6m-worker');
  assert.equal(seat.status, 'ERROR');
  assert.ok(seat.current_action.startsWith(WORKTREE_UNAVAILABLE), seat.current_action);
});

test('lead turn still runs in the project path', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('s6-lead');
  insertTeam('team-s6l', repo, { useWorktrees: true });
  insertSeat('s6l-lead', 'team-s6l', { isLead: true, worktreePath: '' });
  insertProject('proj-s6l', 'team-s6l', repo, { useWorktrees: true });
  insertSeatState('proj-s6l', 's6l-lead', repo);

  await enqueueSeatTurn('s6l-lead', 'plan the work', { projectId: 'proj-s6l' });
  const call = executorCalls.findLast((c) => c.seatId === 's6l-lead');
  assert.ok(call, 'executor was called');
  assert.ok(samePath(call.cwd, repo), `cwd ${call.cwd}`);
  assert.notEqual(getSeatById('s6l-lead', 'proj-s6l').status, 'ERROR');
});

test('non-worktree team worker still runs in the project path', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('s6-nowt');
  insertTeam('team-s6n', repo, { useWorktrees: false });
  insertSeat('s6n-worker', 'team-s6n', { worktreePath: '' });

  await enqueueSeatTurn('s6n-worker', 'do the work', {});
  const call = executorCalls.findLast((c) => c.seatId === 's6n-worker');
  assert.ok(call, 'executor was called');
  assert.ok(samePath(call.cwd, repo), `cwd ${call.cwd}`);
  assert.notEqual(getSeatById('s6n-worker').status, 'ERROR');
});

test('project change on a worktree team: worker is never pre-set to the project path; a prep error is stored on the seat', async (t) => {
  const { createAppServer } = await import('../src/server/index.mjs');
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  t.after(() => app.close());

  const oldDir = path.join(tempDir, 'ix-old');
  fs.mkdirSync(oldDir, { recursive: true });
  const repo = makeRepo('ix-repo');
  insertTeam('team-ix', oldDir, { useWorktrees: true });
  insertSeat('ix-lead', 'team-ix', { isLead: true, worktreePath: oldDir });
  insertSeat('ix-worker', 'team-ix', { worktreePath: '' });
  // The worker's branch is checked out elsewhere, so its worktree cannot be created.
  git(repo, ['worktree', 'add', '-q', '-b', 'rig/team-ix/ix-worker', path.join(tempDir, 'ix-elsewhere')]);

  const res = await fetch(`http://127.0.0.1:${port}/api/teams/team-ix/project`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    body: JSON.stringify({ project_path: repo }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(getSeatById('ix-worker').worktree_path, '', 'worker not pre-set to the project path');
  assert.ok(samePath(getSeatById('ix-lead').worktree_path, repo), 'lead pre-set to the project path');

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !getSeatById('ix-worker').current_action.startsWith(WORKTREE_UNAVAILABLE)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const worker = getSeatById('ix-worker');
  assert.ok(worker.current_action.startsWith(WORKTREE_UNAVAILABLE), worker.current_action);
  assert.equal(worker.worktree_path, '');
});

// ---------------------------------------------------------------------------------------------
// Item 3 — assertInside guards the .rig-seats meta directory (G4)
// ---------------------------------------------------------------------------------------------

test('a seat id that escapes .rig-seats fails the turn before any file is written', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const proj = path.join(tempDir, 'g4-project');
  fs.mkdirSync(proj, { recursive: true });
  insertTeam('team-g4', proj, { useWorktrees: false });
  // Injected directly: the API would reject this id. path.join(proj, '.rig-seats', 'team-g4', '..')
  // resolves to the .rig-seats root itself.
  insertSeat('..', 'team-g4', { isLead: true, worktreePath: proj });

  const before = executorCalls.length;
  await enqueueSeatTurn('..', 'escape', {});
  assert.equal(executorCalls.length, before, 'no CLI process was started');
  assert.equal(fs.existsSync(path.join(proj, '.rig-seats', 'mcp.json')), false, 'nothing written at the root');
  assert.equal(fs.existsSync(path.join(proj, '.rig-seats', 'team-g4')), false, 'no meta dir created');
  assert.equal(getSeatById('..').status, 'ERROR');
});

// ---------------------------------------------------------------------------------------------
// Item 6 — agy-specific CLI failure text in an exit-0 result
// ---------------------------------------------------------------------------------------------

test('isAgyCliFailureText matches only short agy failure messages', () => {
  assert.equal(isAgyCliFailureText('This version is no longer supported.'), true);
  assert.equal(isAgyCliFailureText('Update required: please run "agy update" to continue.'), true);
  assert.equal(isAgyCliFailureText('please run agy update'), true);
  assert.equal(isAgyCliFailureText('Error: failed to start conversation: backend returned an empty conversation id'), true);
  assert.equal(isAgyCliFailureText(`  ${'x'.repeat(380)} no longer supported  `), true, 'trimmed length counts');
  assert.equal(isAgyCliFailureText(`${'a'.repeat(1000)} no longer supported ${'b'.repeat(1000)}`), false);
  assert.equal(isAgyCliFailureText('Please log in before running the tool.'), false);
  assert.equal(isAgyCliFailureText('not logged in'), false);
  assert.equal(isAgyCliFailureText(''), false);
  assert.equal(isAgyCliFailureText(null), false);
});

function writeFakeAgy() {
  const file = path.join(tempDir, 'fake-agy.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';
import path from 'node:path';
fs.appendFileSync(path.join(process.cwd(), 'fake-agy-calls.log'), 'agy\\n');
const response = process.env.FAKE_AGY_RESPONSE || '';
process.stdout.write(JSON.stringify({ event: 'result', result: { response } }) + '\\n', () => process.exit(0));
`,
    'utf8'
  );
  return file;
}

function writeFakeFailoverCli() {
  const file = path.join(tempDir, 'fake-failover.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';
import path from 'node:path';
fs.appendFileSync(path.join(process.cwd(), 'fake-failover-calls.log'), 'failover\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'failover ok' }) + '\\n';
  process.stdout.write(line, () => process.exit(0));
});
`,
    'utf8'
  );
  return file;
}

function countLines(file) {
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length;
}

test('agy exit-0 results: failure messages fail over, a long answer is success', async (t) => {
  setProcessExecutorForTest(null);
  const agyTarget = { command: process.execPath, prefixArgs: [writeFakeAgy()] };
  const failoverTarget = { command: process.execPath, prefixArgs: [writeFakeFailoverCli()] };
  setCliResolverForTest({ agy: agyTarget, claude: failoverTarget, codex: failoverTarget });
  t.after(() => {
    setCliResolverForTest(null);
    delete process.env.FAKE_AGY_RESPONSE;
  });

  const proj = path.join(tempDir, 'agy-project');
  fs.mkdirSync(proj, { recursive: true });
  insertTeam('team-agy', proj, { useWorktrees: false });
  const agyLog = path.join(proj, 'fake-agy-calls.log');
  const failoverLog = path.join(proj, 'fake-failover-calls.log');

  const failures = [
    'This version of agy is no longer supported.',
    'Please run "agy update" to continue.',
    'Error: failed to start conversation: backend returned an empty conversation id',
  ];
  for (const [i, message] of failures.entries()) {
    await t.test(`agy failure text fails over: ${message}`, async () => {
      configure({ agy: true, failover: true });
      const seatId = `agy-fail-${i}`;
      insertSeat(seatId, 'team-agy', { isLead: true, worktreePath: proj, cli: 'agy', model: 'gemini-4-neon-high' });
      process.env.FAKE_AGY_RESPONSE = message;
      const agyBefore = countLines(agyLog);
      const failoverBefore = countLines(failoverLog);
      await enqueueSeatTurn(seatId, 'do work', {});
      assert.equal(countLines(agyLog), agyBefore + 1, 'agy was spawned');
      assert.equal(countLines(failoverLog), failoverBefore + 1, 'failover spawned the next provider');
      const logs = db.prepare(`SELECT summary FROM activity_logs WHERE seat_id = ?`).all(seatId);
      assert.ok(logs.some((l) => /Automatic Failover/.test(l.summary)), 'failover was logged');
    });
  }

  await t.test('a 2 000-character agy answer containing "no longer supported" is success', async () => {
    configure({ agy: true, failover: true });
    const seatId = 'agy-long-answer';
    insertSeat(seatId, 'team-agy', { isLead: true, worktreePath: proj, cli: 'agy', model: 'gemini-4-neon-high' });
    const answer = `${'a'.repeat(990)} the old flag is no longer supported ${'b'.repeat(974)}`;
    assert.ok(answer.length >= 2000);
    process.env.FAKE_AGY_RESPONSE = answer;
    const failoverBefore = countLines(failoverLog);
    await enqueueSeatTurn(seatId, 'do work', {});
    assert.equal(countLines(failoverLog), failoverBefore, 'no failover');
    assert.notEqual(getSeatById(seatId).status, 'ERROR');
  });
});
