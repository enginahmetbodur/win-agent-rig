import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-limits-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-limits-ui-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');

// Every CLI resolves to the fake CLI fixture, never a real agent CLI.
const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeCli, claude: fakeCli, codex: fakeCli });

test.after(async () => {
  orch.setProcessExecutorForTest(async () => 'ok');
  for (let i = 0; i < 3; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
  orch.setProcessExecutorForTest(null);
  orch.setWorkspacePrepWaiter(null);
  setCliResolverForTest(null);
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam(workers) {
  seq += 1;
  const id = `b3lim${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true }];
  for (let i = 1; i <= workers; i++) {
    seats.push({ id: `${id}-w${i}`, name: `W${i}`, role: 'Dev', cli: 'claude', model: 'claude-opus-5-5' });
  }
  db.saveAppConfig({ failover: { enabled: false, auto_reroute: false } });
  return saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
}

/** Five turns on five distinct seats (so seatQueues does not serialize them); returns the peak. */
async function runFiveAndMeasure() {
  const team = makeTeam(5);
  let running = 0;
  let peak = 0;
  let done = 0;
  const releases = [];
  orch.setProcessExecutorForTest(async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((resolve) => releases.push(resolve));
    running -= 1;
    done += 1;
    return 'ok';
  });
  const turns = [];
  for (let i = 1; i <= 5; i++) {
    turns.push(orch.enqueueSeatTurn(`${team.id}-w${i}`, `job ${i}`, { projectId: '' }));
  }
  // Release executors one at a time until all five have run.
  const end = Date.now() + 5000;
  while (done < 5 && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 15));
    const next = releases.shift();
    if (next) next();
  }
  await Promise.all(turns);
  return { peak, done };
}

test('with max_concurrent_processes: 2 from app config, five queued turns never run more than two executors', async (t) => {
  db.saveAppConfig({ limits: { max_concurrent_processes: 2 } });
  if (db.getAppConfig().limits?.max_concurrent_processes !== 2) {
    t.skip('blocked until db.mjs (B3-W6) keeps limits.max_concurrent_processes in normalizeStoredConfig');
    return;
  }
  const { peak, done } = await runFiveAndMeasure();
  assert.equal(done, 5);
  assert.equal(peak, 2);
});

test('a team-scoped turn (no project id) waits for the team prep job before it runs', async () => {
  const team = makeTeam(1);
  let releasePrep;
  const prep = new Promise((r) => (releasePrep = r));
  const asked = [];
  orch.setWorkspacePrepWaiter((key) => {
    asked.push(key);
    return key === `team:${team.id}` ? prep : null;
  });
  let ran = false;
  orch.setProcessExecutorForTest(async () => {
    ran = true;
    return 'ok';
  });
  const turn = orch.enqueueSeatTurn(`${team.id}-w1`, 'work', { projectId: '' });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(asked.includes(`team:${team.id}`), 'the team prep job was looked up');
  assert.equal(ran, false, 'the executor waits for the prep job');
  releasePrep();
  await turn;
  assert.equal(ran, true);
  orch.setWorkspacePrepWaiter(null);
});

test('a removed seat leaves no per-turnKey Map entries behind', () => {
  const seatId = 'gone-seat';
  for (const pid of ['', 'p1', 'p2']) {
    const key = runtime.turnKey(seatId, pid);
    runtime.seatQueues.set(key, Promise.resolve());
    runtime.seatCancelGen.set(key, 1);
    runtime.lastSeatBroadcastState.set(key, '{}');
  }
  runtime.seatQueues.set(runtime.turnKey('other-seat', ''), Promise.resolve());
  orch.notifyTeamRosterChanged({ teamId: 'no-team', removedSeats: [{ id: seatId, name: 'Gone' }] });
  for (const map of [runtime.seatQueues, runtime.seatCancelGen, runtime.lastSeatBroadcastState]) {
    assert.equal([...map.keys()].filter((k) => k.endsWith(`::${seatId}`)).length, 0);
  }
  assert.ok(runtime.seatQueues.has(runtime.turnKey('other-seat', '')));
});

test('semaphore: an aborted waiter takes no slot and FIFO order is kept', async () => {
  runtime.setProcessLimitResolver(() => 1);
  const r1 = runtime.tryAcquireProcessSlot();
  assert.ok(r1);
  assert.equal(runtime.tryAcquireProcessSlot(), null);
  const ac = new AbortController();
  const aborted = runtime.acquireProcessSlot(ac.signal);
  const order = [];
  const w2 = runtime.acquireProcessSlot().then((rel) => (order.push('w2'), rel));
  ac.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  r1();
  r1(); // idempotent
  const rel2 = await w2;
  assert.deepEqual(order, ['w2']);
  assert.equal(runtime.processSlotStats().running, 1);
  rel2();
  assert.equal(runtime.processSlotStats().running, 0);
});

// Runs last: it replaces the orchestrator's config-backed limit resolver for this process.
test('with a cap of 2, five queued turns never run more than two executors at once', async () => {
  runtime.setProcessLimitResolver(() => 2);
  const { peak, done } = await runFiveAndMeasure();
  assert.equal(done, 5);
  assert.equal(peak, 2, 'the cap was reached but never exceeded');
});
