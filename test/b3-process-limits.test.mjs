import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-limits-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-limits-test-token-0123456789abcdef';

const { db } = await import('../src/server/db.mjs');
const { buildCliArgs, runSingleCliProcess, setCliResolverForTest } = await import(
  '../src/server/cli-process.mjs'
);
const {
  resolveWindowsCliSpawn,
  resolveWindowsCliSpawnAsync,
  invalidateCliResolutionCache,
  getWhereLookupCountForTest,
  checkInstalledClisAsync,
  getCliHealth,
  setFullCliProbeForTest,
  waitForCliHealthRefreshForTest,
  resetCliHealthCacheForTest,
} = await import('../src/server/cli-runner.mjs');
const { activeProcesses, turnKey } = await import('../src/server/runtime.mjs');

const TEAM_ID = 'team-b3-limits';
const projDir = path.join(tempDir, 'project');
fs.mkdirSync(projDir, { recursive: true });

// Own fake CLI (behaviour selected by FAKE_B3_MODE in the child env).
const fakeScript = path.join(tempDir, 'fake-b3-cli.mjs');
fs.writeFileSync(
  fakeScript,
  `
const mode = process.env.FAKE_B3_MODE || '';
process.stdin.resume();
process.stdin.on('error', () => {});
if (mode === 'silent-after-one-line') {
  process.stdout.write('hello once\\n');
  setInterval(() => {}, 1 << 30);
} else if (mode === 'chatty') {
  let n = 0;
  const t = setInterval(() => {
    process.stdout.write('tick ' + n + '\\n');
    n += 1;
    if (n >= 30) { clearInterval(t); process.stdout.write('done\\n', () => process.exit(0)); }
  }, 100);
} else if (mode === 'big') {
  const line = 'y'.repeat(64 * 1024) + '\\n';
  let i = 0;
  const writeMore = () => {
    while (i < 80) {
      i += 1;
      if (!process.stdout.write(line)) { process.stdout.once('drain', writeMore); return; }
    }
    process.stdout.write('', () => process.exit(0));
  };
  writeMore();
} else {
  process.exit(0);
}
`,
  'utf8'
);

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

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

db.prepare(
  `INSERT OR IGNORE INTO teams (id, name, project_path, created_at) VALUES (?, ?, ?, ?)`
).run(TEAM_ID, 'B3 Limits', projDir, new Date().toISOString());

const team = { id: TEAM_ID, name: 'B3 Limits', project_path: projDir };

function runFake(seatId, mode, extra = {}) {
  const seat = { id: seatId, cli: 'claude', model: '', session_id: '', has_session: 0 };
  const p = runSingleCliProcess({
    team,
    seat,
    projectId: '',
    cliToRun: 'claude',
    useExistingSession: false,
    promptToSend: 'b3 prompt',
    workDir: projDir,
    seatMetaDir: path.join(projDir, '.rig-seats', TEAM_ID, seatId),
    mcpConfigPath: '',
    env: { ...process.env, FAKE_B3_MODE: mode },
    taskId: '',
    ...extra,
  });
  // Record the pid for cleanup as soon as the child is registered.
  const key = turnKey(seatId, '');
  waitFor(() => activeProcesses.get(key)?.pid, 5000, 'spawn')
    .then(() => startedPids.add(activeProcesses.get(key).pid))
    .catch(() => {});
  return p;
}

test.before(() => {
  setCliResolverForTest({ claude: { command: process.execPath, prefixArgs: [fakeScript] } });
});

test.after(() => {
  setCliResolverForTest(null);
  setFullCliProbeForTest(null);
  resetCliHealthCacheForTest();
  for (const pid of startedPids) forceKillPid(pid);
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}
});

test('S8c: a process that prints one line then goes silent is aborted with IDLE_TIMEOUT', async () => {
  const started = Date.now();
  await assert.rejects(
    runFake('b3-silent', 'silent-after-one-line', { idleTimeoutMs: 400 }),
    (err) => err instanceof Error && err.code === 'IDLE_TIMEOUT'
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `idle abort took ${elapsed} ms`);
  const key = turnKey('b3-silent', '');
  assert.equal(activeProcesses.get(key), undefined);
  for (const pid of startedPids) {
    await waitFor(() => !isAlive(pid), 5000, `idle-killed pid ${pid} to exit`);
  }
});

test('S8c: a process that keeps printing is not aborted by the idle timer', async () => {
  // 30 lines at 100 ms (~3 s total) with a 1.5 s idle window (slack for a slow spawn under load):
  // only the per-chunk reset keeps it alive past 1.5 s.
  const text = await runFake('b3-chatty', 'chatty', { idleTimeoutMs: 1500 });
  assert.match(text, /tick 29/);
  assert.match(text, /done/);
});

test('S8c: idleTimeoutMs 0 (default) is off', async () => {
  const text = await runFake('b3-chatty-off', 'chatty');
  assert.match(text, /done/);
});

test('S16: collected text stops growing at 4 MB and is marked truncated once', async () => {
  const text = await runFake('b3-big', 'big', { idleTimeoutMs: 10_000 });
  const CAP = 4 * 1024 * 1024;
  assert.ok(text.length <= CAP + 200, `collected ${text.length} chars`);
  assert.ok(text.length >= CAP, `collected only ${text.length} chars`);
  const marks = text.match(/\[output truncated at 4 MB\]/g) || [];
  assert.equal(marks.length, 1);
  // One STDERR activity log says the output was cut and actions after the cap were ignored.
  const logs = db
    .prepare(`SELECT summary FROM activity_logs WHERE seat_id = 'b3-big' AND event_type = 'STDERR'`)
    .all()
    .filter((r) => /truncated/i.test(r.summary));
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.match(logs[0].summary, /rig-action/);
});

test('S13: resolution is cached; invalidateCliResolutionCache forces a new lookup', async () => {
  const name = 'rig-b3-no-such-cli-xyz';
  invalidateCliResolutionCache();
  const before = getWhereLookupCountForTest();
  const a = resolveWindowsCliSpawn(name);
  const b = resolveWindowsCliSpawn(name);
  const c = await resolveWindowsCliSpawnAsync(name);
  assert.equal(getWhereLookupCountForTest() - before, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.equal(a.resolvedPath, null);
  // Returned objects are copies: mutating one does not poison the cache.
  a.prefixArgs.push('poison');
  assert.deepEqual(resolveWindowsCliSpawn(name).prefixArgs, []);

  invalidateCliResolutionCache();
  resolveWindowsCliSpawn(name);
  assert.equal(getWhereLookupCountForTest() - before, 2);
});

test('S13: health forceRefresh invalidates the resolution cache', async () => {
  const name = 'rig-b3-no-such-cli-abc';
  resetCliHealthCacheForTest();
  setFullCliProbeForTest(async () => ({ claude: { installed: false } }));
  resolveWindowsCliSpawn(name);
  const before = getWhereLookupCountForTest();
  resolveWindowsCliSpawn(name);
  assert.equal(getWhereLookupCountForTest(), before);
  await checkInstalledClisAsync(null, { forceRefresh: true });
  await waitForCliHealthRefreshForTest();
  resolveWindowsCliSpawn(name);
  assert.equal(getWhereLookupCountForTest(), before + 1);
  setFullCliProbeForTest(null);
});

test('health: second call within 60 s answers from cache at once; refresh runs in the background', async () => {
  resetCliHealthCacheForTest();
  let probes = 0;
  let release;
  setFullCliProbeForTest(async () => {
    probes += 1;
    if (probes === 1) return { claude: { installed: true, version: 'v1' } };
    await new Promise((r) => {
      release = r;
    });
    return { claude: { installed: true, version: `v${probes}` } };
  });
  try {
    const first = await getCliHealth(null);
    assert.equal(first.claude.version, 'v1');
    assert.equal(probes, 1);

    // Not forced, fresh cache: no probe at all.
    const second = await checkInstalledClisAsync(null);
    assert.equal(second.claude.version, 'v1');
    assert.equal(probes, 1);

    // Forced, fresh cache: answers immediately from cache while the probe is still blocked.
    const t0 = Date.now();
    const third = await getCliHealth(null, { refresh: true });
    assert.ok(Date.now() - t0 < 200);
    assert.equal(third.claude.version, 'v1');
    // The refresh starts after the answer (next macrotask), not inside the request.
    assert.equal(probes, 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(probes, 2);

    // A concurrent forced call shares the in-flight refresh.
    await checkInstalledClisAsync(null, { forceRefresh: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(probes, 2);

    release();
    await waitForCliHealthRefreshForTest();
    const fourth = await checkInstalledClisAsync(null);
    assert.equal(fourth.claude.version, 'v2');
  } finally {
    setFullCliProbeForTest(null);
    resetCliHealthCacheForTest();
  }
});

test('health: a failing background refresh keeps the cache and raises no unhandled rejection', async () => {
  resetCliHealthCacheForTest();
  let calls = 0;
  setFullCliProbeForTest(async () => {
    calls += 1;
    if (calls === 1) return { claude: { installed: true, version: 'ok' } };
    throw new Error('probe exploded');
  });
  try {
    await getCliHealth(null);
    const cached = await getCliHealth(null, { refresh: true });
    assert.equal(cached.claude.version, 'ok');
    await waitForCliHealthRefreshForTest();
    const after = await getCliHealth(null);
    assert.equal(after.claude.version, 'ok');
  } finally {
    setFullCliProbeForTest(null);
    resetCliHealthCacheForTest();
  }
});

test('S15: resume without a session id builds a new session for every CLI and mode', () => {
  for (const cli of ['claude', 'codex', 'agy']) {
    for (const mode of ['bypass', 'workspace', 'readonly']) {
      for (const sessionId of ['', undefined]) {
        const opts = { mode, promptArg: 'x', model: 'm1', prefixArgs: ['p.js'], mcpConfigPath: '' };
        const resumed = buildCliArgs(cli, { ...opts, useExistingSession: true, sessionId });
        const fresh = buildCliArgs(cli, { ...opts, useExistingSession: false });
        assert.deepEqual(resumed, fresh, `${cli} ${mode}`);
        for (const flag of ['--continue', '--last', 'resume']) {
          assert.ok(!resumed.includes(flag), `${cli} ${mode} has ${flag}`);
        }
        if (cli !== 'codex') {
          // codex uses -c only for its sandbox config pairs; for claude / agy it would mean "continue".
          assert.ok(!resumed.includes('-c'), `${cli} ${mode} has -c`);
        }
      }
    }
  }
  // With an id, resume is still used.
  assert.ok(buildCliArgs('claude', { useExistingSession: true, sessionId: 's1' }).includes('--resume'));
  assert.ok(buildCliArgs('codex', { useExistingSession: true, sessionId: 's1' }).includes('resume'));
  assert.ok(buildCliArgs('agy', { useExistingSession: true, sessionId: 's1' }).includes('--conversation'));
});
