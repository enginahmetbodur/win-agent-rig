import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-shutdown-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-shutdown-token-0123456789';

const SHUTDOWN_SECRET = 'b1-shutdown-secret-abcdef';

const { createAppServer, waitForShutdownKills, SHUTDOWN_KILL_WAIT_MS } = await import(
  '../src/server/index.mjs'
);
const {
  db,
  getSeatById,
  getTaskById,
  getQuestionById,
  updateSeatState,
  createEphemeralSubagentSeat,
} = await import('../src/server/db.mjs');
const {
  shutdownAllProcesses,
  stopAllProcesses,
  enqueueSeatTurn,
  setProcessExecutorForTest,
  setKillProcessTreeForTest,
} = await import('../src/server/orchestrator.mjs');
const { activeProcesses, turnKey } = await import('../src/server/runtime.mjs');

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('waitForShutdownKills waits for the kills promise', async () => {
  assert.equal(SHUTDOWN_KILL_WAIT_MS, 3000);
  let release;
  const kills = new Promise((r) => (release = r));
  const result = {};
  Object.defineProperty(result, 'kills', { value: kills, enumerable: false });
  let done = false;
  const waiting = waitForShutdownKills(result, 5000).then(() => (done = true));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(done, false, 'still waiting while kills are pending');
  release([]);
  await withTimeout(waiting, 1000, 'wait after kills settled');
  assert.equal(done, true);
});

test('waitForShutdownKills gives up after the cap and tolerates a missing or rejected kills', async () => {
  const neverSettles = {};
  Object.defineProperty(neverSettles, 'kills', { value: new Promise(() => {}), enumerable: false });
  const started = Date.now();
  await withTimeout(waitForShutdownKills(neverSettles, 100), 2000, 'capped wait');
  assert.ok(Date.now() - started >= 90, 'waited for the cap');
  await withTimeout(waitForShutdownKills(undefined), 500, 'missing result');
  await withTimeout(waitForShutdownKills({}), 500, 'no kills');
  const rejected = {};
  Object.defineProperty(rejected, 'kills', { value: Promise.reject(new Error('x')), enumerable: false });
  await withTimeout(waitForShutdownKills(rejected), 500, 'rejected kills');
});

test('B1 shutdownAllProcesses keeps tasks and questions, idles seats', async (t) => {
  let shutdownRequested = 0;
  let shutdownRequestedAt = 0;
  const app = createAppServer({
    port: 0,
    token: process.env.RIG_BUS_TOKEN,
    ensureSeed: false,
    shutdownSecret: SHUTDOWN_SECRET,
    onShutdownRequested: () => {
      shutdownRequested += 1;
      shutdownRequestedAt = Date.now();
    },
  });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN };

  t.after(async () => {
    setProcessExecutorForTest(null);
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const projDir = path.join(tempDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });

  const teamRes = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'team-sd',
      name: 'Shutdown Squad',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'seat-sd-lead', name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true },
        { id: 'seat-sd-w', name: 'Worker', role: 'Dev', cli: 'claude', model: 'claude-opus-5-5', is_lead: false },
      ],
    }),
  });
  assert.equal(teamRes.status, 200);
  const projRes = await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'proj-sd',
      name: 'Shutdown Proj',
      project_path: projDir,
      team_id: 'team-sd',
      use_worktrees: false,
    }),
  });
  assert.equal(projRes.status, 200);

  /** Seeds an IN_PROGRESS task, an ESCALATED_TO_USER question, busy seats and an open sub-agent. */
  function seed(suffix) {
    const now = new Date().toISOString();
    const taskId = `task-sd-${suffix}`;
    const questionId = `q-sd-${suffix}`;
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, title, description, assigned_seat_id, status, created_at, updated_at)
       VALUES (?, 'team-sd', 'proj-sd', 'Work', 'Do work', 'seat-sd-w', 'IN_PROGRESS', ?, ?)`
    ).run(taskId, now, now);
    db.prepare(
      `INSERT INTO questions (id, team_id, project_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, status, created_at)
       VALUES (?, 'team-sd', 'proj-sd', ?, 'seat-sd-w', 'seat-sd-lead', 1, 'Which DB?', 'ESCALATED_TO_USER', ?)`
    ).run(questionId, taskId, now);
    // Base seat row (no project) and project_seat_states rows in busy states
    updateSeatState('seat-sd-w', { status: 'RUNNING', phase: 'TASK', current_action: 'Working' });
    updateSeatState('seat-sd-w', { project_id: 'proj-sd', status: 'RUNNING', phase: 'TASK', current_action: 'Working' });
    updateSeatState('seat-sd-lead', { project_id: 'proj-sd', status: 'WAITING_USER', phase: 'TASK', current_action: 'Waiting' });
    const sub = createEphemeralSubagentSeat({
      teamId: 'team-sd',
      projectId: 'proj-sd',
      parentSeat: getSeatById('seat-sd-w', 'proj-sd'),
      name: `Sub ${suffix}`,
      role: 'Helper',
      cli: 'claude',
      model: 'claude-opus-5-5',
    });
    updateSeatState(sub.id, { project_id: 'proj-sd', status: 'RUNNING', phase: 'TASK', current_action: 'Helping' });
    return { taskId, questionId, subId: sub.id };
  }

  function assertShutdownState({ taskId, questionId, subId }) {
    assert.equal(getTaskById(taskId).status, 'IN_PROGRESS');
    assert.equal(getQuestionById(questionId).status, 'ESCALATED_TO_USER');
    assert.equal(getSeatById('seat-sd-w').status, 'IDLE');
    assert.equal(getSeatById('seat-sd-w', 'proj-sd').status, 'IDLE');
    assert.equal(getSeatById('seat-sd-lead', 'proj-sd').status, 'IDLE');
    const sub = getSeatById(subId);
    assert.equal(sub.status, 'CLOSED');
    assert.ok(sub.closed_at);
  }

  await t.test('function level: running turn aborted, tasks and questions untouched, seats IDLE', async () => {
    const ids = seed('fn');
    let signalSeen = null;
    let markStarted;
    const started = new Promise((r) => {
      markStarted = r;
    });
    setProcessExecutorForTest(
      ({ signal }) =>
        new Promise((resolve, reject) => {
          signalSeen = signal;
          markStarted();
          signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
        })
    );
    const turn = enqueueSeatTurn('seat-sd-w', 'Do work', { projectId: 'proj-sd', taskId: ids.taskId });
    await withTimeout(started, 5000, 'executor start');

    const result = shutdownAllProcesses({ reason: 'test' });
    assert.ok(result && typeof result === 'object');
    assert.ok(result.aborted_turns >= 1);
    await withTimeout(turn, 5000, 'turn settles after shutdown');

    assert.equal(signalSeen.aborted, true);
    assertShutdownState(ids);
    setProcessExecutorForTest(null);
  });

  await t.test('function level: no-arg call is safe and idempotent', () => {
    const a = shutdownAllProcesses();
    const b = shutdownAllProcesses({});
    assert.equal(typeof a.idled_seats, 'number');
    assert.equal(typeof b.idled_seats, 'number');
  });

  // B1 S3 (orchestrator half): the success-path text check in runSeatTurn is removed.
  await t.test('resolved executor text that looks like an auth error is a success, no failover', async () => {
    const calls = [];
    setProcessExecutorForTest(async ({ cliToRun }) => {
      calls.push(cliToRun);
      return 'Please log in again to continue.';
    });
    const sinceId = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM activity_logs`).get().m;
    await withTimeout(
      enqueueSeatTurn('seat-sd-w', 'Explain the login flow', { projectId: 'proj-sd' }),
      5000,
      'S3 turn'
    );
    setProcessExecutorForTest(null);

    assert.equal(calls.length, 1);
    assert.equal(getSeatById('seat-sd-w', 'proj-sd').status, 'IDLE');
    const failoverLogs = db
      .prepare(
        `SELECT summary FROM activity_logs WHERE id > ? AND seat_id = 'seat-sd-w' AND (summary LIKE '%Failover%' OR summary LIKE '%auth error%')`
      )
      .all(sinceId);
    assert.deepEqual(failoverLogs, []);
  });

  await t.test('HTTP level: POST /api/internal/shutdown with the secret keeps tasks and questions', async () => {
    const ids = seed('http');
    const res = await fetch(`${baseUrl}/api/internal/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Rig-Shutdown-Secret': SHUTDOWN_SECRET },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assertShutdownState(ids);
    await new Promise((r) => setImmediate(r));
    assert.equal(shutdownRequested, 1);
  });

  await t.test('HTTP level: with a slow kill, onShutdownRequested runs only after the kills settled', async () => {
    let killsSettledAt = 0;
    setKillProcessTreeForTest(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            killsSettledAt = Date.now();
            resolve(true);
          }, 300)
        )
    );
    activeProcesses.set(turnKey('seat-sd-w', 'proj-sd'), { kill() {} });
    const before = shutdownRequested;
    const sentAt = Date.now();
    try {
      const res = await fetch(`${baseUrl}/api/internal/shutdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Rig-Shutdown-Secret': SHUTDOWN_SECRET },
        body: '{}',
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).killed_processes, 1);
      await withTimeout(
        new Promise((resolve) => {
          const poll = setInterval(() => {
            if (shutdownRequested > before) {
              clearInterval(poll);
              resolve();
            }
          }, 10);
        }),
        3000,
        'onShutdownRequested after slow kill'
      );
    } finally {
      setKillProcessTreeForTest(null);
    }
    assert.ok(killsSettledAt > 0, 'the slow kill settled');
    assert.ok(shutdownRequestedAt >= killsSettledAt, 'shutdown requested only after the kills settled');
    assert.ok(shutdownRequestedAt - sentAt >= 290, `waited for the slow kill (${shutdownRequestedAt - sentAt}ms)`);
  });

  await t.test('stopAllProcesses keeps its emergency-stop meaning (cancels tasks and questions)', () => {
    const ids = seed('stopall');
    stopAllProcesses();
    assert.equal(getTaskById(ids.taskId).status, 'CANCELLED');
    assert.equal(getQuestionById(ids.questionId).status, 'CANCELLED');
  });
});
