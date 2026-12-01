import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b4-integration-'));
const UI_TOKEN = 'b4-integration-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;
process.env.RIG_SHUTDOWN_SECRET = 'b4-integration-shutdown-secret-0123456789';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const runtime = await import('../src/server/runtime.mjs');
const workspace = await import('../src/server/workspace.mjs');
const { createAppServer } = await import('../src/server/index.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
// Every CLI resolves to the fake for the whole file, so no real agent CLI can ever be spawned.
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

async function drainQueues() {
  for (let i = 0; i < 3; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
}

test.after(async () => {
  orch.setProcessExecutorForTest(async () => 'ok');
  await drainQueues();
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  await app.close();
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam({ workers = 1, cli = 'claude' } = {}) {
  seq += 1;
  const id = `b4t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const seats = [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli, model: '', is_lead: true }];
  for (let i = 1; i <= workers; i++) {
    seats.push({ id: `${id}-w${i}`, name: `Worker ${i}`, role: 'Dev', cli, model: '' });
  }
  const team = saveTeam({ id, name: `Team ${id}`, description: '', project_path: projDir, use_worktrees: false, seats });
  return { team, projDir };
}

function configure({ failover = false, extra = {}, providers = {} } = {}) {
  db.saveAppConfig({
    providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true }, ...providers },
    failover: { enabled: failover, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000, ...extra },
  });
}

function filesContaining(dir, needle) {
  const hits = [];
  const walk = (d) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        try {
          if (fs.readFileSync(p, 'utf8').includes(needle)) hits.push(p);
        } catch {}
      }
    }
  };
  walk(dir);
  return hits;
}

// ---- H1 + M1: the per-turn MCP config lives outside the project ----------------------------------

test('H1: the turn MCP config with the seat token is outside the project and removed after the turn', async () => {
  configure();
  const { team, projDir } = makeTeam({ workers: 0 });
  const seen = [];
  orch.setProcessExecutorForTest(async (opts) => {
    const token = opts.env.RIG_BUS_TOKEN;
    assert.match(token, /^rst_/);
    const cfg = JSON.parse(fs.readFileSync(opts.mcpConfigPath, 'utf8'));
    seen.push({
      path: opts.mcpConfigPath,
      cfgToken: cfg.mcpServers['team-bus'].env.RIG_BUS_TOKEN,
      token,
      projectHits: filesContaining(projDir, token),
    });
    return 'done';
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
  assert.equal(seen.length, 1);
  const [s] = seen;
  assert.equal(s.cfgToken, s.token, 'the turn config carries the seat token');
  assert.deepEqual(s.projectHits, [], 'no file under the project holds the seat token');
  const turnsRoot = path.join(os.tmpdir(), 'win-agent-rig', 'turns');
  assert.equal(path.dirname(path.dirname(s.path)), turnsRoot, 'config lives in a private per-turn dir');
  assert.match(path.basename(path.dirname(s.path)), /^[0-9a-f]{32}$/);
  assert.equal(fs.existsSync(path.dirname(s.path)), false, 'per-turn dir removed after the turn');
});

test('H1: the per-turn dir is removed after a failed turn (failover exhausted)', async () => {
  configure({ failover: true });
  const { team } = makeTeam({ workers: 0 });
  const paths = [];
  orch.setProcessExecutorForTest(async (opts) => {
    paths.push(opts.mcpConfigPath);
    throw new Error(`${opts.cliToRun} broke`);
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
  assert.ok(paths.length >= 2, 'primary and failover attempts ran');
  assert.equal(new Set(paths).size, 1, 'every attempt gets the same per-turn config');
  assert.equal(fs.existsSync(path.dirname(paths[0])), false);
});

test('H1: the per-turn dir is removed after stopSeatProcess', async () => {
  configure();
  const { team } = makeTeam({ workers: 0 });
  const seatId = `${team.id}-lead`;
  let cfgPath = '';
  let started;
  const startedP = new Promise((r) => (started = r));
  orch.setProcessExecutorForTest(
    (opts) =>
      new Promise((resolve, reject) => {
        cfgPath = opts.mcpConfigPath;
        started();
        opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
  );
  const turn = orch.enqueueSeatTurn(seatId, 'hello', { projectId: '' });
  await startedP;
  assert.equal(fs.existsSync(cfgPath), true, 'config exists while the turn runs');
  orch.stopSeatProcess(seatId, '');
  await turn;
  await drainQueues();
  assert.equal(fs.existsSync(path.dirname(cfgPath)), false);
});

test('H1: a workspace prep during a turn does not change what the running or a failover attempt receives', async () => {
  configure({ failover: true });
  const { team, projDir } = makeTeam({ workers: 0 });
  const seatId = `${team.id}-lead`;
  const received = [];
  orch.setProcessExecutorForTest(async (opts) => {
    // What workspace prep does: (re)write the project-side token-free mcp.json.
    workspace.writeSeatMcpConfig(path.join(projDir, '.rig-seats', team.id, seatId), {
      teamId: team.id,
      seatId,
      projectId: '',
    });
    const cfg = JSON.parse(fs.readFileSync(opts.mcpConfigPath, 'utf8'));
    received.push({ path: opts.mcpConfigPath, token: cfg.mcpServers['team-bus'].env.RIG_BUS_TOKEN, env: opts.env.RIG_BUS_TOKEN });
    if (received.length === 1) throw new Error('primary failed');
    return 'failover ok';
  });
  await orch.enqueueSeatTurn(seatId, 'hello', { projectId: '' });
  assert.equal(received.length, 2);
  for (const r of received) {
    assert.match(r.token, /^rst_/, 'config still holds the live token');
    assert.equal(r.token, r.env);
    assert.ok(!r.path.toLowerCase().startsWith(projDir.toLowerCase()), 'config is not the project-side file');
  }
});

// ---- M2: UNC paths are rejected on every project_path write --------------------------------------

async function api(method, url, body) {
  const res = await fetch(`${baseUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { status: res.status, body: json };
}

const UNC_PATHS = ['\\\\attacker\\share\\proj', '//attacker/share/proj'];

test('M2: saved-project create and update reject a UNC project_path', async () => {
  for (const p of UNC_PATHS) {
    const r = await api('POST', '/api/saved-projects', { name: 'x', project_path: p });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'unc_path_rejected');
  }
  const projDir = path.join(tempDir, 'm2-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const created = await api('POST', '/api/saved-projects', { id: 'm2proj', name: 'm2', project_path: projDir });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const upd = await api('POST', '/api/saved-projects', { id: 'm2proj', name: 'm2', project_path: UNC_PATHS[0] });
  assert.equal(upd.status, 400);
  assert.equal(upd.body.code, 'unc_path_rejected');
  assert.equal(db.getProjectById('m2proj').project_path, path.resolve(projDir), 'stored path unchanged');
});

test('M2: team project switch rejects a UNC project_path', async () => {
  const { team, projDir } = makeTeam({ workers: 0 });
  for (const p of UNC_PATHS) {
    const r = await api('POST', `/api/teams/${team.id}/project`, { project_path: p });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'unc_path_rejected');
  }
  assert.equal(db.getTeamById(team.id).project_path, path.resolve(projDir));
});

test('M2: saveTeam (POST /api/teams) rejects a UNC project_path', async () => {
  for (const p of UNC_PATHS) {
    const r = await api('POST', '/api/teams', {
      id: 'm2team',
      name: 'M2',
      project_path: p,
      seats: [{ id: 'm2team-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true }],
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'unc_path_rejected');
  }
  assert.equal(db.getTeamById('m2team'), null);
});

// ---- L1: a seat token never borrows another project's turn ---------------------------------------

test('L1: a seat principal with an empty project does not see or write tasks of another project', async () => {
  orch.setProcessExecutorForTest(async () => 'ok');
  configure();
  const { team } = makeTeam({ workers: 1 });
  const leadId = `${team.id}-lead`;
  const now = new Date().toISOString();
  db.db
    .prepare(
      `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, created_by_seat_id, title, description, status, created_at, updated_at)
       VALUES ('l1-task-b', ?, 'projB', ?, ?, 'secret B', 'b', 'PENDING', ?, ?)`
    )
    .run(team.id, `${team.id}-w1`, leadId, now, now);
  // The same seat has a concurrent turn in project B.
  const key = runtime.turnKey(leadId, 'projB');
  runtime.activeTurns.set(key, { seatId: leadId, projectId: 'projB', busActionsExecuted: 0 });
  try {
    const principal = { kind: 'seat', teamId: team.id, seatId: leadId, projectId: '' };
    const st = await orch.processBusCommand({ command: 'status', team_id: team.id }, { principal });
    assert.ok(!st.tasks.some((t) => t.id === 'l1-task-b'), 'project B task not visible');
    await orch.processBusCommand(
      { command: 'assign-task', to_seat_id: `${team.id}-w1`, title: 'L1 write', description: 'x' },
      { principal }
    );
    const written = db.db.prepare(`SELECT project_id FROM tasks WHERE title = 'L1 write'`).get();
    assert.equal(written.project_id || '', '', 'write lands in the principal project, not B');
    assert.equal(runtime.activeTurns.get(key).busActionsExecuted, 0, 'project B turn untouched');
  } finally {
    runtime.activeTurns.delete(key);
    await drainQueues();
  }
});

// ---- L2: deleting a seat stops its ephemeral sub-agents and revokes their tokens -----------------

function spawnChild(teamId, parentSeatId) {
  const parent = db.getSeatById(parentSeatId);
  const child = db.createEphemeralSubagentSeat({ teamId, parentSeat: parent, name: 'Sub', cli: 'claude', model: '' });
  return typeof child === 'string' ? child : child.id;
}

test('L2: seat delete (route) revokes and closes the ephemeral sub-agents of that seat', async () => {
  const { issueSeatToken, resolveSeatToken } = await import('../src/server/seat-tokens.mjs');
  const { team } = makeTeam({ workers: 1 });
  const childId = spawnChild(team.id, `${team.id}-w1`);
  const tok = issueSeatToken({ teamId: team.id, seatId: childId, projectId: '' });
  const version = db.getTeamById(team.id).version;
  const r = await api('DELETE', `/api/teams/${team.id}/seats/${team.id}-w1?expected_version=${version}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(resolveSeatToken(tok), null, 'sub-agent token revoked');
  const row = db.db.prepare(`SELECT status FROM seats WHERE id = ?`).get(childId);
  assert.ok(!row || row.status === 'CLOSED', 'sub-agent closed');
});

test('L2: saveTeam roster replacement revokes the ephemeral sub-agents of a removed seat', async () => {
  const { issueSeatToken, resolveSeatToken } = await import('../src/server/seat-tokens.mjs');
  const { team, projDir } = makeTeam({ workers: 1 });
  const childId = spawnChild(team.id, `${team.id}-w1`);
  const tok = issueSeatToken({ teamId: team.id, seatId: childId, projectId: '' });
  const r = await api('POST', '/api/teams', {
    id: team.id,
    name: team.name,
    project_path: projDir,
    use_worktrees: false,
    seats: [{ id: `${team.id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(resolveSeatToken(tok), null, 'sub-agent token revoked');
});

// ---- L3: an ephemeral seat id cannot be reused as a persistent seat ------------------------------

test('L3: POST /api/teams with an ephemeral seat id answers 400 seat_id_taken', async () => {
  const { team, projDir } = makeTeam({ workers: 1 });
  const childId = spawnChild(team.id, `${team.id}-w1`);
  const r = await api('POST', '/api/teams', {
    id: team.id,
    name: team.name,
    project_path: projDir,
    use_worktrees: false,
    seats: [
      { id: `${team.id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
      { id: `${team.id}-w1`, name: 'Worker 1', role: 'Dev', cli: 'claude' },
      { id: childId, name: 'Clash', role: 'Dev', cli: 'claude' },
    ],
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'seat_id_taken');
});

// ---- L4: single-purpose team / seat routes require expected_version ------------------------------

test('L4: PATCH team and POST / PATCH / DELETE seat require expected_version', async () => {
  const { team } = makeTeam({ workers: 1 });
  const cases = [
    ['PATCH', `/api/teams/${team.id}`, { name: 'renamed' }],
    ['POST', `/api/teams/${team.id}/seats`, { seat: { name: 'New', role: 'Dev', cli: 'claude' } }],
    ['PATCH', `/api/teams/${team.id}/seats/${team.id}-w1`, { name: 'W' }],
    ['DELETE', `/api/teams/${team.id}/seats/${team.id}-w1`, undefined],
  ];
  for (const [method, url, body] of cases) {
    const r = await api(method, url, body);
    assert.equal(r.status, 400, `${method} ${url}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'expected_version_required', `${method} ${url}`);
  }
  const fresh = db.getTeamById(team.id);
  assert.equal(fresh.name, team.name);
  assert.equal(fresh.seats.length, 2);
  // POST /api/teams keeps it optional.
  const r = await api('POST', '/api/teams', {
    id: team.id,
    name: 'replaced',
    project_path: fresh.project_path,
    use_worktrees: false,
    seats: fresh.seats.map((s) => ({ id: s.id, name: s.name, role: s.role, cli: s.cli, is_lead: s.is_lead })),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

// ---- Part A: halt state on team delete ----------------------------------------------------------

test('A: deleting a paused team clears its halt state and held turns; a re-created team is not paused', async () => {
  orch.setProcessExecutorForTest(async () => 'ok');
  configure();
  const { team, projDir } = makeTeam({ workers: 0 });
  const p = await api('POST', `/api/teams/${team.id}/pause`, {});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  orch.enqueueSeatTurn(`${team.id}-lead`, 'held', { projectId: '' });
  assert.equal(runtime.heldTurnCount(team.id), 1);
  const d = await api('DELETE', `/api/teams/${team.id}`);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(runtime.getTeamHalt(team.id), null);
  assert.equal(runtime.heldTurnCount(team.id), 0);
  saveTeam({
    id: team.id,
    name: 'again',
    project_path: projDir,
    use_worktrees: false,
    seats: [{ id: `${team.id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true }],
  });
  assert.equal(runtime.getTeamHalt(team.id), null, 're-created team is not paused');
  await drainQueues();
});

// ---- Part A: chat while paused, escalation-answer branch ----------------------------------------

test('A: an escalation answer while paused answers 202 held, runs nothing, and resume releases it', async () => {
  configure();
  const { team } = makeTeam({ workers: 0 });
  const leadId = `${team.id}-lead`;
  const calls = [];
  orch.setProcessExecutorForTest(async (opts) => {
    calls.push(opts.seat.id);
    return 'done';
  });
  db.db
    .prepare(
      `INSERT INTO questions (id, team_id, project_id, from_seat_id, to_seat_id, escalated_to_user, question_text, status, created_at)
       VALUES (?, ?, '', ?, ?, 1, 'Which DB?', 'ESCALATED_TO_USER', ?)`
    )
    .run(`q-${team.id}`, team.id, leadId, leadId, new Date().toISOString());
  assert.equal((await api('POST', `/api/teams/${team.id}/pause`, {})).status, 200);
  const r = await api('POST', `/api/teams/${team.id}/chat`, { message: 'Use SQLite' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.held, true);
  assert.equal(r.body.routed_to_escalation, `q-${team.id}`);
  await drainQueues();
  assert.deepEqual(calls, [], 'no executor call while paused');
  assert.equal(runtime.getTeamHalt(team.id), 'paused', 'an answer does not clear paused');
  const resumed = await api('POST', `/api/teams/${team.id}/resume`, {});
  assert.equal(resumed.status, 200);
  await drainQueues();
  assert.deepEqual(calls, [leadId], 'resume released the held answer turn');
});

// ---- Part A: tests can never start a real agent CLI ---------------------------------------------

test('A: under node:test a turn without a CLI override fails with "real CLI spawn blocked in tests"', async () => {
  configure();
  const { team, projDir } = makeTeam({ workers: 0 });
  const { resolveCliForSpawn } = await import('../src/server/cli-process.mjs');
  setCliResolverForTest(null);
  orch.setProcessExecutorForTest(null);
  try {
    assert.throws(() => resolveCliForSpawn('claude'), /real CLI spawn blocked in tests/);
    await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
    const logs = db.db
      .prepare(`SELECT summary || ' ' || raw_text AS message FROM activity_logs WHERE team_id = ? AND event_type = 'STDERR'`)
      .all(team.id)
      .map((r) => r.message)
      .join('\n');
    assert.match(logs, /real CLI spawn blocked in tests/);
    assert.equal(fs.existsSync(path.join(projDir, 'fake-cli-calls.log')), false, 'nothing was spawned');
  } finally {
    setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
    await drainQueues();
  }
});

// ---- Part A: a failover attempt passes the provider's configured default model (S8b) -----------

test('A: the failover attempt argv carries providers[cli].default_model (fake CLI)', async () => {
  orch.setProcessExecutorForTest(null);
  db.saveAppConfig({
    providers: {
      agy: { enabled: false },
      codex: { enabled: true },
      claude: { enabled: true, default_model: 'fake-ok' },
    },
    failover: { enabled: true, auto_reroute: false, priority: ['codex', 'claude'], turn_timeout_ms: 30000 },
  });
  const { team, projDir } = makeTeam({ workers: 0, cli: 'codex' });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
  const calls = fs
    .readFileSync(path.join(projDir, 'fake-cli-calls.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.ok(calls.length >= 2, JSON.stringify(calls));
  const last = calls[calls.length - 1];
  assert.equal(last.model, 'fake-ok', `failover argv: ${JSON.stringify(last.argv)}`);
});

// ---- Part A: migrations v6 (allow_nested_repo) and v7 (old subagent protocol text) ---------------

test('A: migration v6 adds projects.allow_nested_repo; v7 rewrites only the old protocol sentences, idempotently', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { runMigrations, hasColumn } = await import('../src/server/migrations.mjs');
  const { SHARED_TEAM_PROTOCOL } = await import('../src/server/default-teams.mjs');
  const mem = new DatabaseSync(':memory:');
  try {
    const OLD = [
      'Subagents',
      '- Delegate only as your role prompt allows. Give each subagent a self-contained brief: goal, files, constraints, expected output.',
      '- Subagents do not spawn further agents and do not commit. You stay accountable: read and verify what they return before you use it.',
      '- At most three subagents at once; at most two that write files.',
    ].join('\n');
    mem.exec(`
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE seats (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, system_prompt TEXT DEFAULT '');
      CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT DEFAULT 'PENDING', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL);
      CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_version (version, applied_at) VALUES (5, '2026-11-01T00:00:00.000Z');
    `);
    mem.prepare(`INSERT INTO seats VALUES ('old', 't', 'S', 'x', ?)`).run(`Role text\n${OLD}\nmore`);
    mem.prepare(`INSERT INTO seats VALUES ('custom', 't', 'S', 'x', 'My own prompt about subagents.')`).run();
    assert.equal(runMigrations(mem), 10);
    assert.ok(hasColumn(mem, 'projects', 'allow_nested_repo'));
    const after = mem.prepare(`SELECT system_prompt FROM seats WHERE id = 'old'`).get().system_prompt;
    assert.ok(!after.includes('do not spawn further agents'), after);
    const currentBlock = SHARED_TEAM_PROTOCOL.slice(SHARED_TEAM_PROTOCOL.indexOf('Subagents\n'), SHARED_TEAM_PROTOCOL.indexOf('\nLanguage'));
    assert.ok(after.includes(currentBlock), `expected the current subagent block in:\n${after}`);
    assert.equal(mem.prepare(`SELECT system_prompt FROM seats WHERE id = 'custom'`).get().system_prompt, 'My own prompt about subagents.');
    // Re-running the v7 step changes nothing.
    const { MIGRATIONS } = await import('../src/server/migrations.mjs');
    MIGRATIONS.find((m) => m.v === 7).up(mem);
    assert.equal(mem.prepare(`SELECT system_prompt FROM seats WHERE id = 'old'`).get().system_prompt, after);
  } finally {
    mem.close();
  }
});

// ---- Part A: allow_nested_repo is stored and returned -------------------------------------------

test('A: a nested project saved with allow_nested_repo keeps the flag; without it the save is refused', async () => {
  const { execFileSync } = await import('node:child_process');
  const outer = path.join(tempDir, 'outer-repo');
  fs.mkdirSync(path.join(outer, 'inner'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: outer, windowsHide: true, stdio: 'ignore' });
  const inner = path.join(outer, 'inner');
  const refused = await api('POST', '/api/saved-projects', { id: 'nestA', name: 'n', project_path: inner });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'project_inside_other_repo');
  const ok = await api('POST', '/api/saved-projects', { id: 'nestA', name: 'n', project_path: inner, allow_nested_repo: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.project.allow_nested_repo, true);
  assert.equal(ok.body.project.branch, '', 'no git command reads the containing repository for the branch');
  const again = await api('POST', '/api/saved-projects', { id: 'nestA', name: 'renamed', project_path: inner });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.project.allow_nested_repo, true, 're-saving the same path keeps the flag');
  const list = await api('GET', '/api/saved-projects');
  assert.equal(list.body.projects.find((p) => p.id === 'nestA').allow_nested_repo, true);
  assert.equal(db.getProjectById('m2proj').allow_nested_repo, false);
});

// ---- Part A: halt state across a restart --------------------------------------------------------

test('A: a paused team comes back paused after a restart; paused then stopped does not', async () => {
  const pausedOnly = makeTeam({ workers: 0 }).team;
  const pausedThenStopped = makeTeam({ workers: 0 }).team;
  orch.pauseTeam(pausedOnly.id);
  orch.pauseTeam(pausedThenStopped.id);
  orch.stopTeamProcesses(pausedThenStopped.id);
  assert.equal(runtime.getTeamHalt(pausedThenStopped.id), 'stopped');
  // Simulated restart: the in-memory halt map is rebuilt from teams.paused.
  const saved = new Map(runtime.haltState);
  runtime.haltState.clear();
  try {
    runtime.loadHaltStateFromDb();
    assert.equal(runtime.getTeamHalt(pausedOnly.id), 'paused');
    assert.equal(runtime.getTeamHalt(pausedThenStopped.id), null);
  } finally {
    runtime.haltState.clear();
    for (const [k, v] of saved) runtime.haltState.set(k, v);
    orch.resumeTeam(pausedOnly.id);
    orch.resumeTeam(pausedThenStopped.id);
  }
});

// ---- Part A wiring: idle timeout reaches the executor; IDLE_TIMEOUT fails over -----------------

test('A: idleTimeoutMs comes from failover.idle_timeout_ms and an IDLE_TIMEOUT rejection fails over', async () => {
  configure({ failover: true, extra: { idle_timeout_ms: 45000 } });
  const { team } = makeTeam({ workers: 0 });
  const attempts = [];
  orch.setProcessExecutorForTest(async (opts) => {
    attempts.push({ cli: opts.cliToRun, idle: opts.idleTimeoutMs });
    if (attempts.length === 1) throw Object.assign(new Error('no output for 45000 ms'), { code: 'IDLE_TIMEOUT' });
    return 'answered by failover';
  });
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'hello', { projectId: '' });
  assert.deepEqual(attempts, [
    { cli: 'claude', idle: 45000 },
    { cli: 'codex', idle: 45000 },
  ]);
});

test('A: a worker of a confirmed nested project (allow_nested_repo) runs in the project folder; an unconfirmed one gets the nested error', async () => {
  const { execFileSync } = await import('node:child_process');
  const outer = path.join(tempDir, 'outer-repo-2');
  const inner = path.join(outer, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  const git = (args) => execFileSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', ...args], { cwd: outer, windowsHide: true, stdio: 'ignore' });
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(outer, 'a.txt'), 'a\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  configure();
  seq += 1;
  const id = `b4n${seq}`;
  saveTeam({
    id,
    name: id,
    project_path: inner,
    use_worktrees: true,
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
      { id: `${id}-w1`, name: 'W', role: 'Dev', cli: 'claude' },
    ],
  });
  const ran = [];
  orch.setProcessExecutorForTest(async (opts) => {
    ran.push(opts.workDir);
    return 'ok';
  });
  for (const [projId, allow] of [[`${id}-on`, true], [`${id}-off`, false]]) {
    db.db
      .prepare(
        `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, allow_nested_repo, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, 'x', 'x')`
      )
      .run(projId, projId, inner, id, allow ? 1 : 0);
    db.ensureProjectSeatStates(projId, id, inner);
  }
  await orch.enqueueSeatTurn(`${id}-w1`, 'work', { projectId: `${id}-on` });
  await drainQueues();
  assert.deepEqual(ran.map((p) => path.resolve(p).toLowerCase()), [path.resolve(inner).toLowerCase()]);
  await orch.enqueueSeatTurn(`${id}-w1`, 'work', { projectId: `${id}-off` });
  await drainQueues();
  assert.equal(ran.length, 1, 'the unconfirmed nested project does not run the worker');
  const off = db.getSeatById(`${id}-w1`, `${id}-off`);
  assert.match(off.current_action, /inside another repository/);
});

test('A: saved-project responses embed the team with its halted state', async () => {
  const { team, projDir } = makeTeam({ workers: 0 });
  orch.pauseTeam(team.id);
  try {
    const saved = await api('POST', '/api/saved-projects', { id: `${team.id}-p`, name: 'p', project_path: projDir, team_id: team.id });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.project.team.halted, 'paused');
    const list = await api('GET', '/api/saved-projects');
    assert.equal(list.body.projects.find((p) => p.id === `${team.id}-p`).team.halted, 'paused');
    const act = await api('POST', `/api/saved-projects/${team.id}-p/activate`, {});
    assert.equal(act.body.team.halted, 'paused');
    assert.equal(act.body.project.team.halted, 'paused');
  } finally {
    orch.resumeTeam(team.id);
    await drainQueues();
  }
});
