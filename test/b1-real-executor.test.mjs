import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-real-exec-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-real-exec-test-token-0123456789';

const fakeCliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-cli.mjs');

const { createAppServer } = await import('../src/server/index.mjs');
const { db, getSeatById, getTeamById, saveAppConfig, updateSeatState } = await import(
  '../src/server/db.mjs'
);
const { enqueueSeatTurn, stopSeatProcess } = await import('../src/server/orchestrator.mjs');
const { setCliResolverForTest, runSingleCliProcess } = await import('../src/server/cli-process.mjs');
const { killProcessTree } = await import('../src/server/cli-runner.mjs');
const { activeProcesses, turnKey } = await import('../src/server/runtime.mjs');

const projDir = path.join(tempDir, 'project');
fs.mkdirSync(projDir, { recursive: true });
const callsLog = path.join(projDir, 'fake-cli-calls.log');
const grandchildPidFile = path.join(projDir, 'fake-cli-grandchild.pid');

const TEAM_ID = 'team-b1-real';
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

function readCalls() {
  if (!fs.existsSync(callsLog)) return [];
  return fs
    .readFileSync(callsLog, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function seatLogs(seatId) {
  return db
    .prepare(`SELECT event_type, summary FROM activity_logs WHERE seat_id = ? ORDER BY id`)
    .all(seatId);
}

function hasFailoverLog(seatId) {
  return seatLogs(seatId).some((l) => /Automatic Failover/.test(l.summary));
}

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

function configure({ failover }) {
  saveAppConfig({
    providers: {
      agy: { enabled: false },
      claude: { enabled: true },
      codex: { enabled: true },
    },
    failover: failover
      ? { enabled: true, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 60000 }
      : { enabled: false, auto_reroute: false, turn_timeout_ms: 60000 },
  });
}

const fakeTarget = { command: process.execPath, prefixArgs: [fakeCliPath] };

test('real executor against the fake CLI', async (t) => {
  // Every CLI resolves to the fake so no real agent CLI can ever be spawned (failover included).
  setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
  configure({ failover: false });

  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();

  t.after(async () => {
    setCliResolverForTest(null);
    if (fs.existsSync(grandchildPidFile)) {
      startedPids.add(Number(fs.readFileSync(grandchildPidFile, 'utf8').trim()));
    }
    for (const pid of startedPids) forceKillPid(pid);
    await app.close();
    try {
      db.close();
    } catch {}
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/teams`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
    body: JSON.stringify({
      id: TEAM_ID,
      name: 'B1 Real Executor',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'b1-lead', name: 'Lead', role: 'Lead', cli: 'claude', model: 'fake-ok', is_lead: true },
        { id: 'b1-exit-early', name: 'ExitEarly', role: 'Dev', cli: 'claude', model: 'fake-exit-early' },
        { id: 'b1-hang', name: 'Hang', role: 'Dev', cli: 'claude', model: 'fake-hang' },
        { id: 'b1-grandchild', name: 'Grandchild', role: 'Dev', cli: 'claude', model: 'fake-grandchild-holds-stdout' },
        { id: 'b1-login-text', name: 'LoginText', role: 'Dev', cli: 'claude', model: 'fake-json-please-login' },
        { id: 'b1-login-direct', name: 'LoginDirect', role: 'Dev', cli: 'claude', model: 'fake-json-please-login' },
        { id: 'b1-stderr-auth', name: 'StderrAuth', role: 'Dev', cli: 'claude', model: 'fake-stderr-auth' },
      ],
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());

  await t.test('S7: fake-exit-early with a 200 KB prompt ends the turn, seat goes to ERROR, process alive', async () => {
    configure({ failover: false });
    const bigPrompt = 'x'.repeat(200 * 1024);
    await withTimeout(enqueueSeatTurn('b1-exit-early', bigPrompt, {}), 15000, 'exit-early turn');
    // Give a late EPIPE a chance to surface as an uncaught exception before asserting.
    await new Promise((r) => setTimeout(r, 300));
    const seat = getSeatById('b1-exit-early', '');
    assert.equal(seat.status, 'ERROR');
    assert.ok(readCalls().some((c) => c.model === 'fake-exit-early'), 'fake CLI was spawned');
  });

  await t.test('S1: fake-hang — stopSeatProcess resolves the queue within 3 s and the next enqueued turn runs', async () => {
    configure({ failover: false });
    const key = turnKey('b1-hang', '');
    const first = enqueueSeatTurn('b1-hang', 'hang please', {});
    await waitFor(() => activeProcesses.get(key)?.pid, 10000, 'fake-hang spawn');
    const hangPid = activeProcesses.get(key).pid;
    startedPids.add(hangPid);

    assert.equal(stopSeatProcess('b1-hang', ''), true);
    await withTimeout(first, 3000, 'queue after stopSeatProcess');

    await waitFor(() => !isAlive(hangPid), 5000, 'hung process to die');

    updateSeatState('b1-hang', { project_id: '', model: 'fake-ok' });
    const okBefore = readCalls().filter((c) => c.model === 'fake-ok').length;
    await withTimeout(enqueueSeatTurn('b1-hang', 'now answer', {}), 15000, 'next turn');
    const okAfter = readCalls().filter((c) => c.model === 'fake-ok').length;
    assert.equal(okAfter, okBefore + 1, 'next enqueued turn ran the CLI');
    assert.notEqual(getSeatById('b1-hang', '').status, 'ERROR');
  });

  await t.test('S1: fake-grandchild-holds-stdout — the turn completes within 3 s of the parent exiting', async () => {
    configure({ failover: false });
    // Same behaviour as the fixture's grandchild mode, but the parent also writes the time it
    // exits, so the turn is measured from the parent's exit rather than from the enqueue.
    const gcFake = path.join(tempDir, 'gc-exit-time-cli.mjs');
    const parentExitFile = path.join(projDir, 'gc-parent-exit.txt');
    const gcPidFile = path.join(projDir, 'gc-exit-time-grandchild.pid');
    fs.writeFileSync(
      gcFake,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--grandchild')) {
  setTimeout(() => process.exit(0), 30_000);
} else {
  const gc = spawn(process.execPath, [process.argv[1], '--grandchild'], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  fs.writeFileSync(path.join(process.cwd(), 'gc-exit-time-grandchild.pid'), String(gc.pid), 'utf8');
  gc.unref();
  const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'grandchild parent done' }) + '\\n';
  process.stdout.write(line, () => {
    fs.writeFileSync(path.join(process.cwd(), 'gc-parent-exit.txt'), String(Date.now()), 'utf8');
    process.exit(0);
  });
}
`,
      'utf8'
    );
    const gcTarget = { command: process.execPath, prefixArgs: [gcFake] };
    setCliResolverForTest({ agy: gcTarget, claude: gcTarget, codex: gcTarget });
    let turnEnd;
    try {
      await withTimeout(enqueueSeatTurn('b1-grandchild', 'spawn a grandchild', {}), 10000, 'grandchild turn');
      turnEnd = Date.now();
    } finally {
      setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
    }

    await waitFor(() => fs.existsSync(gcPidFile), 2000, 'grandchild pid file');
    const gcPid = Number(fs.readFileSync(gcPidFile, 'utf8').trim());
    startedPids.add(gcPid);
    assert.ok(isAlive(gcPid), 'grandchild still holds stdout when the turn completes');
    assert.ok(fs.existsSync(parentExitFile), 'parent wrote its exit time');
    const sinceParentExit = turnEnd - Number(fs.readFileSync(parentExitFile, 'utf8').trim());
    // 2 s close grace after the parent's exit; must stay under 3 s (not the 30 s grandchild life).
    assert.ok(sinceParentExit < 3000, `turn ended ${sinceParentExit}ms after the parent exited`);
    assert.notEqual(getSeatById('b1-grandchild', '').status, 'ERROR');
    forceKillPid(gcPid);
  });

  await t.test('S3: fake-json-please-login — runSingleCliProcess resolves with the text (cli-process half)', async () => {
    const team = getTeamById(TEAM_ID, '');
    const seat = getSeatById('b1-login-direct', '');
    const text = await withTimeout(
      runSingleCliProcess({
        team,
        seat,
        projectId: '',
        cliToRun: 'claude',
        useExistingSession: false,
        promptToSend: 'update the readme',
        workDir: projDir,
        seatMetaDir: path.join(projDir, '.rig-seats', TEAM_ID, seat.id),
        mcpConfigPath: '',
        env: process.env,
        taskId: '',
      }),
      10000,
      'direct runSingleCliProcess'
    );
    assert.match(text, /please log in/);
  });

  await t.test('S1: abort rejects runSingleCliProcess immediately with signal.reason', async () => {
    const team = getTeamById(TEAM_ID, '');
    const seat = { ...getSeatById('b1-login-direct', ''), model: 'fake-hang' };
    const key = turnKey(seat.id, '');
    const reason = new Error('b1 abort reason');
    const ac = new AbortController();
    const p = runSingleCliProcess({
      team,
      seat,
      projectId: '',
      cliToRun: 'claude',
      useExistingSession: false,
      promptToSend: 'hang',
      workDir: projDir,
      seatMetaDir: path.join(projDir, '.rig-seats', TEAM_ID, seat.id),
      mcpConfigPath: '',
      env: process.env,
      taskId: '',
      signal: ac.signal,
    });
    await waitFor(() => activeProcesses.get(key)?.pid, 10000, 'fake-hang spawn');
    const pid = activeProcesses.get(key).pid;
    startedPids.add(pid);
    ac.abort(reason);
    // The old code waited for 'close' and then threw "claude exited with code 1".
    await assert.rejects(withTimeout(p, 1000, 'aborted executor'), (e) => e === reason);
    await waitFor(() => !isAlive(pid), 5000, 'aborted process to die');
  });

  await t.test('S3: fake-json-please-login (exit 0) is treated as success, no failover', async () => {
    configure({ failover: true });
    const codexBefore = readCalls().filter((c) => c.argv.includes('exec')).length;
    await withTimeout(enqueueSeatTurn('b1-login-text', 'update the readme', {}), 15000, 'login-text turn');
    assert.equal(hasFailoverLog('b1-login-text'), false, 'no failover attempt');
    assert.equal(readCalls().filter((c) => c.argv.includes('exec')).length, codexBefore, 'codex never spawned');
    assert.notEqual(getSeatById('b1-login-text', '').status, 'ERROR');
  });

  await t.test('S3: fake-stderr-auth (exit 1) fails over', async () => {
    configure({ failover: true });
    const codexBefore = readCalls().filter((c) => c.argv.includes('exec')).length;
    await withTimeout(enqueueSeatTurn('b1-stderr-auth', 'do work', {}), 15000, 'stderr-auth turn');
    assert.equal(hasFailoverLog('b1-stderr-auth'), true, 'failover attempted');
    assert.equal(
      readCalls().filter((c) => c.argv.includes('exec')).length,
      codexBefore + 1,
      'failover spawned the codex target'
    );
  });

  await t.test('killProcessTree resolves true for a running and an already-gone process, never throws', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, [fakeCliPath, '--model', 'fake-hang'], {
      cwd: projDir,
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    startedPids.add(child.pid);
    const exited = new Promise((r) => child.once('exit', r));
    assert.equal(await killProcessTree(child), true);
    await withTimeout(exited, 3000, 'killed child exit');
    // L1: an exited child's pid may already be recycled, so no taskkill may be started for it.
    const cp = await import('node:child_process');
    const { syncBuiltinESMExports } = await import('node:module');
    const origSpawn = cp.default.spawn;
    let taskkills = 0;
    cp.default.spawn = function (cmd, ...rest) {
      if (/taskkill/i.test(String(cmd))) taskkills += 1;
      return origSpawn.call(this, cmd, ...rest);
    };
    syncBuiltinESMExports();
    let second;
    try {
      second = await killProcessTree(child);
    } finally {
      cp.default.spawn = origSpawn;
      syncBuiltinESMExports();
    }
    assert.equal(second, true, 'second kill of a gone process');
    assert.equal(taskkills, 0, 'no taskkill spawned for an already-exited child');
    assert.equal(await killProcessTree(null), false);
    let aborted = false;
    assert.equal(await killProcessTree({ kill: () => (aborted = true) }), true);
    assert.equal(aborted, true, 'pid-less handle is killed via kill()');
  });
});
