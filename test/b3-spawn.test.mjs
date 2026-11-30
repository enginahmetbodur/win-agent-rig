import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-spawn-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-spawn-token-0123456789abcdef';

const { createAppServer } = await import('../src/server/index.mjs');
const { db, getSeatById, nowIso } = await import('../src/server/db.mjs');
const { setProcessExecutorForTest, MAX_ACTIVE_SUBAGENTS_PER_PARENT } = await import(
  '../src/server/orchestrator.mjs'
);
const { processBusCommand } = await import('../src/server/bus-commands.mjs');

const TEAM = 'team-sp';
const PROJECT = 'proj-sp';

function spawnFrom(seatId, extra = {}) {
  return processBusCommand({
    command: 'spawn-subagent',
    team_id: TEAM,
    project_id: PROJECT,
    from_seat_id: seatId,
    name: 'Helper',
    role: 'Focused helper',
    title: 'Sub task',
    description: 'Do one focused thing',
    ...extra,
  });
}

function openChildren(parentId, projectId) {
  return db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM seats WHERE parent_seat_id = ? AND COALESCE(is_ephemeral, 0) = 1
         AND COALESCE(ephemeral_project_id, '') = ? AND COALESCE(closed_at, '') = ''`
    )
    .get(parentId, projectId).cnt;
}

async function expectSpawnNotAllowed(promise) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.statusCode, 403);
    assert.equal(err.code, 'spawn_not_allowed');
    return true;
  });
}

test('B3-W2 spawn gate: can_spawn_subagents, inheritance, per-parent limit per effective project', async (t) => {
  // Spawned sub-agents queue a turn; the fake executor keeps every real CLI out of the test.
  setProcessExecutorForTest(async () => 'Subtask noted.');
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN };

  t.after(async () => {
    await new Promise((r) => setTimeout(r, 600));
    setProcessExecutorForTest(null);
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const projDir = path.join(tempDir, 'proj-sp');
  fs.mkdirSync(projDir, { recursive: true });
  const teamRes = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: TEAM,
      name: 'Spawn team',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'sp-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
        { id: 'sp-w1', name: 'Worker 1', role: 'Dev', cli: 'claude' },
        { id: 'sp-w2', name: 'Worker 2', role: 'Dev', cli: 'claude' },
        { id: 'sp-w3', name: 'Worker 3', role: 'Dev', cli: 'claude' },
        { id: 'sp-w4', name: 'Worker 4', role: 'Dev', cli: 'claude' },
      ],
    }),
  });
  assert.equal(teamRes.status, 200, 'team created');
  const projRes = await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: PROJECT, name: 'Spawn project', project_path: projDir, team_id: TEAM, use_worktrees: false }),
  });
  assert.equal(projRes.status, 200, 'project created');

  await t.test('spawn is allowed by default and the child carries the parent flag', async () => {
    assert.equal(getSeatById('sp-w1').can_spawn_subagents, true);
    const res = await spawnFrom('sp-w1');
    assert.equal(res.ok, true);
    assert.equal(res.seat.parent_seat_id, 'sp-w1');
    assert.equal(res.seat.can_spawn_subagents, true);
    assert.equal(getSeatById(res.seat.id).can_spawn_subagents, true);
  });

  await t.test('spawn is refused with spawn_not_allowed when the sender flag is false', async () => {
    db.prepare(`UPDATE seats SET can_spawn_subagents = 0 WHERE id = 'sp-w2'`).run();
    const before = openChildren('sp-w2', PROJECT);
    await expectSpawnNotAllowed(spawnFrom('sp-w2'));
    // Through a seat principal as well (MCP / rig-bus path).
    await expectSpawnNotAllowed(
      processBusCommand(
        { command: 'spawn-subagent', title: 'x', description: 'y' },
        { principal: { kind: 'seat', teamId: TEAM, seatId: 'sp-w2', projectId: PROJECT } }
      )
    );
    assert.equal(openChildren('sp-w2', PROJECT), before, 'no sub-agent seat was created');
  });

  await t.test('a sub-agent of a seat that may not spawn cannot spawn either', async () => {
    const child = (await spawnFrom('sp-w3')).seat;
    assert.equal(child.depth, 2);
    db.prepare(`UPDATE seats SET can_spawn_subagents = 0 WHERE id = 'sp-w3'`).run();
    await expectSpawnNotAllowed(spawnFrom(child.id));
    assert.equal(openChildren(child.id, PROJECT), 0);
  });

  await t.test('the per-parent limit counts children under the effective project id', async () => {
    // A task of the project, inserted directly so no turn of sp-w4 is active (the active-turn
    // project lookup must not be what makes this test pass).
    const taskId = 'task-sp-w4';
    const now = nowIso();
    db.prepare(
      `INSERT INTO tasks (id, team_id, project_id, parent_task_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, hop_count, review_of_task_id, status, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'sp-w4', 'sp-lead', 'Parent task', '', '', 0, '', 'IN_PROGRESS', ?, ?)`
    ).run(taskId, TEAM, PROJECT, now, now);

    for (let i = 0; i < MAX_ACTIVE_SUBAGENTS_PER_PARENT; i += 1) {
      const res = await spawnFrom('sp-w4', { task_id: taskId });
      assert.equal(res.seat.ephemeral_project_id, PROJECT);
    }
    assert.equal(openChildren('sp-w4', PROJECT), MAX_ACTIVE_SUBAGENTS_PER_PARENT);

    // Same parent, no project_id in the body: the project comes from the task. Before the fix the
    // count ran under '' (0 children) while the child was created under the task's project.
    await assert.rejects(
      processBusCommand({
        command: 'spawn-subagent',
        team_id: TEAM,
        from_seat_id: 'sp-w4',
        task_id: taskId,
        title: 'One too many',
        description: 'Should be refused',
      }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.message, /Active sub-agent limit/);
        return true;
      }
    );
    assert.equal(openChildren('sp-w4', PROJECT), MAX_ACTIVE_SUBAGENTS_PER_PARENT);
    assert.equal(openChildren('sp-w4', ''), 0);
  });
});
