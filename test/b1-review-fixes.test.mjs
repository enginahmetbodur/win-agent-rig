import test from 'node:test';
import assert from 'node:assert/strict';
import cp, { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-review-fixes-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-review-fixes-token-0123456789';

const { db, nowIso, getSeatById, saveAppConfig } = await import('../src/server/db.mjs');
const { enqueueSeatTurn, setProcessExecutorForTest, shutdownAllProcesses } = await import(
  '../src/server/orchestrator.mjs'
);
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const cliRunner = await import('../src/server/cli-runner.mjs');
const { activeProcesses, getServerUrl } = await import('../src/server/runtime.mjs');
const { WORKTREE_UNAVAILABLE } = await import('../src/server/workspace.mjs');
const instanceLockUrl = new URL('../src/server/instance-lock.mjs', import.meta.url).href;
const { acquireInstanceLock, readLiveLock, lockPathFor } = await import(instanceLockUrl);

const startedPids = new Set();

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKillPid(pid) {
  if (!isAlive(pid)) return;
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

test.after(() => {
  setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  for (const pid of startedPids) forceKillPid(pid);
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}
});

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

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

function makeRepo(name, { withCommit = true } = {}) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'init']);
  }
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

function configure({ failover = false, turnTimeoutMs = 60000 } = {}) {
  saveAppConfig({
    providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } },
    failover: failover
      ? { enabled: true, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: turnTimeoutMs }
      : { enabled: false, auto_reroute: false, turn_timeout_ms: turnTimeoutMs },
  });
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function isInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const executorCalls = [];
function recordingExecutor(args) {
  executorCalls.push({ seatId: args.seat.id, cwd: args.workDir, cli: args.cliToRun });
  return Promise.resolve('done');
}

/** A worktree team + project with a lead and one worker whose project-scoped path is `workerPath`. */
function worktreeFixture(name, { withCommit = true, workerPath = (repo) => repo } = {}) {
  const repo = makeRepo(`repo-${name}`, { withCommit });
  const teamId = `team-${name}`;
  const projectId = `proj-${name}`;
  insertTeam(teamId, repo, { useWorktrees: true });
  insertSeat(`${name}-lead`, teamId, { isLead: true, worktreePath: repo });
  insertSeat(`${name}-w`, teamId, { worktreePath: repo });
  insertProject(projectId, teamId, repo, { useWorktrees: true });
  insertSeatState(projectId, `${name}-lead`, repo);
  insertSeatState(projectId, `${name}-w`, workerPath(repo));
  return { repo, teamId, projectId, workerId: `${name}-w`, leadId: `${name}-lead` };
}

// ---------------------------------------------------------------------------------------------
// H1 — the worktree guard cannot be bypassed by a stored project path
// ---------------------------------------------------------------------------------------------

test('H1: worker whose stored path is the project directory gets a worktree on demand and runs there', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const { repo, projectId, workerId } = worktreeFixture('h1a');
  assert.ok(samePath(getSeatById(workerId, projectId).worktree_path, repo), 'row pre-set to the project path');

  await enqueueSeatTurn(workerId, 'do the work', { projectId });
  const call = executorCalls.findLast((c) => c.seatId === workerId);
  assert.ok(call, 'executor was called');
  assert.ok(!samePath(call.cwd, repo), `never the project path: ${call.cwd}`);
  assert.ok(isInside(path.join(repo, '.rig-worktrees'), call.cwd), `cwd inside .rig-worktrees: ${call.cwd}`);
  const seat = getSeatById(workerId, projectId);
  assert.ok(samePath(seat.worktree_path, call.cwd), 'the on-demand prep result is stored');
  assert.notEqual(seat.status, 'ERROR');
});

test('H1: worker with an empty stored path is healed the same way', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const { repo, projectId, workerId } = worktreeFixture('h1b', { workerPath: () => '' });
  assert.equal(getSeatById(workerId, projectId).worktree_path, '');

  await enqueueSeatTurn(workerId, 'do the work', { projectId });
  const call = executorCalls.findLast((c) => c.seatId === workerId);
  assert.ok(call, 'executor was called');
  assert.ok(isInside(path.join(repo, '.rig-worktrees'), call.cwd), `cwd inside .rig-worktrees: ${call.cwd}`);
  assert.notEqual(getSeatById(workerId, projectId).status, 'ERROR');
});

test('H1: when the on-demand prep fails the turn fails with worktree unavailable and nothing is spawned', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const { repo, teamId, projectId, workerId } = worktreeFixture('h1c');
  // The seat branch is checked out in another worktree, so `git worktree add` must fail.
  git(repo, ['worktree', 'add', '-q', '-b', `rig/${teamId}/${workerId}`, path.join(tempDir, 'h1c-elsewhere')]);

  const before = executorCalls.length;
  await enqueueSeatTurn(workerId, 'do the work', { projectId });
  assert.equal(executorCalls.length, before, 'no CLI process was started');
  const seat = getSeatById(workerId, projectId);
  assert.equal(seat.status, 'ERROR');
  assert.ok(seat.current_action.startsWith(WORKTREE_UNAVAILABLE), seat.current_action);
  assert.equal(fs.existsSync(path.join(repo, '.rig-seats', teamId, workerId)), false);
});

test('H1: repo without commits: worker still runs in the project path', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const { repo, projectId, workerId } = worktreeFixture('h1d', { withCommit: false });

  await enqueueSeatTurn(workerId, 'do the work', { projectId });
  const call = executorCalls.findLast((c) => c.seatId === workerId);
  assert.ok(call, 'executor was called');
  assert.ok(samePath(call.cwd, repo), `cwd ${call.cwd}`);
  assert.notEqual(getSeatById(workerId, projectId).status, 'ERROR');
});

// ---------------------------------------------------------------------------------------------
// L3 — an empty project-scoped path still resolves to the project path where no worktree is due
// ---------------------------------------------------------------------------------------------

test('L3: lead seat with an empty project-scoped path runs in the project path', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('repo-l3a');
  insertTeam('team-l3a', repo, { useWorktrees: true });
  insertSeat('l3a-lead', 'team-l3a', { isLead: true, worktreePath: repo });
  insertProject('proj-l3a', 'team-l3a', repo, { useWorktrees: true });
  insertSeatState('proj-l3a', 'l3a-lead', '');

  await enqueueSeatTurn('l3a-lead', 'plan', { projectId: 'proj-l3a' });
  const call = executorCalls.findLast((c) => c.seatId === 'l3a-lead');
  assert.ok(call, 'executor was called');
  assert.ok(samePath(call.cwd, repo), `cwd ${call.cwd}`);
  assert.notEqual(getSeatById('l3a-lead', 'proj-l3a').status, 'ERROR');
});

test('L3: worker of a non-worktree team with an empty project-scoped path runs in the project path', async () => {
  configure();
  setProcessExecutorForTest(recordingExecutor);
  const repo = makeRepo('repo-l3b');
  insertTeam('team-l3b', repo, { useWorktrees: false });
  insertSeat('l3b-w', 'team-l3b', { worktreePath: repo });
  insertProject('proj-l3b', 'team-l3b', repo, { useWorktrees: false });
  insertSeatState('proj-l3b', 'l3b-w', '');

  await enqueueSeatTurn('l3b-w', 'work', { projectId: 'proj-l3b' });
  const call = executorCalls.findLast((c) => c.seatId === 'l3b-w');
  assert.ok(call, 'executor was called');
  assert.ok(samePath(call.cwd, repo), `cwd ${call.cwd}`);
  assert.notEqual(getSeatById('l3b-w', 'proj-l3b').status, 'ERROR');
});

// ---------------------------------------------------------------------------------------------
// M1 / L1 — synchronous tree kill for the exit handler; no taskkill for an exited child
// ---------------------------------------------------------------------------------------------

const treeHangScript = path.join(tempDir, 'tree-hang.mjs');
fs.writeFileSync(
  treeHangScript,
  `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [mode, pidFile] = process.argv.slice(2);
if (mode === 'leaf') {
  setInterval(() => {}, 1 << 30);
} else {
  const leaf = spawn(process.execPath, [process.argv[1], 'leaf'], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(pidFile, String(leaf.pid), 'utf8');
  setInterval(() => {}, 1 << 30);
}
`,
  'utf8'
);

async function startTree(label) {
  const pidFile = path.join(tempDir, `${label}.leaf.pid`);
  const child = spawn(process.execPath, [treeHangScript, 'root', pidFile], {
    windowsHide: true,
    stdio: 'ignore',
  });
  startedPids.add(child.pid);
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim(), 10000, `${label} leaf`);
  const leafPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  startedPids.add(leafPid);
  return { child, leafPid };
}

/** Counts taskkill launches through child_process while `fn` runs. */
async function countTaskkills(fn) {
  const origSpawn = cp.spawn;
  const origSpawnSync = cp.spawnSync;
  let count = 0;
  cp.spawn = function (cmd, ...rest) {
    if (/taskkill/i.test(String(cmd))) count += 1;
    return origSpawn.call(this, cmd, ...rest);
  };
  cp.spawnSync = function (cmd, ...rest) {
    if (/taskkill/i.test(String(cmd))) count += 1;
    return origSpawnSync.call(this, cmd, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    cp.spawn = origSpawn;
    cp.spawnSync = origSpawnSync;
    syncBuiltinESMExports();
  }
  return count;
}

test('M1: killProcessTreeSync kills a real child tree before it returns', async () => {
  assert.equal(typeof cliRunner.killProcessTreeSync, 'function', 'killProcessTreeSync is exported');
  const { child, leafPid } = await startTree('m1-sync');
  assert.ok(isAlive(child.pid) && isAlive(leafPid));
  assert.equal(cliRunner.killProcessTreeSync(child), true);
  assert.equal(isAlive(child.pid), false, 'root is dead when the call returns');
  assert.equal(isAlive(leafPid), false, 'leaf is dead when the call returns');
  assert.equal(cliRunner.killProcessTreeSync(null), false);
  assert.equal(cliRunner.killProcessTreeSync({ kill() {} }), false, 'no pid → false');
});

test('M1/L1: killProcessTreeSync returns true for an already-dead pid without running taskkill', async () => {
  const child = spawn(process.execPath, ['-e', ''], { windowsHide: true, stdio: 'ignore' });
  await new Promise((r) => child.once('exit', r));
  let result;
  const n = await countTaskkills(() => {
    result = cliRunner.killProcessTreeSync(child);
  });
  assert.equal(result, true);
  assert.equal(n, 0, 'no taskkill for an exited child');
});

test('M1: shutdownAllProcesses({ sync: true }) leaves no live child when it returns', async () => {
  const { child, leafPid } = await startTree('m1-shutdown');
  activeProcesses.set('proj-m1::seat-m1', child);
  const result = shutdownAllProcesses({ reason: 'test', sync: true });
  assert.equal(result.killed_processes, 1);
  assert.equal(isAlive(child.pid), false, 'root is dead when shutdownAllProcesses returns');
  assert.equal(isAlive(leafPid), false, 'leaf is dead when shutdownAllProcesses returns');
  assert.equal(activeProcesses.size, 0);
  await result.kills;
});

// ---------------------------------------------------------------------------------------------
// M2 — stale-lock takeover cannot be won twice
// ---------------------------------------------------------------------------------------------

test('M2: an empty lock file with a fresh mtime is live and acquireInstanceLock throws ELOCKED', () => {
  const dbPath = path.join(tempDir, 'm2-fresh.sqlite');
  fs.writeFileSync(lockPathFor(dbPath), '');
  assert.deepEqual(readLiveLock(dbPath), { pid: null });
  assert.throws(() => acquireInstanceLock(dbPath), (e) => e.code === 'ELOCKED');
  assert.equal(fs.readFileSync(lockPathFor(dbPath), 'utf8'), '', 'the lock was not taken over');
});

test('M2: an empty lock file with an old mtime is stale and is replaced', () => {
  const dbPath = path.join(tempDir, 'm2-old.sqlite');
  const lockPath = lockPathFor(dbPath);
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  assert.equal(readLiveLock(dbPath), null);
  const lock = acquireInstanceLock(dbPath);
  try {
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  } finally {
    lock.release();
  }
  const leftovers = fs.readdirSync(tempDir).filter((f) => f.startsWith('m2-old.sqlite.lock.stale-'));
  assert.deepEqual(leftovers, [], 'the renamed stale lock is deleted');
});

test('M2: two processes racing for the same stale lock — exactly one acquires (10 rounds)', async () => {
  const racer = path.join(tempDir, 'lock-racer.mjs');
  fs.writeFileSync(
    racer,
    `const [url, dbPath, goAt] = process.argv.slice(2);
const { acquireInstanceLock } = await import(url);
while (Date.now() < Number(goAt)) {}
let out;
try {
  acquireInstanceLock(dbPath);
  out = 'ACQUIRED';
} catch (err) {
  out = 'FAILED:' + (err.code || err.message);
}
process.stdout.write(out);
// Hold the lock (never released) while the other racer finishes.
setTimeout(() => process.exit(0), 600);
`,
    'utf8'
  );
  const runRacer = (dbPath, goAt) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [racer, instanceLockUrl, dbPath, String(goAt)], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, RIG_DB_PATH: path.join(tempDir, 'racer-unused.sqlite') },
      });
      startedPids.add(p.pid);
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.once('exit', () => resolve(out.trim() || `NO-OUTPUT ${err.trim()}`));
    });

  for (let round = 0; round < 10; round++) {
    const dbPath = path.join(tempDir, `m2-race-${round}.sqlite`);
    const old = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(lockPathFor(dbPath), JSON.stringify({ pid: 2147483000, started_at: old, heartbeat_at: old }));
    const goAt = Date.now() + 700;
    const results = await Promise.all([runRacer(dbPath, goAt), runRacer(dbPath, goAt)]);
    const winners = results.filter((r) => r === 'ACQUIRED').length;
    assert.equal(winners, 1, `round ${round}: ${JSON.stringify(results)}`);
    for (const r of results.filter((x) => x !== 'ACQUIRED')) {
      assert.equal(r, 'FAILED:ELOCKED', `round ${round}: loser fails with ELOCKED`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// M3 — failover waits for the previous attempt's tree kill
// ---------------------------------------------------------------------------------------------

test('M3: after a timeout the failover attempt starts only after the first CLI is dead', async () => {
  const projDir = path.join(tempDir, 'm3-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const fake = path.join(tempDir, 'm3-fake-cli.mjs');
  fs.writeFileSync(
    fake,
    `import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const hangFile = path.join(process.cwd(), 'm3-hang.json');
const log = path.join(process.cwd(), 'm3-second.jsonl');
if (argv.includes('exec')) {
  const hang = JSON.parse(fs.readFileSync(hangFile, 'utf8'));
  let firstAlive = true;
  try { process.kill(hang.pid, 0); } catch { firstAlive = false; }
  fs.appendFileSync(log, JSON.stringify({ pid: process.pid, start: Date.now(), firstAlive }) + '\\n');
  process.exit(0);
} else {
  fs.writeFileSync(hangFile, JSON.stringify({ pid: process.pid }));
  process.stdin.resume();
  setInterval(() => {}, 1 << 30);
}
`,
    'utf8'
  );
  const target = { command: process.execPath, prefixArgs: [fake] };
  setCliResolverForTest({ agy: target, claude: target, codex: target });
  setProcessExecutorForTest(null);
  configure({ failover: true, turnTimeoutMs: 10000 });
  insertTeam('team-m3', projDir, { useWorktrees: false });
  insertSeat('m3-w', 'team-m3', { worktreePath: '' });

  try {
    await withTimeout(enqueueSeatTurn('m3-w', 'hang then fail over', {}), 30000, 'M3 turn');
    const hang = JSON.parse(fs.readFileSync(path.join(projDir, 'm3-hang.json'), 'utf8'));
    startedPids.add(hang.pid);
    const lines = fs
      .readFileSync(path.join(projDir, 'm3-second.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 1, 'the failover attempt ran once');
    assert.equal(lines[0].firstAlive, false, 'first CLI was dead when the failover CLI started');
  } finally {
    setCliResolverForTest(null);
    configure();
  }
});

// ---------------------------------------------------------------------------------------------
// L2 — the published server URL is cleared on close
// ---------------------------------------------------------------------------------------------

test('L2: after app.close() getServerUrl() is empty', async () => {
  const { createAppServer } = await import('../src/server/index.mjs');
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  assert.equal(getServerUrl(), `http://127.0.0.1:${port}`);
  await app.close();
  assert.equal(getServerUrl(), '');
});
