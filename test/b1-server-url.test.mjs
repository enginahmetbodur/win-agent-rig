import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-server-url-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-server-url-token-0123456789';
// A stale value the server must never read
const STALE_ENV_URL = 'http://127.0.0.1:1';
process.env.RIG_SERVER_URL = STALE_ENV_URL;

const runtime = await import('../src/server/runtime.mjs');
const orchestrator = await import('../src/server/orchestrator.mjs');
const { createAppServer } = await import('../src/server/index.mjs');
const { db } = await import('../src/server/db.mjs');

const { setProcessExecutorForTest, enqueueSeatTurn } = orchestrator;

test('B1 server URL: runtime accessors', async (t) => {
  await t.test('getServerUrl() is empty before the server listens', () => {
    assert.equal(runtime.getServerUrl(), '');
  });

  await t.test('orchestrator re-exports the same accessors', () => {
    assert.equal(orchestrator.setServerUrl, runtime.setServerUrl);
    assert.equal(orchestrator.getServerUrl, runtime.getServerUrl);
  });

  await t.test('setServerUrl round-trips and coerces non-strings to empty', () => {
    runtime.setServerUrl('http://127.0.0.1:9999');
    assert.equal(runtime.getServerUrl(), 'http://127.0.0.1:9999');
    runtime.setServerUrl(undefined);
    assert.equal(runtime.getServerUrl(), '');
  });
});

test('B1 server URL: child env and mcp.json use the real listening URL', async (t) => {
  const app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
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
      id: 'team-url',
      name: 'URL Squad',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'seat-url-lead', name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true },
      ],
    }),
  });
  assert.equal(teamRes.status, 200);

  async function captureTurn() {
    const calls = [];
    setProcessExecutorForTest(async (args) => {
      // The per-turn MCP config is removed when the turn ends (H1), so it is read during the attempt.
      calls.push({ ...args, mcpText: fs.readFileSync(args.mcpConfigPath, 'utf8') });
      return 'OK';
    });
    await enqueueSeatTurn('seat-url-lead', 'Hello', { projectId: '' });
    setProcessExecutorForTest(null);
    assert.equal(calls.length, 1);
    return calls[0];
  }

  // Needs B1-W1: createAppServer.start() calls setServerUrl after listening.
  await t.test('port 0: start() publishes the real URL and the executor env receives it', async () => {
    assert.equal(runtime.getServerUrl(), baseUrl);
    const call = await captureTurn();
    assert.equal(call.env.RIG_SERVER_URL, baseUrl);
  });

  // Needs B1-W5: writeSeatMcpConfig reads getServerUrl().
  await t.test('port 0: the written mcp.json contains the same URL', async () => {
    const call = await captureTurn();
    const mcp = JSON.parse(call.mcpText);
    assert.equal(mcp.mcpServers['team-bus'].env.RIG_SERVER_URL, baseUrl);
  });

  await t.test('child env takes RIG_SERVER_URL from getServerUrl(), never process.env', async () => {
    const published = 'http://127.0.0.1:65001';
    runtime.setServerUrl(published);
    try {
      const call = await captureTurn();
      assert.equal(call.env.RIG_SERVER_URL, published);
      assert.notEqual(call.env.RIG_SERVER_URL, STALE_ENV_URL);
    } finally {
      runtime.setServerUrl(baseUrl);
    }
  });
});
