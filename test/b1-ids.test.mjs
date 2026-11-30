import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-ids-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-b1-ids-0123456789abcdef';

const { createAppServer } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');
const { assertSafeId, SAFE_ID_RE } = await import('../src/server/security.mjs');

test('B1 safe ids', async (t) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
  const port = await app.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const postTeam = (id) =>
    fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Rig-Token': process.env.RIG_BUS_TOKEN },
      body: JSON.stringify({
        id,
        name: `Team ${id}`,
        seats: [{ name: 'Lead', role: 'Manager', cli: 'claude', is_lead: true }],
      }),
    });

  await t.test("POST /api/teams with id '..' returns 400", async () => {
    const r = await postTeam('..');
    assert.equal(r.status, 400);
  });

  await t.test("POST /api/teams with id '.x' returns 400", async () => {
    const r = await postTeam('.x');
    assert.equal(r.status, 400);
  });

  await t.test("POST /api/teams with id 'a.b' returns 200", async () => {
    const r = await postTeam('a.b');
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.team.id, 'a.b');
  });

  await t.test('assertSafeId rejects dot-dot anywhere and a non-alphanumeric first char', () => {
    assert.equal(SAFE_ID_RE.source, '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$');
    for (const bad of ['..', 'a..b', 'ab..', '.x', '-x', '_x', '', 'a/b', 'a\\b', 'x'.repeat(81)]) {
      assert.throws(() => assertSafeId(bad, 'team_id'), undefined, `expected rejection of ${bad}`);
    }
    for (const good of ['a', 'a.b', 'team-aspnet-core', 'seat_1', 'A9', 'x'.repeat(80)]) {
      assert.equal(assertSafeId(good, 'team_id'), good);
    }
  });
});
