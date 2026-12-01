import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const execFileAsync = promisify(execFile);

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-mcp-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'mcp-test-token-0123456789';

// A failure here ends the process before any test is reported; print it so the log keeps the cause.
let createAppServer;
let db;
let getTaskById;
let setProcessExecutorForTest;
try {
  ({ createAppServer } = await import('../src/server/index.mjs'));
  ({ db, getTaskById } = await import('../src/server/db.mjs'));
  ({ setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs'));
} catch (err) {
  console.error('[mcp-and-cli set-up failed]', err);
  throw err;
}

test('MCP stdio server and rig-bus CLI helper (P2)', async (t) => {
  setProcessExecutorForTest(async () => 'OK');
  let app;
  let port;
  try {
    app = createAppServer({ port: 0, token: process.env.RIG_BUS_TOKEN, ensureSeed: false });
    port = await app.start();
  } catch (err) {
    console.error('[mcp-and-cli set-up failed]', err);
    throw err;
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Rig-Token': process.env.RIG_BUS_TOKEN,
  };

  t.after(async () => {
    setProcessExecutorForTest(null);
    await app.close();
    try {
      db.close();
    } catch {}
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const projDir = path.join(tempDir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });

  await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'team-mcp',
      name: 'MCP Team',
      project_path: projDir,
      use_worktrees: false,
      seats: [
        { id: 'seat-lead-mcp', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
        { id: 'seat-worker-mcp', name: 'Worker', role: 'Dev', cli: 'claude', is_lead: false },
      ],
    }),
  });

  await fetch(`${baseUrl}/api/saved-projects`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'proj-mcp',
      name: 'MCP Proj',
      project_path: projDir,
      team_id: 'team-mcp',
      use_worktrees: false,
    }),
  });

  // Create an active task assigned to the worker
  const assignRes = await fetch(`${baseUrl}/api/bus`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      command: 'assign-task',
      team_id: 'team-mcp',
      project_id: 'proj-mcp',
      from_seat_id: 'seat-lead-mcp',
      to_seat_id: 'seat-worker-mcp',
      title: 'MCP Task',
      description: 'Test forwarding RIG_TASK_ID',
    }),
  });
  const assignJson = await assignRes.json();
  assert.equal(assignJson.ok, true);
  const taskId = assignJson.task.id;

  await t.test('team-bus-mcp.mjs JSON-RPC protocol, env forwarding, and error propagation', async () => {
    const mcpChild = spawn(process.execPath, [path.resolve('src/mcp/team-bus-mcp.mjs')], {
      env: {
        ...process.env,
        RIG_SERVER_URL: baseUrl,
        RIG_TEAM_ID: 'team-mcp',
        RIG_PROJECT_ID: 'proj-mcp',
        RIG_SEAT_ID: 'seat-worker-mcp',
        RIG_TASK_ID: taskId,
        RIG_BUS_TOKEN: process.env.RIG_BUS_TOKEN,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    t.after(() => {
      try {
        mcpChild.kill();
      } catch {}
    });

    const rl = readline.createInterface({ input: mcpChild.stdout });
    t.after(() => rl.close());
    const pending = new Map();
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    let nextId = 1;
    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 15000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const initResp = await rpc('initialize');
    assert.equal(initResp.result.protocolVersion, '2024-11-05');
    assert.equal(initResp.result.serverInfo.name, 'win-agent-rig-team-bus');

    const listResp = await rpc('tools/list');
    assert.equal(listResp.result.tools.length, 8);
    assert.ok(listResp.result.tools.some((tl) => tl.name === 'spawn_subagent'));
    assert.ok(listResp.result.tools.some((tl) => tl.name === 'ask_user'));

    const unknownResp = await rpc('nonexistent/method');
    assert.equal(unknownResp.error.code, -32601);

    // Worker calling Lead-only assign_task must return isError: true
    const forbiddenResp = await rpc('tools/call', {
      name: 'assign_task',
      arguments: { to_seat_id: 'seat-worker-mcp', title: 'X', description: 'Y' },
    });
    assert.equal(forbiddenResp.result.isError, true);

    // Worker calling submit_report WITHOUT task_id forwards RIG_TASK_ID and completes task
    const reportResp = await rpc('tools/call', {
      name: 'submit_report',
      arguments: { summary: 'Completed via MCP stdio!' },
    });
    assert.equal(reportResp.result.isError, false);
    const updatedTask = getTaskById(taskId);
    assert.equal(updatedTask.status, 'COMPLETED');
    assert.equal(updatedTask.report_summary, 'Completed via MCP stdio!');
  });

  await t.test('rig-bus.mjs forwards token/project_id and surfaces HTTP errors cleanly', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.resolve('bin/rig-bus.mjs'), 'status'],
      {
        env: {
          ...process.env,
          RIG_SERVER_URL: baseUrl,
          RIG_TEAM_ID: 'team-mcp',
          RIG_PROJECT_ID: 'proj-mcp',
          RIG_SEAT_ID: 'seat-lead-p1',
          RIG_BUS_TOKEN: process.env.RIG_BUS_TOKEN,
        },
        encoding: 'utf8',
        windowsHide: true,
      }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tasks[0].id, taskId);

    // Unauthorized request returns exit code 1 with clean [RIG-BUS ERROR]
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [path.resolve('bin/rig-bus.mjs'), 'status'], {
          env: {
            ...process.env,
            RIG_SERVER_URL: baseUrl,
            RIG_TEAM_ID: 'team-mcp',
            RIG_BUS_TOKEN: 'bad-token',
          },
          encoding: 'utf8',
          windowsHide: true,
        }),
      (err) => {
        assert.match(String(err.stderr || ''), /RIG-BUS ERROR/);
        return true;
      }
    );
  });
});
