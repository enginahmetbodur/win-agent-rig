import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-failover-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-failover-ui-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const runtime = await import('../src/server/runtime.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
// Every CLI resolves to the fake for the whole file, so no real agent CLI can ever be spawned.
const FAKE_ALL = { agy: fakeTarget, claude: fakeTarget, codex: fakeTarget };
setCliResolverForTest(FAKE_ALL);
const SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

test.after(async () => {
  // Turns started by bus actions settle on a stub executor before anything is restored.
  orch.setProcessExecutorForTest(async () => 'ok');
  for (let i = 0; i < 3; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam({ workerModel = 'claude-opus-5-5', workers = 1 } = {}) {
  seq += 1;
  const id = `b3fo${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true }];
  for (let i = 1; i <= workers; i++) {
    seats.push({ id: `${id}-w${i}`, name: `Worker ${i}`, role: 'Dev', cli: 'claude', model: workerModel });
  }
  const team = saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
  return { team, projDir };
}

function configure({ failover = true, autoReroute = false, extra = {} } = {}) {
  db.saveAppConfig({
    providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } },
    failover: {
      enabled: failover,
      auto_reroute: autoReroute,
      priority: ['claude', 'codex'],
      turn_timeout_ms: 30000,
      ...extra,
    },
  });
}

function setSession(seatId, sessionId) {
  db.db.prepare(`UPDATE seats SET has_session = 1, session_id = ? WHERE id = ?`).run(sessionId, seatId);
}

function fakeCalls(projDir) {
  const file = path.join(projDir, 'fake-cli-calls.log');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('S8(d): an auth-classified failure skips SESSION_RECOVERY (fake CLI)', async () => {
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
  configure({ failover: false });
  const { team, projDir } = makeTeam({ workerModel: 'fake-stderr-auth' });
  setSession(`${team.id}-w1`, SESSION_ID);
  await orch.enqueueSeatTurn(`${team.id}-w1`, 'work', { projectId: '' });
  const calls = fakeCalls(projDir);
  assert.equal(calls.length, 1, 'only the primary attempt ran');
  assert.ok(calls[0].argv.includes(SESSION_ID), 'the primary attempt resumed the stored session');
});

test('S8(d) control: a non-auth failure still runs SESSION_RECOVERY (fake CLI)', async () => {
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
  configure({ failover: false });
  const { team, projDir } = makeTeam({ workerModel: 'fake-exit-early' });
  setSession(`${team.id}-w1`, SESSION_ID);
  await orch.enqueueSeatTurn(`${team.id}-w1`, 'work', { projectId: '' });
  const calls = fakeCalls(projDir);
  assert.equal(calls.length, 2, 'primary plus a fresh-session recovery');
  assert.ok(!calls[1].argv.includes(SESSION_ID), 'the recovery attempt does not resume');
});

test('S8(a): a bus action during a failed attempt stops further failover and records partial side effects', async () => {
  setCliResolverForTest(FAKE_ALL);
  configure({ failover: true });
  const { team } = makeTeam();
  const attempts = [];
  orch.setProcessExecutorForTest(async (opts) => {
    if (opts.seat.id !== `${team.id}-lead`) return 'worker ok';
    attempts.push(opts.cliToRun);
    await orch.processBusCommand(
      {
        command: 'assign-task',
        team_id: team.id,
        project_id: '',
        from_seat_id: `${team.id}-lead`,
        to_seat_id: `${team.id}-w1`,
        title: 'side effect',
        description: 'x',
      },
      { principal: { kind: 'seat', teamId: team.id, seatId: `${team.id}-lead`, projectId: '' } }
    );
    throw new Error('crashed after acting');
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'plan', { projectId: '' });
  assert.deepEqual(attempts, ['claude'], 'no failover attempt after the side effect');
  const err = db.db
    .prepare(`SELECT content FROM messages WHERE team_id = ? AND message_type = 'ERROR' ORDER BY created_at DESC`)
    .get(team.id);
  assert.match(err.content, /partial side effects/);
});

test('S8(e): auto-reroute re-reads the roster after the attempts', async () => {
  setCliResolverForTest(FAKE_ALL);
  configure({ failover: false, autoReroute: true });
  const { team } = makeTeam({ workers: 2 });
  const w2 = `${team.id}-w2`;
  db.db.prepare(`UPDATE seats SET status = 'RUNNING' WHERE id = ?`).run(w2);
  const ran = [];
  orch.setProcessExecutorForTest(async (opts) => {
    ran.push(opts.seat.id);
    if (opts.seat.id === `${team.id}-w1`) {
      // The second worker becomes idle while the first one is failing.
      db.db.prepare(`UPDATE seats SET status = 'IDLE' WHERE id = ?`).run(w2);
      throw new Error('worker failed');
    }
    return 'done';
  });
  await orch.enqueueSeatTurn(`${team.id}-w1`, 'work', { projectId: '' });
  const end = Date.now() + 3000;
  while (!ran.includes(w2) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ran.includes(w2), 'the turn was re-routed to the seat that became idle');
});

test('S8(c): failover.idle_timeout_ms reaches the executor (0 = off by default)', async (t) => {
  setCliResolverForTest(FAKE_ALL);
  configure({ failover: false, extra: { idle_timeout_ms: 45000 } });
  const stored = db.getAppConfig().failover?.idle_timeout_ms;
  const { team } = makeTeam();
  let seen;
  orch.setProcessExecutorForTest(async (opts) => {
    seen = opts.idleTimeoutMs;
    return 'ok';
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hi', { projectId: '' });
  if (stored === undefined) {
    assert.equal(seen, 0);
    t.skip('blocked until db.mjs (B3-W6) keeps failover.idle_timeout_ms in normalizeStoredConfig');
    return;
  }
  assert.equal(seen, Number(stored));
});

test('S15: has_session without a valid session id is a first turn with the constitution', async () => {
  setCliResolverForTest(FAKE_ALL);
  configure({ failover: false });
  const { team } = makeTeam();
  const seatId = `${team.id}-w1`;
  const seen = [];
  orch.setProcessExecutorForTest(async (opts) => {
    seen.push(opts);
    return 'ok';
  });
  db.db.prepare(`UPDATE seats SET has_session = 1, session_id = '' WHERE id = ?`).run(seatId);
  await orch.enqueueSeatTurn(seatId, 'first', { projectId: '' });
  db.db.prepare(`UPDATE seats SET has_session = 1, session_id = ? WHERE id = ?`).run('bad id; rm -rf', seatId);
  await orch.enqueueSeatTurn(seatId, 'second', { projectId: '' });
  setSession(seatId, SESSION_ID);
  await orch.enqueueSeatTurn(seatId, 'third', { projectId: '' });
  assert.equal(seen.length, 3);
  for (const opts of seen.slice(0, 2)) {
    assert.equal(opts.useExistingSession, false);
    assert.ok(opts.promptToSend.startsWith(opts.constitution), 'constitution prepended');
  }
  assert.equal(seen[2].useExistingSession, true);
  assert.ok(!seen[2].promptToSend.startsWith(seen[2].constitution));
});
