import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-bus-identity-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b2-bus-identity-token-0123456789';

const { createAppServer } = await import('../src/server/index.mjs');
const { db, getTaskById } = await import('../src/server/db.mjs');
const { setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { processBusCommand } = await import('../src/server/bus-commands.mjs');

const RIG_BUS = path.resolve('bin/rig-bus.mjs');
const TEAM_BUS_MCP = path.resolve('src/mcp/team-bus-mcp.mjs');

const seatPrincipal = (teamId, seatId, projectId) => ({ kind: 'seat', teamId, seatId, projectId });

async function expectMismatch(promise) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.statusCode, 403);
    assert.equal(err.code, 'seat_identity_mismatch');
    return true;
  });
}

/** Child env without any inherited RIG_* identity or server URL. */
function childEnv(extra) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^RIG_/i.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

function runNode(args, env, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`node ${args.join(' ')} timed out`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Minimal HTTP server that records every /api/bus body it receives. */
async function startCaptureServer() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      bodies.push({ url: req.url, token: req.headers['x-rig-token'], body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, bodies, close: () => new Promise((r) => server.close(r)) };
}

/** Spawns the MCP server and returns an rpc helper; the caller must call close(). */
function startMcp(env) {
  const child = spawn(process.execPath, [TEAM_BUS_MCP], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const rl = readline.createInterface({ input: child.stdout });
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
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('close', () => resolve());
      try {
        child.stdin.end();
      } catch {}
      child.kill();
    });
  return { rpc, close };
}

test('B2-W3 bus identity: processBusCommand principal rules, MCP and rig-bus identity', async (t) => {
  setProcessExecutorForTest(async () => 'OK');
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

  for (const key of ['a', 'b']) {
    const projDir = path.join(tempDir, `proj-${key}`);
    fs.mkdirSync(projDir, { recursive: true });
    const teamRes = await fetch(`${baseUrl}/api/teams`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: `team-${key}`,
        name: `Team ${key}`,
        project_path: projDir,
        use_worktrees: false,
        seats: [
          { id: `seat-lead-${key}`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
          { id: `seat-worker-${key}`, name: 'Worker', role: 'Dev', cli: 'claude', is_lead: false },
        ],
      }),
    });
    assert.equal(teamRes.status, 200, `team-${key} created`);
    const projRes = await fetch(`${baseUrl}/api/saved-projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: `proj-${key}`,
        name: `Proj ${key}`,
        project_path: projDir,
        team_id: `team-${key}`,
        use_worktrees: false,
      }),
    });
    assert.equal(projRes.status, 200, `proj-${key} created`);
  }

  // A task and a question that belong to team B (created through the internal, principal-less path).
  const foreignTask = (
    await processBusCommand({
      command: 'assign-task',
      team_id: 'team-b',
      project_id: 'proj-b',
      from_seat_id: 'seat-lead-b',
      to_seat_id: 'seat-worker-b',
      title: 'Team B task',
      description: 'belongs to team B',
    })
  ).task;
  const foreignQuestion = (
    await processBusCommand({
      command: 'ask-manager',
      team_id: 'team-b',
      project_id: 'proj-b',
      from_seat_id: 'seat-worker-b',
      task_id: foreignTask.id,
      question: 'Team B question?',
    })
  ).question;

  const leadA = seatPrincipal('team-a', 'seat-lead-a', 'proj-a');
  const workerA = seatPrincipal('team-a', 'seat-worker-a', 'proj-a');

  await t.test('seat principal: identity taken from the principal when the body omits it', async () => {
    const res = await processBusCommand({ command: 'status' }, { principal: leadA });
    assert.equal(res.ok, true);
    assert.equal(res.team.id, 'team-a');
  });

  await t.test('seat principal with a matching body passes', async () => {
    const res = await processBusCommand(
      {
        command: 'assign-task',
        team_id: 'team-a',
        project_id: 'proj-a',
        from_seat_id: 'seat-lead-a',
        to_seat_id: 'seat-worker-a',
        title: 'Own task',
        description: 'matching identity',
      },
      { principal: leadA }
    );
    assert.equal(res.ok, true);
    assert.equal(res.task.team_id, 'team-a');
    assert.equal(res.task.created_by_seat_id, 'seat-lead-a');
    assert.equal(res.task.project_id, 'proj-a');
  });

  await t.test('seat principal: conflicting from_seat_id -> 403 seat_identity_mismatch', async () => {
    // The worker tries to act as its lead (would otherwise be allowed to assign tasks).
    await expectMismatch(
      processBusCommand(
        {
          command: 'assign-task',
          from_seat_id: 'seat-lead-a',
          to_seat_id: 'seat-worker-a',
          title: 'Spoofed',
          description: 'spoofed lead',
        },
        { principal: workerA }
      )
    );
  });

  await t.test('seat principal: conflicting team_id or project_id -> 403 seat_identity_mismatch', async () => {
    await expectMismatch(processBusCommand({ command: 'status', team_id: 'team-b' }, { principal: leadA }));
    await expectMismatch(processBusCommand({ command: 'status', project_id: 'proj-b' }, { principal: leadA }));
  });

  await t.test('seat principal: task or question of another team -> 403 seat_identity_mismatch', async () => {
    await expectMismatch(
      processBusCommand(
        { command: 'submit-report', task_id: foreignTask.id, summary: 'not mine', changed_files: [] },
        { principal: workerA }
      )
    );
    await expectMismatch(
      processBusCommand(
        { command: 'answer-agent', question_id: foreignQuestion.id, answer: 'not mine' },
        { principal: leadA }
      )
    );
    await expectMismatch(
      processBusCommand(
        {
          command: 'assign-task',
          to_seat_id: 'seat-worker-a',
          parent_task_id: foreignTask.id,
          title: 'Child of foreign',
          description: 'x',
        },
        { principal: leadA }
      )
    );
    // Background turns of team B may move the task on; only the rejected writes must be absent.
    assert.notEqual(getTaskById(foreignTask.id).report_summary, 'not mine', 'foreign task not reported');
    const q = db.prepare('SELECT manager_answer FROM questions WHERE id = ?').get(foreignQuestion.id);
    assert.notEqual(q.manager_answer, 'not mine', 'foreign question not answered');
    const children = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ?').get(foreignTask.id);
    assert.equal(children.n, 0, 'no child task under a foreign parent');
  });

  await t.test('seat principal: task of the same team but another project -> 403', async () => {
    const own = await processBusCommand(
      { command: 'assign-task', to_seat_id: 'seat-worker-a', title: 'Other project', description: 'x' },
      { principal: leadA }
    );
    db.prepare('UPDATE tasks SET project_id = ? WHERE id = ?').run('proj-other', own.task.id);
    await expectMismatch(
      processBusCommand(
        { command: 'submit-report', task_id: own.task.id, summary: 'wrong project', changed_files: [] },
        { principal: workerA }
      )
    );
  });

  await t.test('no principal and ui principal: unchanged behaviour (body identity is used)', async () => {
    const noPrincipal = await processBusCommand({
      command: 'assign-task',
      team_id: 'team-b',
      project_id: 'proj-b',
      from_seat_id: 'seat-lead-b',
      to_seat_id: 'seat-worker-b',
      title: 'Internal caller',
      description: 'x',
    });
    assert.equal(noPrincipal.ok, true);
    assert.equal(noPrincipal.task.created_by_seat_id, 'seat-lead-b');

    const ui = await processBusCommand(
      { command: 'status', team_id: 'team-b', project_id: 'proj-b' },
      { principal: { kind: 'ui' } }
    );
    assert.equal(ui.team.id, 'team-b');

    // Existing permission checks still apply without a principal.
    await assert.rejects(
      processBusCommand({
        command: 'assign-task',
        team_id: 'team-b',
        project_id: 'proj-b',
        from_seat_id: 'seat-worker-b',
        to_seat_id: 'seat-lead-b',
        title: 'x',
        description: 'x',
      }),
      (err) => err.statusCode === 403 && err.code !== 'seat_identity_mismatch'
    );
  });

  await t.test('rig-bus.mjs: payload cannot override the env identity; token is sent', async () => {
    const capture = await startCaptureServer();
    try {
      const payload = JSON.stringify({
        team_id: 'spoof-team',
        project_id: 'spoof-project',
        from_seat_id: 'spoof-seat',
        task_id: 'task-1',
        summary: 'hello',
      });
      const { code, stderr } = await runNode(
        [RIG_BUS, 'submit-report', payload],
        childEnv({
          RIG_SERVER_URL: capture.url,
          RIG_TEAM_ID: 'team-a',
          RIG_PROJECT_ID: 'proj-a',
          RIG_SEAT_ID: 'seat-worker-a',
          RIG_BUS_TOKEN: 'rst_env_token',
        })
      );
      assert.equal(code, 0, stderr);
      assert.equal(capture.bodies.length, 1);
      const seen = capture.bodies[0];
      assert.equal(seen.url, '/api/bus');
      assert.equal(seen.token, 'rst_env_token');
      assert.equal(seen.body.command, 'submit-report');
      assert.equal(seen.body.team_id, 'team-a');
      assert.equal(seen.body.project_id, 'proj-a');
      assert.equal(seen.body.from_seat_id, 'seat-worker-a');
      assert.equal(seen.body.task_id, 'task-1');
      assert.equal(seen.body.summary, 'hello');
    } finally {
      await capture.close();
    }
  });

  await t.test('rig-bus.mjs: missing or empty RIG_SERVER_URL -> exit 2 with a clear message', async () => {
    for (const urlEnv of [{}, { RIG_SERVER_URL: '' }]) {
      const { code, stderr } = await runNode(
        [RIG_BUS, 'status'],
        childEnv({ ...urlEnv, RIG_TEAM_ID: 'team-a', RIG_SEAT_ID: 'seat-lead-a', RIG_BUS_TOKEN: 'x' })
      );
      assert.equal(code, 2);
      assert.match(stderr, /RIG_SERVER_URL is not set/);
    }
  });

  await t.test('team-bus-mcp.mjs: tool arguments cannot override the env identity', async () => {
    const capture = await startCaptureServer();
    const mcp = startMcp(
      childEnv({
        RIG_SERVER_URL: capture.url,
        RIG_TEAM_ID: 'team-a',
        RIG_PROJECT_ID: 'proj-a',
        RIG_SEAT_ID: 'seat-worker-a',
        RIG_TASK_ID: 'task-env',
        RIG_BUS_TOKEN: 'rst_env_token',
      })
    );
    try {
      const resp = await mcp.rpc('tools/call', {
        name: 'submit_report',
        arguments: {
          summary: 'via mcp',
          team_id: 'spoof-team',
          project_id: 'spoof-project',
          from_seat_id: 'spoof-seat',
        },
      });
      assert.equal(resp.result.isError, false);
      assert.equal(capture.bodies.length, 1);
      const seen = capture.bodies[0];
      assert.equal(seen.token, 'rst_env_token');
      assert.equal(seen.body.command, 'submit-report');
      assert.equal(seen.body.team_id, 'team-a');
      assert.equal(seen.body.project_id, 'proj-a');
      assert.equal(seen.body.from_seat_id, 'seat-worker-a');
      assert.equal(seen.body.task_id, 'task-env');
      assert.equal(seen.body.summary, 'via mcp');
    } finally {
      await mcp.close();
      await capture.close();
    }
  });

  await t.test('team-bus-mcp.mjs: missing RIG_SERVER_URL -> tools/call returns a tool error', async () => {
    const mcp = startMcp(childEnv({ RIG_TEAM_ID: 'team-a', RIG_SEAT_ID: 'seat-lead-a', RIG_BUS_TOKEN: 'x' }));
    try {
      const init = await mcp.rpc('initialize');
      assert.equal(init.result.serverInfo.name, 'win-agent-rig-team-bus');
      const resp = await mcp.rpc('tools/call', { name: 'get_team_status', arguments: {} });
      assert.equal(resp.error, undefined);
      assert.equal(resp.result.isError, true);
      assert.match(resp.result.content[0].text, /RIG_SERVER_URL is not set/);
    } finally {
      await mcp.close();
    }
  });
});
