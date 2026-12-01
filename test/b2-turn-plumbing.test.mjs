import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-plumbing-'));
const UI_TOKEN = 'b2-plumbing-ui-token-0123456789abcdef';
const SHUTDOWN_SECRET = 'b2-plumbing-shutdown-secret-0123456789';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = SHUTDOWN_SECRET;

const { createAppServer } = await import('../src/server/index.mjs');
const { db, saveAppConfig, getAppConfig, getTeamById } = await import('../src/server/db.mjs');
const { effectivePermissionMode } = await import('../src/server/team-store.mjs');
const { enqueueSeatTurn, setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { resolveSeatToken } = await import('../src/server/seat-tokens.mjs');
const {
  browseDirectoryAsync,
  buildSeatConstitution,
  cleanupSeatWorktree,
  createNewFolder,
  prepareTeamWorkspacesAsync,
} = await import('../src/server/workspace.mjs');

const GUARANTEED_RE = /<rig-action>` blocks are the guaranteed way to reach the team bus/;

function git(cwd, args) {
  const resolved = path.resolve(cwd);
  assert.ok(
    resolved.toLowerCase().startsWith(path.resolve(tempDir).toLowerCase() + path.sep),
    `refusing to run git outside the test temp dir: ${resolved}`
  );
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', '-c', 'commit.gpgsign=false', ...args],
    { cwd: resolved, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function makeRepo(name) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

test.after(async () => {
  setProcessExecutorForTest(null);
  await app.close();
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function createTeam(id, permissionMode) {
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const res = await fetch(`${baseUrl}/api/teams`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id,
      name: `Squad ${id}`,
      project_path: projDir,
      use_worktrees: false,
      permission_mode: permissionMode,
      seats: [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true }],
    }),
  });
  assert.equal(res.status, 200, await res.text());
  return { teamId: id, seatId: `${id}-lead`, projDir };
}

async function captureTurn(seatId, executor = async () => 'OK') {
  const calls = [];
  setProcessExecutorForTest(async (args) => {
    // The per-turn MCP config is removed when the turn ends (H1), so it is read during the attempt.
    calls.push({
      ...args,
      tokenSeenDuringTurn: resolveSeatToken(args.env?.RIG_BUS_TOKEN),
      mcpText: fs.readFileSync(args.mcpConfigPath, 'utf8'),
    });
    return executor(args);
  });
  try {
    await enqueueSeatTurn(seatId, 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.ok(calls.length >= 1, 'the executor ran');
  // Wiring: the executor gets exactly the mode effectivePermissionMode computes for this turn,
  // the same one on every attempt.
  for (const c of calls) {
    assert.equal(c.permissionMode, effectivePermissionMode(c.team, c.appConfig));
    assert.equal(c.permissionMode, calls[0].permissionMode);
  }
  return calls;
}

function assertTeamModeStored(teamId, mode) {
  assert.equal(
    getTeamById(teamId)?.permission_mode,
    mode,
    'needs B2-W4: teams.permission_mode persisted by POST /api/teams'
  );
}

function assertAppModeStored(mode) {
  assert.equal(
    getAppConfig().security?.permission_mode,
    mode,
    'needs B2-W4: security.permission_mode kept by saveAppConfig/getAppConfig'
  );
}

test('B2-W5 turn: the agent gets a per-turn rst_ seat token that is revoked when the turn ends', async () => {
  const { teamId, seatId } = await createTeam('team-b2tok', '');
  const [call] = await captureTurn(seatId);
  const token = call.env.RIG_BUS_TOKEN;
  assert.match(token, /^rst_[0-9a-f]{64}$/);
  assert.deepEqual(call.tokenSeenDuringTurn, { teamId, seatId, projectId: '' });
  assert.equal(resolveSeatToken(token), null, 'revoked after the turn');

  const mcp = JSON.parse(call.mcpText);
  assert.equal(mcp.mcpServers['team-bus'].env.RIG_BUS_TOKEN, token, 'mcp.json carries the same seat token');
  assert.equal(fs.existsSync(call.mcpConfigPath), false, 'the per-turn mcp.json is removed after the turn');

  const [second] = await captureTurn(seatId);
  assert.notEqual(second.env.RIG_BUS_TOKEN, token, 'every turn mints a new token');
});

test('B2-W5 turn: the token is revoked even when every attempt fails', async () => {
  const { seatId } = await createTeam('team-b2fail', '');
  const calls = await captureTurn(seatId, async () => {
    throw new Error('provider down');
  });
  for (const c of calls) assert.equal(resolveSeatToken(c.env.RIG_BUS_TOKEN), null);
});

test('B2-W5 turn: the child env never carries the shutdown secret, the db path or the UI token', async () => {
  const { seatId } = await createTeam('team-b2env', '');
  const [call] = await captureTurn(seatId);
  assert.equal(call.env.RIG_SHUTDOWN_SECRET, undefined);
  assert.equal(call.env.RIG_DB_PATH, undefined);
  for (const [k, v] of Object.entries(call.env)) {
    assert.ok(!String(v).includes(UI_TOKEN), `env ${k} must not contain the UI token`);
    assert.ok(!String(v).includes(SHUTDOWN_SECRET), `env ${k} must not contain the shutdown secret`);
  }
  assert.equal(call.env.RIG_SEAT_ID, seatId);
  assert.equal(call.env.RIG_SERVER_URL, baseUrl);
  assert.equal(call.env.FORCE_COLOR, '0');
  assert.ok(!call.mcpText.includes(UI_TOKEN), 'mcp.json never holds the UI token');
});

async function failoverTurn(seatId) {
  saveAppConfig({
    providers: { claude: { enabled: true }, agy: { enabled: true } },
    failover: { enabled: true, auto_reroute: false, allow_http_failover: false },
  });
  const calls = await captureTurn(seatId, async ({ cliToRun }) => {
    if (cliToRun === 'claude') throw new Error('claude down');
    return 'Handled by failover';
  });
  assert.ok(calls.length >= 2, 'a failover attempt ran');
  assert.ok(calls.some((c) => c.cliToRun !== 'claude'));
  return calls;
}

test('B2-W5 turn: permissionMode is guarded when neither the team nor the app config sets one', async () => {
  const inherit = await createTeam('team-b2def', '');
  assert.equal((await captureTurn(inherit.seatId))[0].permissionMode, 'guarded');
});

test('B2-W5 turn: a team that inherits gets the app config mode, failover attempts included', async () => {
  const inherit = await createTeam('team-b2inh', '');
  saveAppConfig({ security: { permission_mode: 'workspace' } });
  try {
    assertAppModeStored('workspace');
    assert.equal((await captureTurn(inherit.seatId))[0].permissionMode, 'workspace');
    for (const c of await failoverTurn(inherit.seatId)) assert.equal(c.permissionMode, 'workspace');
  } finally {
    saveAppConfig({ security: { permission_mode: 'bypass' } });
  }
  assert.equal((await captureTurn(inherit.seatId))[0].permissionMode, 'bypass');
});

test('B2-W5 turn: the team override wins over the app config, failover attempts included', async () => {
  const override = await createTeam('team-b2ro', 'readonly');
  assertTeamModeStored(override.teamId, 'readonly');
  saveAppConfig({ security: { permission_mode: 'workspace' } });
  try {
    assert.equal((await captureTurn(override.seatId))[0].permissionMode, 'readonly');
    for (const c of await failoverTurn(override.seatId)) assert.equal(c.permissionMode, 'readonly');
  } finally {
    saveAppConfig({ security: { permission_mode: 'bypass' } });
  }
});

test('B2-W5 workspace prep writes mcp.json without a token, even when one is passed', async () => {
  const projDir = path.join(tempDir, 'prep-no-token');
  const team = { id: 'team-prep', name: 'Prep', project_path: projDir, use_worktrees: false };
  const seats = [{ id: 'seat-prep-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true }];
  const [result] = await prepareTeamWorkspacesAsync(team, seats, { token: UI_TOKEN });
  const mcp = JSON.parse(fs.readFileSync(result.mcp_config_path, 'utf8'));
  assert.equal(mcp.mcpServers['team-bus'].env.RIG_BUS_TOKEN, '');
  assert.ok(!fs.readFileSync(result.mcp_config_path, 'utf8').includes(UI_TOKEN));
});

test('B2-W5 UNC paths are rejected with a 400 error', async () => {
  for (const p of ['\\\\server\\share', '\\\\server\\share\\dir', '//server/share']) {
    await assert.rejects(browseDirectoryAsync(p), (err) => err.statusCode === 400, `browse ${p}`);
    assert.throws(() => createNewFolder(p, 'x'), (err) => err.statusCode === 400, `mkdir ${p}`);
  }
  const res = await fetch(`${baseUrl}/api/fs/browse?path=${encodeURIComponent('\\\\server\\share')}`, {
    headers,
  });
  assert.equal(res.status, 400);
  const mk = await fetch(`${baseUrl}/api/fs/mkdir`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ parent_path: '\\\\server\\share', name: 'x' }),
  });
  assert.equal(mk.status, 400);
  // A normal local path still works.
  const ok = await browseDirectoryAsync(tempDir);
  assert.equal(path.resolve(ok.current_path), path.resolve(tempDir));
});

test('B2-W5 cleanupSeatWorktree: force:false keeps a dirty worktree, removes a clean one; default still forces', async () => {
  const repo = makeRepo('cleanup-repo');
  const team = { id: 'team-clean', name: 'Clean', project_path: repo, use_worktrees: true };
  const seats = [
    { id: 'seat-c-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
    { id: 'seat-c-dirty', name: 'Dirty', role: 'Dev', cli: 'claude', is_lead: false },
    { id: 'seat-c-clean', name: 'Clean', role: 'Dev', cli: 'claude', is_lead: false },
  ];
  const results = await prepareTeamWorkspacesAsync(team, seats);
  const dirtyWt = results.find((r) => r.seat_id === 'seat-c-dirty').worktree_path;
  const cleanWt = results.find((r) => r.seat_id === 'seat-c-clean').worktree_path;
  assert.ok(dirtyWt && fs.existsSync(dirtyWt), JSON.stringify(results));
  assert.ok(cleanWt && fs.existsSync(cleanWt), JSON.stringify(results));

  fs.writeFileSync(path.join(dirtyWt, 'unsaved.txt'), 'uncommitted work\n', 'utf8');
  assert.deepEqual(cleanupSeatWorktree(repo, dirtyWt, { force: false }), { removed: false, reason: 'dirty' });
  assert.ok(fs.existsSync(path.join(dirtyWt, 'unsaved.txt')), 'dirty worktree kept');

  // A modified tracked file is dirty as well.
  fs.unlinkSync(path.join(dirtyWt, 'unsaved.txt'));
  fs.appendFileSync(path.join(dirtyWt, 'README.md'), 'edit\n', 'utf8');
  assert.deepEqual(cleanupSeatWorktree(repo, dirtyWt, { force: false }), { removed: false, reason: 'dirty' });
  assert.ok(fs.existsSync(dirtyWt));

  // Seat files under .rig-seats do not make a worktree dirty.
  assert.ok(fs.existsSync(path.join(cleanWt, '.rig-seats')));
  assert.deepEqual(cleanupSeatWorktree(repo, cleanWt, { force: false }), { removed: true });
  assert.equal(fs.existsSync(cleanWt), false);

  // Default (force) keeps its old behaviour and return value.
  assert.equal(cleanupSeatWorktree(repo, dirtyWt), true);
  assert.equal(fs.existsSync(dirtyWt), false);
});

test('B2-W5 constitution: workspace/readonly say <rig-action> is the guaranteed bus path; bypass unchanged', () => {
  const team = { id: 'team-const', name: 'Const', project_path: tempDir, use_worktrees: false };
  const lead = { id: 'seat-k-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true };
  const worker = { id: 'seat-k-dev', name: 'Dev', role: 'Dev', cli: 'codex', is_lead: false };
  const sub = { id: 'seat-k-sub', name: 'Sub', role: 'Helper', cli: 'claude', is_ephemeral: true, depth: 2, parent_seat_id: 'seat-k-lead' };
  const seats = [lead, worker, sub];
  for (const seat of seats) {
    const plain = buildSeatConstitution(team, seat, seats);
    assert.equal(buildSeatConstitution(team, seat, seats, { permissionMode: 'bypass' }), plain);
    assert.doesNotMatch(plain, GUARANTEED_RE);
    for (const mode of ['workspace', 'readonly']) {
      const text = buildSeatConstitution(team, seat, seats, { permissionMode: mode });
      assert.match(text, GUARANTEED_RE, `${seat.id} ${mode}`);
      assert.ok(text.includes(`\`${mode}\``), `${seat.id} names the ${mode} mode`);
    }
    // The team's computed mode is used when no explicit mode is passed.
    assert.match(
      buildSeatConstitution({ ...team, effective_permission_mode: 'readonly' }, seat, seats),
      GUARANTEED_RE
    );
  }
});
