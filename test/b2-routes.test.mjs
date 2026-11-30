import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-routes-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-b2-routes-0123456789abcdef';

const { createAppServer } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');

const TOKEN = process.env.RIG_BUS_TOKEN;
const TEAM_ID = 'team-b2routes';

function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => {
      data += c;
    });
    sock.on('end', () => resolve(data));
    sock.on('close', () => resolve(data));
    sock.on('error', reject);
    sock.setTimeout(3000, () => {
      sock.destroy();
      resolve(data);
    });
    sock.write(text);
  });
}

const seatRows = () => db.prepare(`SELECT * FROM seats WHERE team_id = ? ORDER BY id`).all(TEAM_ID);
const teamRow = () => db.prepare(`SELECT * FROM teams WHERE id = ?`).get(TEAM_ID);
const snapshot = () => JSON.stringify({ team: teamRow(), seats: seatRows() });

test('B2 team and seat routes', async (t) => {
  const app = createAppServer({ port: 0, token: TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const api = async (method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Rig-Token': TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, body: json, headers: res.headers };
  };

  const created = await api('POST', '/api/teams', {
    id: TEAM_ID,
    name: 'Routes Team',
    description: 'original',
    seats: [
      { id: 'seat-r-lead', name: 'Lead', role: 'Manager', cli: 'claude', model: '', is_lead: true },
      { id: 'seat-r-w1', name: 'Worker One', role: 'Engineer', cli: 'claude', model: '' },
      { id: 'seat-r-w2', name: 'Worker Two', role: 'Engineer', cli: 'codex', model: '' },
    ],
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const v1 = created.body.team.version;

  await t.test('team payload carries version, permission fields and halted', async () => {
    assert.equal(typeof v1, 'number');
    const list = await api('GET', '/api/teams');
    const team = list.body.teams.find((x) => x.id === TEAM_ID);
    assert.equal(team.version, v1);
    assert.ok('permission_mode' in team);
    assert.ok('effective_permission_mode' in team);
    assert.equal(team.halted, null);
    assert.ok(team.seats.every((s) => 'can_spawn_subagents' in s));
  });

  await t.test('stale expected_version -> 409 and nothing written, on every write route', async () => {
    const stale = v1 - 1;
    const before = snapshot();
    const cases = [
      ['POST', '/api/teams', { id: TEAM_ID, name: 'Renamed', expected_version: stale, seats: [{ id: 'seat-r-lead', name: 'Lead', role: 'Manager', cli: 'claude', is_lead: true }] }],
      ['PATCH', `/api/teams/${TEAM_ID}`, { expected_version: stale, name: 'Renamed' }],
      ['POST', `/api/teams/${TEAM_ID}/seats`, { expected_version: stale, seat: { name: 'New', role: 'Engineer', cli: 'claude' } }],
      ['PATCH', `/api/teams/${TEAM_ID}/seats/seat-r-w1`, { expected_version: stale, name: 'Changed' }],
      ['DELETE', `/api/teams/${TEAM_ID}/seats/seat-r-w1?expected_version=${stale}`, undefined],
    ];
    for (const [method, urlPath, body] of cases) {
      const r = await api(method, urlPath, body);
      assert.equal(r.status, 409, `${method} ${urlPath}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.ok, false);
      assert.equal(r.body.code, 'version_conflict');
      assert.equal(r.body.current_version, v1);
      assert.equal(r.body.team?.id, TEAM_ID);
      assert.equal(snapshot(), before, `${method} ${urlPath} wrote to the database`);
    }
  });

  await t.test('PATCH team meta changes only name / description / permission_mode', async () => {
    const seatsBefore = JSON.stringify(seatRows());
    const { name, description, permission_mode, version, ...restBefore } = teamRow();
    const r = await api('PATCH', `/api/teams/${TEAM_ID}`, {
      expected_version: v1,
      name: 'Patched Team',
      description: 'patched',
      permission_mode: 'workspace',
      project_path: 'C:\\should-not-change',
      seats: [],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.team.name, 'Patched Team');
    assert.equal(r.body.team.description, 'patched');
    assert.equal(r.body.team.permission_mode, 'workspace');
    assert.equal(r.body.team.version, v1 + 1);
    const after = teamRow();
    const { name: n2, description: d2, permission_mode: p2, version: v2, ...restAfter } = after;
    assert.deepEqual(restAfter, restBefore);
    assert.equal(JSON.stringify(seatRows()), seatsBefore);
  });

  await t.test('PATCH team meta validation and 404', async () => {
    const current = teamRow().version;
    const bad = await api('PATCH', `/api/teams/${TEAM_ID}`, { expected_version: current, permission_mode: 'root' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_permission_mode');
    const missing = await api('PATCH', '/api/teams/team-does-not-exist', { expected_version: 1, name: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.ok, false);
  });

  await t.test('PATCH seat name leaves the other seats byte-identical', async () => {
    const current = teamRow().version;
    const others = () => JSON.stringify(seatRows().filter((s) => s.id !== 'seat-r-w1'));
    const othersBefore = others();
    const r = await api('PATCH', `/api/teams/${TEAM_ID}/seats/seat-r-w1`, {
      expected_version: current,
      name: 'Worker One Renamed',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true);
    assert.equal(r.body.seat.name, 'Worker One Renamed');
    assert.equal(r.body.team.version, current + 1);
    assert.equal(others(), othersBefore);
  });

  await t.test('POST seat -> 201, DELETE seat -> 200 and the team survives', async () => {
    let current = teamRow().version;
    const added = await api('POST', `/api/teams/${TEAM_ID}/seats`, {
      expected_version: current,
      seat: { name: 'Added', role: 'Engineer', cli: 'claude' },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.ok(added.body.seat?.id);
    assert.ok(added.body.team.seats.some((s) => s.id === added.body.seat.id));
    current = teamRow().version;
    const del = await api('DELETE', `/api/teams/${TEAM_ID}/seats/${added.body.seat.id}?expected_version=${current}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.ok(teamRow(), 'seat delete must not delete the team');
    assert.ok(!seatRows().some((s) => s.id === added.body.seat.id));
  });

  await t.test('missing Host header is rejected', async () => {
    const response = await rawRequest(port, 'GET / HTTP/1.0\r\n\r\n');
    assert.match(response, /^HTTP\/1\.[01] (400|403)/);
    const apiResponse = await rawRequest(port, `GET /api/teams HTTP/1.0\r\nX-Rig-Token: ${TOKEN}\r\n\r\n`);
    assert.match(apiResponse, /^HTTP\/1\.[01] (400|403)/);
  });

  await t.test('security headers on /, /api/* and an error response', async () => {
    const page = await fetch(`${baseUrl}/`);
    const apiOk = await api('GET', '/api/teams');
    const unauth = await fetch(`${baseUrl}/api/teams`);
    await page.arrayBuffer();
    await unauth.arrayBuffer();
    for (const headers of [page.headers, apiOk.headers, unauth.headers]) {
      assert.equal(headers.get('x-frame-options'), 'DENY');
      assert.equal(headers.get('x-content-type-options'), 'nosniff');
    }
    assert.equal(unauth.status, 401);
  });
});
