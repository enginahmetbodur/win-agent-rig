import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-actions-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-actions-token-0123456789abcdef';

const { createAppServer } = await import('../src/server/index.mjs');
const dbModule = await import('../src/server/db.mjs');
const { db } = dbModule;
const runtime = await import('../src/server/runtime.mjs');
const { setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { processBusCommand } = await import('../src/server/bus-commands.mjs');

const TEAM = 'team-h';
const PROJECT = 'proj-h';

/**
 * Halt through runtime.setTeamHalt (B3-W1) when it exists; the stored teams.paused flag is written
 * too so the bus-commands fallback (used until runtime provides getTeamHalt) sees the same state.
 */
function haltTeam(state) {
  if (typeof runtime.setTeamHalt === 'function') runtime.setTeamHalt(TEAM, state);
  if (typeof dbModule.setTeamPaused === 'function') dbModule.setTeamPaused(TEAM, state === 'paused');
  else db.prepare(`UPDATE teams SET paused = ? WHERE id = ?`).run(state === 'paused' ? 1 : 0, TEAM);
}

const taskCount = () => db.prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE team_id = ?`).get(TEAM).cnt;

async function expectHalted(promise) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, 'team_halted');
    return true;
  });
}

const assignPayload = () => ({
  command: 'assign-task',
  team_id: TEAM,
  project_id: PROJECT,
  from_seat_id: 'h-lead',
  to_seat_id: 'h-w1',
  title: 'Halted work',
  description: 'Must not be created while halted',
});

test('B3-W2 bus actions: halted team, read-only status, errors surface as error objects', async (t) => {
  setProcessExecutorForTest(async () => 'OK');
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN };

  t.after(async () => {
    try {
      haltTeam(null);
    } catch {}
    await new Promise((r) => setTimeout(r, 600));
    setProcessExecutorForTest(null);
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const projDir = path.join(tempDir, 'proj-h');
  fs.mkdirSync(projDir, { recursive: true });
  const teamRes = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: TEAM,
      name: 'Halt team',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'h-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
        { id: 'h-w1', name: 'Worker', role: 'Dev', cli: 'claude' },
      ],
    }),
  });
  assert.equal(teamRes.status, 200, 'team created');
  const projRes = await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: PROJECT, name: 'Halt project', project_path: projDir, team_id: TEAM, use_worktrees: false }),
  });
  assert.equal(projRes.status, 200, 'project created');

  await t.test('a mutating command for a stopped team is refused with 409 team_halted', async () => {
    haltTeam('stopped');
    const before = taskCount();
    await expectHalted(processBusCommand(assignPayload()));
    await expectHalted(
      processBusCommand(
        { command: 'spawn-subagent', title: 'x', description: 'y' },
        { principal: { kind: 'seat', teamId: TEAM, seatId: 'h-w1', projectId: PROJECT } }
      )
    );
    await expectHalted(
      processBusCommand({ command: 'ask-manager', team_id: TEAM, project_id: PROJECT, from_seat_id: 'h-w1', question: 'q?' })
    );
    assert.equal(taskCount(), before, 'no task was written');
    assert.equal(
      db.prepare(`SELECT COUNT(*) AS cnt FROM questions WHERE team_id = ?`).get(TEAM).cnt,
      0,
      'no question was written'
    );
  });

  await t.test('status still answers for a paused team', async () => {
    haltTeam('paused');
    const res = await processBusCommand(
      { command: 'status' },
      { principal: { kind: 'seat', teamId: TEAM, seatId: 'h-w1', projectId: PROJECT } }
    );
    assert.equal(res.ok, true);
    assert.equal(res.team.id, TEAM);
  });

  await t.test('a paused team still runs mutating commands (B14); the turns they start are held', async () => {
    haltTeam('paused');
    const before = taskCount();
    const res = await processBusCommand(assignPayload());
    assert.equal(res.ok, true);
    assert.equal(taskCount(), before + 1, 'the task was written while paused');
    assert.ok(runtime.heldTurnCount(TEAM) >= 1, 'the worker turn is held');
    runtime.clearHeldTurns(TEAM);
  });

  await t.test('the HTTP bus route returns 409 with code team_halted for a stopped team', async () => {
    haltTeam('stopped');
    const res = await fetch(`${baseUrl}/api/bus`, { method: 'POST', headers, body: JSON.stringify(assignPayload()) });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'team_halted');
  });

  await t.test('a stopped team refuses mutating commands too (requires runtime.setTeamHalt)', async (st) => {
    if (typeof runtime.setTeamHalt !== 'function') {
      st.skip('runtime.setTeamHalt (B3-W1) not present yet');
      return;
    }
    haltTeam('stopped');
    await expectHalted(processBusCommand(assignPayload()));
  });

  await t.test('after the halt is cleared the same command runs', async () => {
    haltTeam(null);
    const res = await processBusCommand(assignPayload());
    assert.equal(res.ok, true);
    assert.equal(res.task.title, 'Halted work');
  });

  await t.test('a command with a missing required field rejects with a coded error and writes nothing', async () => {
    const before = db.prepare(`SELECT COUNT(*) AS cnt FROM questions WHERE team_id = ?`).get(TEAM).cnt;
    await assert.rejects(
      processBusCommand({ command: 'ask-manager', team_id: TEAM, project_id: PROJECT, from_seat_id: 'h-w1' }),
      (err) => {
        assert.equal(err instanceof Error, true);
        assert.equal(typeof err.statusCode, 'number');
        assert.equal(err.statusCode, 400);
        assert.equal(typeof err.code, 'string');
        return true;
      }
    );
    await assert.rejects(
      processBusCommand({ command: 'escalate-user', team_id: TEAM, project_id: PROJECT, from_seat_id: 'h-lead' }),
      (err) => err.statusCode === 400 && typeof err.code === 'string'
    );
    assert.equal(db.prepare(`SELECT COUNT(*) AS cnt FROM questions WHERE team_id = ?`).get(TEAM).cnt, before);
  });

  await t.test('an unexpected exception inside the handler surfaces as an error object with statusCode and code', async () => {
    const hostile = {
      get command() {
        throw new TypeError('boom from payload getter');
      },
      team_id: TEAM,
    };
    await assert.rejects(processBusCommand(hostile), (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err.statusCode, 500);
      assert.equal(err.code, 'bus_command_failed');
      assert.match(err.message, /boom from payload getter/);
      return true;
    });
    // A non-object payload is not a crash either.
    await assert.rejects(processBusCommand('not-an-object'), (err) => typeof err.statusCode === 'number');
  });
});
