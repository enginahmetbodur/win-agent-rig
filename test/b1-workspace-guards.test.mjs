import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-wsguard-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-wsguard-token-0123456789';

const { assertInside, writeSeatMcpConfig } = await import('../src/server/workspace.mjs');
const { setServerUrl } = await import('../src/server/runtime.mjs');
const { db } = await import('../src/server/db.mjs');

test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const base = path.join(tempDir, 'proj', '.rig-seats');

test('assertInside accepts a child path and returns it resolved', () => {
  const child = path.join(base, 'team-a', 'seat-1');
  assert.equal(assertInside(base, child), path.resolve(child));
  // Non-normalised child that still lands inside the base
  assert.equal(
    assertInside(base, path.join(base, 'team-a', '.', 'x', '..', 'seat-1')),
    path.resolve(child)
  );
  // A child whose name merely starts with two dots is still inside
  assert.equal(assertInside(base, path.join(base, '..hidden')), path.resolve(base, '..hidden'));
});

test('assertInside rejects the base itself', () => {
  assert.throws(() => assertInside(base, base), /Path escapes workspace/);
  assert.throws(() => assertInside(base, base + path.sep), /Path escapes workspace/);
});

test('assertInside rejects a sibling, including a name-prefix sibling', () => {
  assert.throws(() => assertInside(base, path.join(path.dirname(base), 'other')), /Path escapes workspace/);
  assert.throws(() => assertInside(base, `${base}-evil`), /Path escapes workspace/);
  assert.throws(() => assertInside(base, `${base}x${path.sep}file`), /Path escapes workspace/);
});

test('assertInside rejects a .. escape and an unrelated absolute path', () => {
  assert.throws(() => assertInside(base, path.join(base, '..', 'escaped')), /Path escapes workspace/);
  assert.throws(() => assertInside(base, path.join(base, 'team-a', '..', '..', '..', 'x')), /Path escapes workspace/);
  assert.throws(() => assertInside(base, path.parse(base).root), /Path escapes workspace/);
});

test('writeSeatMcpConfig writes getServerUrl() and ignores process.env.RIG_SERVER_URL', () => {
  const prevEnv = process.env.RIG_SERVER_URL;
  process.env.RIG_SERVER_URL = 'http://127.0.0.1:9';
  try {
    setServerUrl('http://127.0.0.1:54321');
    const seatMetaDir = path.join(base, 'team-a', 'seat-1');
    const { mcpConfigPath, mcpConfig } = writeSeatMcpConfig(seatMetaDir, {
      teamId: 'team-a',
      seatId: 'seat-1',
      projectId: 'proj-1',
      token: 'tok',
    });
    assert.equal(mcpConfigPath, path.join(seatMetaDir, 'mcp.json'));
    const written = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
    assert.equal(written.mcpServers['team-bus'].env.RIG_SERVER_URL, 'http://127.0.0.1:54321');
    assert.equal(mcpConfig.mcpServers['team-bus'].env.RIG_SERVER_URL, 'http://127.0.0.1:54321');
    assert.equal(written.mcpServers['team-bus'].env.RIG_TEAM_ID, 'team-a');
    assert.equal(written.mcpServers['team-bus'].env.RIG_SEAT_ID, 'seat-1');
  } finally {
    setServerUrl('');
    if (prevEnv === undefined) delete process.env.RIG_SERVER_URL;
    else process.env.RIG_SERVER_URL = prevEnv;
  }
});
