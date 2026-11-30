import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-integration-'));
const UI_TOKEN = 'b2-integration-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = 'b2-integration-shutdown-secret-0123456789';
// Variables an agent toolchain relies on, and server-only ones that must never reach an agent.
process.env.JAVA_HOME = path.join(tempDir, 'fake-jdk');
process.env.RIG_SOMETHING_ELSE = 'server-only';

const { createAppServer } = await import('../src/server/index.mjs');
const { db, saveAppConfig, getAppConfig, getTeamById, getSeatById, getTeamActivityLogs, AGY_MODEL_ALIASES: dbAliases } =
  await import('../src/server/db.mjs');
const { AGY_MODEL_ALIASES: storeAliases } = await import('../src/server/team-store.mjs');
const { enqueueSeatTurn, setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { issueSeatToken, resolveSeatToken } = await import('../src/server/seat-tokens.mjs');
const { buildChildEnv } = await import('../src/server/child-env.mjs');
const runtime = await import('../src/server/runtime.mjs');

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
// Connection: close — the server runs in this process and these tests block the shared event loop
// with synchronous git (makeRepo / addWorktree) between requests; a pooled keep-alive socket can
// then be closed by the server's keep-alive timer just as the next request is written
// (ECONNRESET under parallel load, seen even with the server-side cleanup fully async).
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN, Connection: 'close' };

test.after(async () => {
  setProcessExecutorForTest(null);
  await app.close();
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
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

function addWorktree(repo, seatId) {
  const wt = path.join(repo, '.rig-worktrees', seatId);
  git(repo, ['worktree', 'add', '-q', '-b', `rig/test/${seatId}`, wt]);
  db.prepare(`UPDATE seats SET worktree_path = ? WHERE id = ?`).run(wt, seatId);
  return wt;
}

async function createTeam(id, { workers = [], projectPath } = {}) {
  const projDir = projectPath || path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [
    { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true },
    ...workers.map((w) => ({ id: w, name: w, role: 'Dev', cli: 'claude', model: 'claude-opus-5-5' })),
  ];
  const res = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id, name: `Squad ${id}`, project_path: projDir, use_worktrees: false, seats }),
  });
  assert.equal(res.status, 200, await res.text());
  return { teamId: id, leadId: `${id}-lead`, projDir };
}

function insertTask(id, teamId, seatId) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
     VALUES (?, ?, '', ?, '', ?, '', 'IN_PROGRESS', ?, ?)`
  ).run(id, teamId, seatId, `Task ${id}`, now, now);
}

async function captureEnv(seatId) {
  const calls = [];
  setProcessExecutorForTest(async (args) => {
    calls.push(args);
    return 'OK';
  });
  try {
    await enqueueSeatTurn(seatId, 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.ok(calls.length >= 1, 'the executor ran');
  return calls[0].env;
}

// ---- item 2: child environment policy --------------------------------------------------------

const NEVER = ['RIG_SHUTDOWN_SECRET', 'RIG_PARENT_PID', 'RIG_DB_PATH', 'PORT', 'NVIDIA_API_KEY', 'RIG_BUS_TOKEN'];

function sampleBase() {
  return {
    Path: 'C:\\bin',
    PATH: 'C:\\other',
    JAVA_HOME: 'C:\\jdk',
    rig_shutdown_secret: 'x',
    RIG_PARENT_PID: '1',
    Rig_Db_Path: 'db',
    port: '8080',
    NVIDIA_API_KEY: 'nv',
    RIG_BUS_TOKEN: UI_TOKEN,
    RIG_SOMETHING_ELSE: 'no',
    RIG_TEAM_ID: 'from-base',
    FORCE_COLOR: '1',
  };
}

test('child env inherit: keeps toolchain vars, drops never-pass names and foreign RIG_ vars', () => {
  const env = buildChildEnv(sampleBase(), { RIG_BUS_TOKEN: 'rst_seat', RIG_TEAM_ID: 'team-a' }, [], {
    policy: 'inherit',
  });
  assert.equal(env.JAVA_HOME, 'C:\\jdk');
  for (const name of NEVER) {
    const hits = Object.keys(env).filter((k) => k.toUpperCase() === name);
    if (name === 'RIG_BUS_TOKEN') assert.deepEqual(hits.map((k) => env[k]), ['rst_seat']);
    else assert.deepEqual(hits, [], `${name} must not pass`);
  }
  assert.equal(Object.keys(env).some((k) => k.toUpperCase() === 'RIG_SOMETHING_ELSE'), false);
  assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'), ['PATH']);
  assert.equal(env.FORCE_COLOR, '0');
  assert.equal(env.RIG_TEAM_ID, 'team-a', 'rigVars win');
});

test('child env minimal: the allow-list drops JAVA_HOME; minimal is the default of buildChildEnv', () => {
  for (const opts of [{ policy: 'minimal' }, undefined]) {
    const env = buildChildEnv(sampleBase(), { RIG_BUS_TOKEN: 'rst_seat' }, [], opts);
    assert.equal(env.JAVA_HOME, undefined);
    assert.equal(env.RIG_BUS_TOKEN, 'rst_seat');
    assert.equal(env.RIG_SOMETHING_ELSE, undefined);
    assert.ok(env.PATH);
  }
});

test('security.child_env config: default inherit, validated on save', () => {
  assert.equal(getAppConfig().security.child_env, 'inherit');
  saveAppConfig({ security: { child_env: 'minimal' } });
  assert.equal(getAppConfig().security.child_env, 'minimal');
  saveAppConfig({ security: { child_env: 'bogus' } });
  assert.equal(getAppConfig().security.child_env, 'minimal', 'an invalid value keeps the current one');
  saveAppConfig({ security: { child_env: 'inherit' } });
  assert.equal(getAppConfig().security.child_env, 'inherit');
});

test('the executor env follows security.child_env; RIG_BUS_TOKEN is always the seat token', async () => {
  const { leadId } = await createTeam('team-env');
  saveAppConfig({ security: { child_env: 'inherit' } });
  let env = await captureEnv(leadId);
  assert.equal(env.JAVA_HOME, process.env.JAVA_HOME, 'inherit passes JAVA_HOME');
  assert.equal(env.RIG_SOMETHING_ELSE, undefined);
  assert.match(env.RIG_BUS_TOKEN, /^rst_[0-9a-f]{64}$/);
  assert.notEqual(env.RIG_BUS_TOKEN, UI_TOKEN);

  saveAppConfig({ security: { child_env: 'minimal' } });
  try {
    env = await captureEnv(leadId);
    assert.equal(env.JAVA_HOME, undefined, 'minimal drops JAVA_HOME');
    assert.match(env.RIG_BUS_TOKEN, /^rst_[0-9a-f]{64}$/);
    assert.notEqual(env.RIG_BUS_TOKEN, UI_TOKEN);
  } finally {
    saveAppConfig({ security: { child_env: 'inherit' } });
  }
});

// ---- item 3: one bad rig-action does not abort the turn --------------------------------------

test('a failing rig-action is logged and the next action still runs', async () => {
  const { teamId, leadId } = await createTeam('team-act', { workers: ['team-act-w1'] });
  await createTeam('team-other');
  insertTask('task-act-own', teamId, 'team-act-w1');
  insertTask('task-act-foreign', 'team-other', 'team-other-lead');

  const bad = { command: 'ask-manager', task_id: 'task-act-foreign', question: 'Foreign?' };
  const good = { command: 'submit-report', task_id: 'task-act-own', summary: 'Done the work.' };
  const output = `Finished.\n<rig-action>${JSON.stringify(bad)}</rig-action>\n<rig-action>${JSON.stringify(good)}</rig-action>`;
  setProcessExecutorForTest(async (args) => (args.seat.id === 'team-act-w1' ? output : 'OK'));
  try {
    await enqueueSeatTurn('team-act-w1', 'Work', { projectId: '', taskId: 'task-act-own' });
    // Drain the lead turn the report woke up.
    await enqueueSeatTurn(leadId, 'noop', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }

  const task = db.prepare(`SELECT status FROM tasks WHERE id = ?`).get('task-act-own');
  assert.equal(task.status, 'COMPLETED', 'the good action ran');
  const report = db
    .prepare(`SELECT * FROM messages WHERE team_id = ? AND sender_seat_id = ? AND recipient_seat_id = ?`)
    .all(teamId, 'team-act-w1', leadId);
  assert.ok(report.length >= 1, 'the report to the lead is stored');
  assert.equal(getSeatById('team-act-w1').status, 'IDLE');
  const stderr = getTeamActivityLogs(teamId, 'team-act-w1').filter((l) => l.event_type === 'STDERR');
  assert.equal(stderr.length, 1, JSON.stringify(stderr));
  assert.match(stderr[0].summary, /ask-manager/);
  assert.match(stderr[0].summary, /seat_identity_mismatch/);
});

// ---- item 4: token plumbing leftovers ----------------------------------------------------------

test('runtime no longer exports the old bus-token plumbing', () => {
  assert.equal('setBusToken' in runtime, false);
  assert.equal('activeBusToken' in runtime, false);
});

test('seat tokens are revoked when a seat or a team is deleted through the routes', async () => {
  const { teamId, leadId } = await createTeam('team-rev', { workers: ['team-rev-w1'] });
  const workerTok = issueSeatToken({ teamId, seatId: 'team-rev-w1', projectId: '' });
  const leadTok = issueSeatToken({ teamId, seatId: leadId, projectId: '' });
  assert.ok(resolveSeatToken(workerTok));

  const res1 = await fetch(`${baseUrl}/api/teams/${teamId}/seats/team-rev-w1?expected_version=${getTeamById(teamId).version}`, { method: 'DELETE', headers });
  assert.equal(res1.status, 200, await res1.text());
  assert.equal(resolveSeatToken(workerTok), null, 'seat delete revokes');
  assert.ok(resolveSeatToken(leadTok), 'other seats keep theirs');

  const res2 = await fetch(`${baseUrl}/api/teams/${teamId}`, { method: 'DELETE', headers });
  assert.equal(res2.status, 200, await res2.text());
  assert.equal(resolveSeatToken(leadTok), null, 'team delete revokes');
});

// ---- item 5: dirty worktrees are kept ------------------------------------------------------------

test('team delete keeps a dirty worker worktree and removes a clean one', async () => {
  const repo = makeRepo('repo-del');
  const { teamId } = await createTeam('team-del', { workers: ['team-del-w1', 'team-del-w2'], projectPath: repo });
  const dirty = addWorktree(repo, 'team-del-w1');
  const clean = addWorktree(repo, 'team-del-w2');
  fs.writeFileSync(path.join(dirty, 'work.txt'), 'uncommitted\n', 'utf8');

  const res = await fetch(`${baseUrl}/api/teams/${teamId}`, { method: 'DELETE', headers });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(fs.existsSync(dirty), true, 'dirty worktree kept');
  assert.equal(fs.existsSync(clean), false, 'clean worktree removed');
  assert.deepEqual(body.kept_worktrees, [{ seat_id: 'team-del-w1', worktree_path: dirty, reason: 'dirty' }]);
  assert.equal(getTeamById(teamId), null);
});

test('seat delete reports a kept dirty worktree', async () => {
  const repo = makeRepo('repo-seatdel');
  const { teamId } = await createTeam('team-sd', { workers: ['team-sd-w1'], projectPath: repo });
  const dirty = addWorktree(repo, 'team-sd-w1');
  fs.writeFileSync(path.join(dirty, 'work.txt'), 'uncommitted\n', 'utf8');

  const res = await fetch(`${baseUrl}/api/teams/${teamId}/seats/team-sd-w1?expected_version=${getTeamById(teamId).version}`, { method: 'DELETE', headers });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(fs.existsSync(dirty), true);
  assert.deepEqual(body.kept_worktrees, [{ seat_id: 'team-sd-w1', worktree_path: dirty, reason: 'dirty' }]);
});

// ---- item 6: import hygiene ------------------------------------------------------------------------

test('one source for the agy model aliases', () => {
  assert.ok(dbAliases, 'db.mjs exports AGY_MODEL_ALIASES');
  assert.equal(storeAliases, dbAliases, 'team-store re-exports the db.mjs constant');
});

test('every backend module links in a fresh process', () => {
  const dbPath = path.join(tempDir, 'link-check.sqlite');
  const modules = fs
    .readdirSync(path.join(repoRoot, 'src', 'server'))
    .filter((f) => f.endsWith('.mjs') && f !== 'index.mjs')
    .map((f) => path.join(repoRoot, 'src', 'server', f));
  modules.push(path.join(repoRoot, 'src', 'server', 'index.mjs'));
  const script = modules.map((m) => `await import(${JSON.stringify('file:///' + m.replace(/\\/g, '/'))});`).join('\n');
  const env = { ...process.env, RIG_DB_PATH: dbPath, RIG_BUS_TOKEN: UI_TOKEN };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `${script}\nprocess.exit(0);`], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(r.status, 0, r.stderr);

  const help = spawnSync(process.execPath, [path.join(repoRoot, 'bin', 'rig-bus.mjs'), '--help'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(help.status, 0, help.stderr);
});
