import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-routes-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'test-token-b3-routes-0123456789abcdef';
process.env.RIG_SKIP_CLI_PROBES = '1';
delete process.env.RIG_DESKTOP;

const { createAppServer, defaultDemoProjectPath, createShutdownHandler } = await import(
  '../src/server/index.mjs'
);
const { db, insertMessage } = await import('../src/server/db.mjs');
const { setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');

const TOKEN = process.env.RIG_BUS_TOKEN;
const TEAM_ID = 'team-b3routes';
const SHUTDOWN_SECRET = 'b3-routes-shutdown-secret';

const gitEnv = { ...process.env };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete gitEnv[k];

function git(cwd, args) {
  const resolved = path.resolve(cwd);
  assert.ok(
    resolved.toLowerCase().startsWith(path.resolve(tempDir).toLowerCase() + path.sep),
    `refusing to run git outside the test temp dir: ${resolved}`
  );
  return execFileSync('git', args, { cwd: resolved, env: gitEnv, encoding: 'utf8', windowsHide: true });
}

const waitFor = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
};

let shutdownArgs = [];
const app = createAppServer({
  port: 0,
  token: TOKEN,
  ensureSeed: false,
  shutdownSecret: SHUTDOWN_SECRET,
  onShutdownRequested: (...args) => {
    shutdownArgs.push(args);
  },
});
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;

test.after(async () => {
  setProcessExecutorForTest(null);
  await app.close();
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function api(method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Rig-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

async function createTeam(id = TEAM_ID) {
  const r = await api('POST', '/api/teams', {
    id,
    name: `Team ${id}`,
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Manager', cli: 'claude', model: '', is_lead: true },
      { id: `${id}-w1`, name: 'Worker', role: 'Engineer', cli: 'claude', model: '' },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.team;
}

await createTeam();

test('GET /api/health (with token) carries shell and server_url', async () => {
  const r = await api('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.shell, 'web');
  assert.equal(r.body.server_url, `http://127.0.0.1:${port}`);
});

test('exact routes: DELETE /api/teams/:id/stop does not delete the team; unknown /api route is a JSON 404', async () => {
  const r = await api('DELETE', `/api/teams/${TEAM_ID}/stop`);
  assert.ok(r.status === 404 || r.status === 405, `status ${r.status}`);
  const still = await api('GET', '/api/teams');
  assert.ok(still.body.teams.some((t) => t.id === TEAM_ID), 'team still exists');

  const unknown = await api('GET', '/api/no-such-route');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'not_found');
});

test('DELETE /api/teams/:id: unknown team → 404; known team → 200 and gone', async () => {
  const missing = await api('DELETE', '/api/teams/no-such-team');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.ok, false);

  await createTeam('team-b3del');
  const del = await api('DELETE', '/api/teams/team-b3del');
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  assert.equal(db.prepare(`SELECT id FROM teams WHERE id = ?`).get('team-b3del'), undefined);
});

test('empty project_path → 400 on both project routes', async () => {
  for (const p of ['', '   ']) {
    const r = await api('POST', `/api/teams/${TEAM_ID}/project`, { project_path: p });
    assert.equal(r.status, 400, `team project route, path ${JSON.stringify(p)}`);
    const s = await api('POST', '/api/saved-projects', { project_path: p });
    assert.equal(s.status, 400, `saved-projects route, path ${JSON.stringify(p)}`);
  }
  const team = db.prepare(`SELECT project_path FROM teams WHERE id = ?`).get(TEAM_ID);
  assert.equal(team.project_path, '', 'team path unchanged (never the server cwd)');
});

test('project inside another repository → 400 project_inside_other_repo unless allow_nested_repo', async () => {
  const outer = path.join(tempDir, 'outer-repo');
  fs.mkdirSync(path.join(outer, 'sub'), { recursive: true });
  git(outer, ['init', '-q', '-b', 'main']);
  const sub = path.join(outer, 'sub');

  const refused = await api('POST', '/api/saved-projects', { project_path: sub, name: 'nested' });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'project_inside_other_repo');

  // A path that does not exist yet is checked against its nearest existing ancestor.
  const notYet = await api('POST', '/api/saved-projects', { project_path: path.join(sub, 'later', 'deeper') });
  assert.equal(notYet.status, 400);
  assert.equal(notYet.body.code, 'project_inside_other_repo');

  const teamRoute = await api('POST', `/api/teams/${TEAM_ID}/project`, { project_path: sub });
  assert.equal(teamRoute.status, 400);
  assert.equal(teamRoute.body.code, 'project_inside_other_repo');

  const allowed = await api('POST', '/api/saved-projects', {
    project_path: sub,
    name: 'nested-allowed',
    allow_nested_repo: true,
  });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(allowed.body.ok, true);

  // The repository top level itself is fine.
  const top = await api('POST', '/api/saved-projects', { project_path: outer, name: 'top' });
  assert.equal(top.status, 200, JSON.stringify(top.body));
});

test('saved project carries branch (repo → branch name, not a repo → empty string)', async () => {
  const repo = path.join(tempDir, 'branch-repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'feature-x']);
  const plain = path.join(tempDir, 'plain-dir');
  fs.mkdirSync(plain, { recursive: true });

  const inRepo = await api('POST', '/api/saved-projects', { id: 'proj-b3-branch', project_path: repo });
  assert.equal(inRepo.status, 200, JSON.stringify(inRepo.body));
  assert.equal(inRepo.body.project.branch, 'feature-x');

  const notRepo = await api('POST', '/api/saved-projects', { id: 'proj-b3-plain', project_path: plain });
  assert.equal(notRepo.status, 200, JSON.stringify(notRepo.body));
  assert.equal(notRepo.body.project.branch, '');
  assert.ok(notRepo.body.teams.length > 0);
  assert.ok(notRepo.body.teams.every((t) => t.halted === null || typeof t.halted === 'string'));

  const list = await api('GET', '/api/saved-projects');
  const byId = Object.fromEntries(list.body.projects.map((p) => [p.id, p]));
  assert.equal(byId['proj-b3-branch'].branch, 'feature-x');
  assert.equal(byId['proj-b3-plain'].branch, '');

  const legacy = await api('GET', '/api/projects');
  assert.ok(legacy.body.saved_projects.every((p) => typeof p.branch === 'string'));
});

test('default demo project path is under the user data directory, never relative to cwd', () => {
  const prev = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = path.join(tempDir, 'lad');
    assert.equal(defaultDemoProjectPath(), path.join(tempDir, 'lad', 'Win-Agent-Rig', 'workspace-demo'));
    delete process.env.LOCALAPPDATA;
    assert.equal(defaultDemoProjectPath(), path.join(os.homedir(), 'Win-Agent-Rig', 'workspace-demo'));
    assert.ok(!defaultDemoProjectPath().startsWith(process.cwd() + path.sep));
  } finally {
    if (prev === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prev;
  }
});

test('state route returns more than the old 200 messages / 300 activity rows', async () => {
  const team = await createTeam('team-b3state');
  for (let i = 0; i < 260; i++) {
    insertMessage({
      team_id: team.id,
      project_id: '',
      sender_type: 'USER',
      recipient_type: 'SEAT',
      recipient_seat_id: `${team.id}-lead`,
      message_type: 'CHAT',
      content: `m${i}`,
    });
  }
  const r = await api('GET', `/api/teams/${team.id}/state`);
  assert.equal(r.status, 200);
  assert.equal(r.body.messages.length, 260);
});

test('shutdown handler: a prior result skips the second stop and wait; repeated calls are ignored', async () => {
  const calls = { stop: 0, wait: 0, close: 0, release: 0, exit: [] };
  const make = () =>
    createShutdownHandler({
      shutdownAll: () => {
        calls.stop++;
        return { kills: Promise.resolve() };
      },
      waitKills: async () => {
        calls.wait++;
      },
      closeApp: async () => {
        calls.close++;
      },
      release: () => {
        calls.release++;
      },
      exit: (code) => calls.exit.push(code),
    });

  const withPrior = make();
  await withPrior('internal_shutdown', { stopped: { ok: true } });
  assert.equal(calls.stop, 0);
  assert.equal(calls.wait, 0);
  assert.equal(calls.close, 1);
  assert.deepEqual(calls.exit, [0]);
  await withPrior('SIGINT');
  assert.equal(calls.stop, 0, 'second call ignored');

  const fresh = make();
  await fresh('SIGINT');
  assert.equal(calls.stop, 1);
  assert.equal(calls.wait, 1);
});

test('pause / resume routes, chat while paused is held (needs B3-W1 halt state)', async () => {
  const team = await createTeam('team-b3pause');
  const executorCalls = [];
  setProcessExecutorForTest(async (args) => {
    executorCalls.push(args);
    return 'OK';
  });

  const unknown = await api('POST', '/api/teams/no-such-team/pause', {});
  assert.equal(unknown.status, 404);
  const unknownResume = await api('POST', '/api/teams/no-such-team/resume', {});
  assert.equal(unknownResume.status, 404);

  const paused = await api('POST', `/api/teams/${team.id}/pause`, {});
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.equal(paused.body.ok, true);
  assert.equal(paused.body.team_id, team.id);
  assert.equal(paused.body.halted, 'paused');
  assert.equal(typeof paused.body.held_turns, 'number');

  const teams = await api('GET', '/api/teams');
  assert.equal(teams.body.teams.find((t) => t.id === team.id).halted, 'paused');
  assert.equal(teams.body.teams.find((t) => t.id === TEAM_ID).halted, null);

  const chat = await api('POST', `/api/teams/${team.id}/chat`, { message: 'do the thing' });
  assert.equal(chat.status, 202, JSON.stringify(chat.body));
  assert.equal(chat.body.ok, true);
  assert.equal(chat.body.held, true);
  assert.equal(chat.body.message.content, 'do the thing');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(executorCalls.length, 0, 'no executor call while paused');

  const resumed = await api('POST', `/api/teams/${team.id}/resume`, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.halted, null);
  assert.ok(resumed.body.released_turns >= 1);
  assert.ok(await waitFor(() => executorCalls.length > 0), 'held turn runs after resume');

  const state = await api('GET', `/api/teams/${team.id}/state`);
  assert.equal(state.body.team.halted, null);
  setProcessExecutorForTest(null);
});

test('internal shutdown passes its stop result to onShutdownRequested (no second wait)', async () => {
  const r = await fetch(`${baseUrl}/api/internal/shutdown`, {
    method: 'POST',
    headers: { 'X-Rig-Shutdown-Secret': SHUTDOWN_SECRET },
  });
  assert.equal(r.status, 200);
  assert.ok(await waitFor(() => shutdownArgs.length === 1));
  const [arg] = shutdownArgs[0];
  assert.ok(arg && typeof arg === 'object', 'callback receives the stop result');
});
