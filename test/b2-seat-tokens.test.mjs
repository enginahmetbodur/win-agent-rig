import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-seat-tokens-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-b2-seat-tokens-0123456789ab';

const { createAppServer } = await import('../src/server/index.mjs');
const { db, nowIso } = await import('../src/server/db.mjs');
const { isAllowedHost, validateWsUpgrade } = await import('../src/server/security.mjs');
const { issueSeatToken, resolveSeatToken, revokeSeatToken, revokeSeatTokens } = await import(
  '../src/server/seat-tokens.mjs'
);

const UI_TOKEN = process.env.RIG_BUS_TOKEN;
const TEAM_ID = 'team-b2tok';
const LEAD_ID = 'seat-b2tok-lead';
const WORKER_ID = 'seat-b2tok-worker';

function seedTeam() {
  const now = nowIso();
  db.prepare(
    `INSERT INTO teams (id, name, description, project_path, lead_seat_id, use_worktrees, created_at)
     VALUES (?, 'Token Team', '', '', ?, 0, ?)`
  ).run(TEAM_ID, LEAD_ID, now);
  const insertSeat = db.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase, current_action, system_prompt, updated_at)
     VALUES (?, ?, ?, ?, 'claude', '', ?, '', 0, 'IDLE', 'IDLE', 'Ready (Idle)', '', ?)`
  );
  insertSeat.run(LEAD_ID, TEAM_ID, 'Lead', 'Manager', 1, now);
  insertSeat.run(WORKER_ID, TEAM_ID, 'Worker', 'Engineer', 0, now);
}

function taskCount() {
  return db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE team_id = ?`).get(TEAM_ID).n;
}

function wsConnect(port, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const done = (result) => {
      try {
        ws.terminate();
      } catch {}
      resolve(result);
    };
    ws.once('open', () => done('open'));
    ws.once('unexpected-response', (_req, res) => done(`rejected:${res.statusCode}`));
    ws.once('error', () => done('rejected'));
  });
}

test('seat-tokens module: issue / resolve / revoke', () => {
  const token = issueSeatToken({ teamId: 't1', seatId: 's1', projectId: 'p1' });
  assert.match(token, /^rst_[0-9a-f]{64}$/);
  assert.deepEqual(resolveSeatToken(token), { teamId: 't1', seatId: 's1', projectId: 'p1' });
  assert.equal(resolveSeatToken('rst_' + '0'.repeat(64)), null);
  assert.equal(resolveSeatToken(undefined), null);
  assert.equal(resolveSeatToken(UI_TOKEN), null);

  assert.equal(revokeSeatToken(token), true);
  assert.equal(resolveSeatToken(token), null);

  const a = issueSeatToken({ teamId: 't2', seatId: 's2', projectId: '' });
  const b = issueSeatToken({ teamId: 't2', seatId: 's3', projectId: '' });
  const c = issueSeatToken({ teamId: 't3', seatId: 's4', projectId: '' });
  assert.equal(revokeSeatTokens({ seatId: 's2' }), 1);
  assert.equal(resolveSeatToken(a), null);
  assert.ok(resolveSeatToken(b));
  assert.equal(revokeSeatTokens({ teamId: 't2' }), 1);
  assert.equal(resolveSeatToken(b), null);
  assert.ok(resolveSeatToken(c));
  assert.equal(revokeSeatTokens({}), 0);
  revokeSeatTokens({ teamId: 't3' });
});

test('isAllowedHost rejects a missing Host header', () => {
  assert.equal(isAllowedHost(undefined), false);
  assert.equal(isAllowedHost(''), false);
  assert.equal(isAllowedHost('127.0.0.1:4321'), true);
  assert.equal(isAllowedHost('localhost:4321'), true);
});

test('G2: seat tokens over HTTP and WebSocket', async (t) => {
  seedTeam();
  const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    revokeSeatTokens({ teamId: TEAM_ID });
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const workerToken = issueSeatToken({ teamId: TEAM_ID, seatId: WORKER_ID, projectId: '' });

  const bus = (token, payload) =>
    fetch(`${baseUrl}/api/bus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Rig-Token': token },
      body: JSON.stringify(payload),
    });

  await t.test('seat token on GET /api/teams -> 403 seat_token_forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/teams`, { headers: { 'X-Rig-Token': workerToken } });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'seat_token_forbidden');
    assert.ok(body.error);
  });

  await t.test('seat token on GET /api/health gets no authenticated payload', async () => {
    const res = await fetch(`${baseUrl}/api/health`, { headers: { 'X-Rig-Token': workerToken } });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'seat_token_forbidden');
  });

  await t.test('seat token on the WebSocket upgrade -> rejected', async () => {
    assert.equal(validateWsUpgrade({ req: { headers: { host: `127.0.0.1:${port}`, 'x-rig-token': workerToken } } }, { port, token: UI_TOKEN }), false);
    const viaHeader = await wsConnect(port, { 'X-Rig-Token': workerToken });
    assert.match(viaHeader, /^rejected/);
    const viaUi = await wsConnect(port, { 'X-Rig-Token': UI_TOKEN });
    assert.equal(viaUi, 'open');
  });

  await t.test('seat token is accepted on POST /api/bus (status)', async () => {
    const res = await bus(workerToken, { command: 'status', team_id: TEAM_ID });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });

  await t.test('spoofed from_seat_id -> 403 and nothing written', async () => {
    const before = taskCount();
    const res = await bus(workerToken, {
      command: 'assign-task',
      team_id: TEAM_ID,
      from_seat_id: LEAD_ID,
      to_seat_id: WORKER_ID,
      title: 'spoofed',
      description: 'spoofed',
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, 'seat_identity_mismatch');
    assert.equal(taskCount(), before);
  });

  await t.test('worker token assign-task -> 403', async () => {
    const before = taskCount();
    const res = await bus(workerToken, {
      command: 'assign-task',
      team_id: TEAM_ID,
      to_seat_id: WORKER_ID,
      title: 'worker assigns',
      description: 'worker assigns',
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).ok, false);
    assert.equal(taskCount(), before);
  });

  await t.test('token revoked after the turn -> 401', async () => {
    const turnToken = issueSeatToken({ teamId: TEAM_ID, seatId: LEAD_ID, projectId: '' });
    const ok = await bus(turnToken, { command: 'status', team_id: TEAM_ID });
    assert.equal(ok.status, 200);
    revokeSeatToken(turnToken);
    const res = await bus(turnToken, { command: 'status', team_id: TEAM_ID });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).ok, false);
  });
});
