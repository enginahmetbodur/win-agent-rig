// B2 / E5-E6: team-store.mjs (versioned, transactional team and seat writes) and migrations v3/v4.
// Every database here lives under os.tmpdir(); RIG_DB_PATH is set before any server module loads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-team-store-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'store.sqlite');
process.env.RIG_BUS_TOKEN = 'b2-team-store-token-0123456789';

const { db, PROVIDER_MODEL_CATALOG, SUPPORTED_PROVIDERS, getTeamById, getTeams } = await import(
  '../src/server/db.mjs'
);
const store = await import('../src/server/team-store.mjs');
const { DEFAULT_TEAM_TEMPLATES } = await import('../src/server/default-teams.mjs');
const {
  saveTeam,
  patchTeamMeta,
  addSeat,
  patchSeat,
  deleteSeat,
  validateSeatModel,
  effectivePermissionMode,
  setTeamPrepScheduler,
} = store;

test.after(() => {
  setTeamPrepScheduler(null);
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

let teamCounter = 0;
function nextTeamId() {
  teamCounter += 1;
  return `team-b2-${teamCounter}`;
}

function basicPayload(id, overrides = {}) {
  return {
    id,
    name: `Team ${id}`,
    description: 'desc',
    project_path: '',
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true },
      { id: `${id}-w1`, name: 'Worker', role: 'Dev', cli: 'codex', model: 'gpt-6.2-sol' },
    ],
    ...overrides,
  };
}

function seatRows(teamId) {
  return db.prepare(`SELECT * FROM seats WHERE team_id = ? ORDER BY id`).all(teamId);
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected a throw');
}

// ---- reads -----------------------------------------------------------------------------------

test('saveTeam creates a team at version 1 with the new team and seat fields', () => {
  const id = nextTeamId();
  const team = saveTeam(basicPayload(id));
  assert.equal(team.id, id);
  assert.equal(team.version, 1);
  assert.equal(team.permission_mode, '');
  assert.equal(team.paused, false);
  assert.equal(team.effective_permission_mode, 'guarded');
  assert.equal(team.lead_seat_id, `${id}-lead`);
  assert.equal(team.seats.length, 2);
  for (const s of team.seats) assert.equal(s.can_spawn_subagents, true);

  const listed = getTeams().find((t) => t.id === id);
  assert.equal(listed.version, 1);
  assert.equal(listed.paused, false);
  assert.equal(listed.permission_mode, '');
  assert.equal(listed.seats[0].can_spawn_subagents, true);
});

test('saveTeam promotes the first seat when no lead is marked and does not mutate the payload', () => {
  const id = nextTeamId();
  const payload = basicPayload(id);
  payload.seats[0].is_lead = false;
  const team = saveTeam(payload);
  assert.equal(team.lead_seat_id, `${id}-lead`);
  assert.equal(payload.seats[0].is_lead, false);
});

// ---- validation ------------------------------------------------------------------------------

test('saveTeam rejects two leads with multiple_leads and writes nothing', () => {
  const id = nextTeamId();
  const payload = basicPayload(id);
  payload.seats[1].is_lead = true;
  const err = captureError(() => saveTeam(payload));
  assert.equal(err.code, 'multiple_leads');
  assert.equal(getTeamById(id), null);
  assert.equal(seatRows(id).length, 0);
});

test('saveTeam rejects a <synthetic> model with invalid_model', () => {
  const id = nextTeamId();
  const payload = basicPayload(id);
  payload.seats[1].model = '<synthetic>';
  const err = captureError(() => saveTeam(payload));
  assert.equal(err.code, 'invalid_model');
  assert.equal(getTeamById(id), null);
});

test('saveTeam rejects an unknown permission_mode and persists a valid one', () => {
  const id = nextTeamId();
  const bad = captureError(() => saveTeam(basicPayload(id, { permission_mode: 'root' })));
  assert.equal(bad.code, 'invalid_permission_mode');
  assert.equal(getTeamById(id), null);

  const team = saveTeam(basicPayload(id, { permission_mode: 'workspace' }));
  assert.equal(team.permission_mode, 'workspace');
  assert.equal(team.effective_permission_mode, 'workspace');
  // Omitting permission_mode on a later save keeps it.
  const again = saveTeam(basicPayload(id));
  assert.equal(again.permission_mode, 'workspace');
});

test('saveTeam requires a name and at least one seat', () => {
  assert.equal(captureError(() => saveTeam(basicPayload(nextTeamId(), { name: '  ' }))).code, 'team_name_required');
  assert.equal(captureError(() => saveTeam(basicPayload(nextTeamId(), { seats: [] }))).code, 'seats_required');
  assert.equal(captureError(() => saveTeam(basicPayload('bad id!'))).code, 'invalid_id');
});

test('validateSeatModel: agy needs the catalog or an alias, others need a safe real name', () => {
  assert.equal(validateSeatModel('agy', 'gemini-4-neon-high'), 'gemini-4-neon-high');
  assert.equal(validateSeatModel('agy', 'claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(validateSeatModel('agy', 'gemini-4-argon'), 'gemini-4-argon');
  assert.equal(captureError(() => validateSeatModel('agy', 'gpt-6.2-sol')).code, 'invalid_model');
  assert.equal(captureError(() => validateSeatModel('claude', '<synthetic>')).code, 'invalid_model');
  assert.equal(captureError(() => validateSeatModel('codex', 'unknown')).code, 'invalid_model');
  assert.equal(captureError(() => validateSeatModel('claude', 'bad model; rm')).code, 'invalid_model');
  assert.equal(captureError(() => validateSeatModel('claude', '')).code, 'invalid_model');
  assert.equal(validateSeatModel('ollama', 'llama3.1:8b'), 'llama3.1:8b');
  assert.equal(validateSeatModel('nvidia', 'meta/llama-3.1-70b-instruct'), 'meta/llama-3.1-70b-instruct');
});

test('an unchanged seat keeps a stored run-time model that save-time validation would reject', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  // updateSeatState can record a CLI-reported model such as this one.
  db.prepare(`UPDATE seats SET model = 'claude-opus-5-5[1m]' WHERE id = ?`).run(`${id}-lead`);
  const echoed = basicPayload(id, { name: 'Renamed only' });
  echoed.seats[0].model = 'claude-opus-5-5[1m]';
  const team = saveTeam(echoed, { expectedVersion: 1 });
  assert.equal(team.name, 'Renamed only');
  assert.equal(team.seats.find((s) => s.id === `${id}-lead`).model, 'claude-opus-5-5[1m]');
  // The same name on a different seat, or a cli change, is still validated.
  const other = basicPayload(id);
  other.seats[1].model = 'claude-opus-5-5[1m]';
  assert.equal(captureError(() => saveTeam(other, { expectedVersion: 2 })).code, 'invalid_model');
  const switched = basicPayload(id);
  switched.seats[0] = { ...switched.seats[0], cli: 'codex', model: 'claude-opus-5-5[1m]' };
  assert.equal(captureError(() => saveTeam(switched, { expectedVersion: 2 })).code, 'invalid_model');
});

test('every catalog model passes and every default team template saves', () => {
  for (const cli of SUPPORTED_PROVIDERS) {
    for (const model of PROVIDER_MODEL_CATALOG[cli]) {
      assert.equal(validateSeatModel(cli, model), model, `${cli}/${model}`);
    }
  }
  for (const tpl of DEFAULT_TEAM_TEMPLATES) {
    const team = saveTeam({ ...tpl, id: `${tpl.id}-b2copy`, project_path: '' });
    assert.equal(team.seats.length, tpl.seats.length);
  }
});

test('effectivePermissionMode: team mode, then app config, then bypass', () => {
  assert.equal(effectivePermissionMode({ permission_mode: 'readonly' }, { security: { permission_mode: 'workspace' } }), 'readonly');
  assert.equal(effectivePermissionMode({ permission_mode: '' }, { security: { permission_mode: 'workspace' } }), 'workspace');
  assert.equal(effectivePermissionMode({ permission_mode: '' }, {}), 'bypass');
  assert.equal(effectivePermissionMode(null, undefined), 'bypass');
  assert.equal(effectivePermissionMode({ permission_mode: 'bogus' }, { security: { permission_mode: 'bogus' } }), 'bypass');
});

// ---- optimistic concurrency and atomicity ---------------------------------------------------

test('saveTeam with a stale version throws version_conflict and writes nothing', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const v2 = saveTeam(basicPayload(id, { name: 'Renamed' }), { expectedVersion: 1 });
  assert.equal(v2.version, 2);
  const before = seatRows(id);

  const stale = basicPayload(id, { name: 'Stale write' });
  stale.seats = [stale.seats[0]];
  const err = captureError(() => saveTeam(stale, { expectedVersion: 1 }));
  assert.equal(err.code, 'version_conflict');
  assert.equal(err.current_version, 2);
  assert.equal(err.team.id, id);
  const after = getTeamById(id);
  assert.equal(after.name, 'Renamed');
  assert.equal(after.version, 2);
  assert.deepEqual(seatRows(id), before);

  // A numeric string (query-string DELETE) is compared as a number.
  assert.equal(saveTeam(basicPayload(id), { expectedVersion: '2' }).version, 3);
  assert.equal(captureError(() => saveTeam(basicPayload(id), { expectedVersion: 'abc' })).code, 'version_conflict');
});

test('an injected throw mid-save rolls back and leaves the old roster', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const before = seatRows(id);
  const teamBefore = db.prepare(`SELECT * FROM teams WHERE id = ?`).get(id);
  db.exec(`CREATE TEMP TRIGGER b2_boom BEFORE INSERT ON seats WHEN NEW.name = 'boom'
           BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
  try {
    const payload = basicPayload(id, { name: 'Half written' });
    // Keep the lead (renamed), drop the worker, add a seat whose insert fails.
    payload.seats = [{ ...payload.seats[0], name: 'Lead renamed' }, { name: 'boom', role: 'x', cli: 'claude', model: 'opus' }];
    const err = captureError(() => saveTeam(payload, { expectedVersion: 1 }));
    assert.match(err.message, /injected failure/);
  } finally {
    db.exec(`DROP TRIGGER IF EXISTS b2_boom`);
  }
  assert.deepEqual(db.prepare(`SELECT * FROM teams WHERE id = ?`).get(id), teamBefore);
  assert.deepEqual(seatRows(id), before);
  // The connection is usable again (no transaction left open).
  assert.equal(saveTeam(basicPayload(id), { expectedVersion: 1 }).version, 2);
});

test('side effects run only after COMMIT: prep runs on success, not on a failed save', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`
  ).run(`proj-${id}`, 'P', path.join(tempDir, 'proj'), id, now, now);
  const calls = [];
  setTeamPrepScheduler((teamId, project) => {
    // Called after COMMIT: the new version is already visible.
    calls.push({ teamId, projectId: project.id, version: getTeamById(teamId).version });
  });
  try {
    saveTeam(basicPayload(id, { name: 'With project' }), { expectedVersion: 1 });
    assert.deepEqual(calls, [{ teamId: id, projectId: `proj-${id}`, version: 2 }]);
    calls.length = 0;
    captureError(() => saveTeam(basicPayload(id), { expectedVersion: 1 }));
    assert.deepEqual(calls, []);
  } finally {
    setTeamPrepScheduler(null);
  }
  // project_seat_states rows exist for the project after the save.
  const pss = db.prepare(`SELECT seat_id FROM project_seat_states WHERE project_id = ? ORDER BY seat_id`).all(`proj-${id}`);
  assert.deepEqual(pss.map((r) => r.seat_id), [`${id}-lead`, `${id}-w1`]);
});

test('saveTeam removes seats left out of the payload, with their project states', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`
  ).run(`proj-${id}`, 'P', path.join(tempDir, 'proj-rm'), id, now, now);
  saveTeam(basicPayload(id), { expectedVersion: 1 });
  const payload = basicPayload(id);
  payload.seats = [payload.seats[0]];
  const team = saveTeam(payload, { expectedVersion: 2 });
  assert.equal(team.version, 3);
  assert.deepEqual(team.seats.map((s) => s.id), [`${id}-lead`]);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_seat_states WHERE seat_id = ?`).get(`${id}-w1`).n, 0);
});

// ---- PATCH team meta -----------------------------------------------------------------------

test('patchTeamMeta changes name only and does not touch seats', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const before = seatRows(id);
  const team = patchTeamMeta(id, { name: 'New name' }, { expectedVersion: 1 });
  assert.equal(team.name, 'New name');
  assert.equal(team.description, 'desc');
  assert.equal(team.version, 2);
  assert.deepEqual(seatRows(id), before);

  const t2 = patchTeamMeta(id, { description: 'd2', permission_mode: 'readonly' }, { expectedVersion: 2 });
  assert.equal(t2.name, 'New name');
  assert.equal(t2.permission_mode, 'readonly');
  assert.equal(t2.effective_permission_mode, 'readonly');

  assert.equal(captureError(() => patchTeamMeta(id, { name: 'x' }, { expectedVersion: 1 })).code, 'version_conflict');
  assert.equal(captureError(() => patchTeamMeta(id, { name: '' }, { expectedVersion: 3 })).code, 'team_name_required');
  assert.equal(captureError(() => patchTeamMeta(id, { permission_mode: 'x' }, { expectedVersion: 3 })).code, 'invalid_permission_mode');
  assert.equal(captureError(() => patchTeamMeta('team-missing', { name: 'x' }, {})).code, 'team_not_found');
  assert.equal(getTeamById(id).version, 3);
});

// ---- seat routes ---------------------------------------------------------------------------

test('addSeat adds a seat, bumps the version and demotes the old lead when is_lead is set', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  const { team, seat } = addSeat(
    id,
    { name: 'New lead', role: 'Boss', cli: 'agy', model: 'gemini-4-neon-high', is_lead: true, can_spawn_subagents: false },
    { expectedVersion: 1 }
  );
  assert.equal(team.version, 2);
  assert.equal(seat.is_lead, true);
  assert.equal(seat.can_spawn_subagents, false);
  assert.equal(team.lead_seat_id, seat.id);
  assert.equal(team.seats.filter((s) => s.is_lead).length, 1);

  const plain = addSeat(id, { name: 'Plain', role: 'Dev', cli: 'claude', model: '' }, { expectedVersion: 2 });
  assert.equal(plain.seat.model, 'claude-opus-5-5');
  assert.equal(plain.seat.is_lead, false);
  assert.equal(plain.seat.can_spawn_subagents, true);

  assert.equal(captureError(() => addSeat(id, { name: 'x', cli: 'claude', model: '<synthetic>' }, { expectedVersion: 3 })).code, 'invalid_model');
  assert.equal(captureError(() => addSeat(id, { name: 'x', cli: 'claude' }, { expectedVersion: 1 })).code, 'version_conflict');
  assert.equal(captureError(() => addSeat('team-missing', { name: 'x', cli: 'claude' }, {})).code, 'team_not_found');
  assert.equal(seatRows(id).length, 4);
});

test('patchSeat: lead rules, session reset on cli change, not found', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  db.prepare(`UPDATE seats SET has_session = 1, session_id = 'sess-1' WHERE id = ?`).run(`${id}-w1`);

  assert.equal(
    captureError(() => patchSeat(id, `${id}-lead`, { is_lead: false }, { expectedVersion: 1 })).code,
    'lead_required'
  );

  const renamed = patchSeat(id, `${id}-w1`, { name: 'Worker 2', can_spawn_subagents: false }, { expectedVersion: 1 });
  assert.equal(renamed.seat.name, 'Worker 2');
  assert.equal(renamed.seat.can_spawn_subagents, false);
  assert.equal(renamed.seat.has_session, true, 'a non-cli change keeps the session');
  assert.equal(renamed.team.version, 2);

  const switched = patchSeat(id, `${id}-w1`, { cli: 'claude' }, { expectedVersion: 2 });
  assert.equal(switched.seat.cli, 'claude');
  assert.equal(switched.seat.model, 'claude-opus-5-5');
  assert.equal(switched.seat.has_session, false);
  assert.equal(switched.seat.session_id, '');

  const promoted = patchSeat(id, `${id}-w1`, { is_lead: true }, { expectedVersion: 3 });
  assert.equal(promoted.team.lead_seat_id, `${id}-w1`);
  assert.equal(promoted.team.seats.filter((s) => s.is_lead).length, 1);

  assert.equal(captureError(() => patchSeat(id, `${id}-w1`, { model: 'unknown' }, { expectedVersion: 4 })).code, 'invalid_model');
  assert.equal(captureError(() => patchSeat(id, 'seat-missing', { name: 'x' }, { expectedVersion: 4 })).code, 'seat_not_found');
  assert.equal(captureError(() => patchSeat(id, `${id}-w1`, { name: 'x' }, { expectedVersion: 2 })).code, 'version_conflict');
  assert.equal(getTeamById(id).version, 4);
});

test('deleteSeat removes a worker, refuses the lead and checks the version', () => {
  const id = nextTeamId();
  saveTeam(basicPayload(id));
  assert.equal(captureError(() => deleteSeat(id, `${id}-lead`, { expectedVersion: 1 })).code, 'lead_required');
  assert.equal(captureError(() => deleteSeat(id, `${id}-w1`, { expectedVersion: 7 })).code, 'version_conflict');
  const team = deleteSeat(id, `${id}-w1`, { expectedVersion: '1' });
  assert.equal(team.version, 2);
  assert.deepEqual(team.seats.map((s) => s.id), [`${id}-lead`]);
  assert.equal(captureError(() => deleteSeat(id, `${id}-w1`, { expectedVersion: 2 })).code, 'seat_not_found');
});

// ---- migrations v3 / v4 ----------------------------------------------------------------------

test('migrations v3/v4 add the team and seat columns with defaults on a wave-2 database', () => {
  const dbPath = path.join(tempDir, 'wave2.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, lead_seat_id TEXT, use_worktrees INTEGER DEFAULT 1, created_at TEXT NOT NULL, description TEXT DEFAULT '');
    CREATE TABLE seats (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
      cli TEXT NOT NULL CHECK (cli IN ('agy', 'claude', 'codex', 'ollama', 'nvidia')), model TEXT DEFAULT '', is_lead INTEGER DEFAULT 0,
      worktree_path TEXT NOT NULL, has_session INTEGER DEFAULT 0, status TEXT DEFAULT 'IDLE', phase TEXT DEFAULT 'IDLE',
      current_action TEXT DEFAULT 'Ready (Idle)', system_prompt TEXT DEFAULT '', updated_at TEXT NOT NULL, session_id TEXT DEFAULT '');
    CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL);
    INSERT INTO schema_version VALUES (2, '2026-11-01T00:00:00.000Z');
    INSERT INTO teams (id, name, project_path, lead_seat_id, created_at) VALUES ('team-old', 'Old', '', 'seat-old', '2026-01-01');
    INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, updated_at)
      VALUES ('seat-old', 'team-old', 'Lead', 'Lead', 'claude', 'opus', 1, '', '2026-01-01');
  `);
  legacy.close();

  const code = `import { db, getTeamById } from './src/server/db.mjs';
const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
const team = getTeamById('team-old');
console.log('@@' + JSON.stringify({
  version: db.prepare('SELECT version FROM schema_version').all(),
  teamCols: cols('teams'), seatCols: cols('seats'),
  row: { version: team.version, permission_mode: team.permission_mode, paused: team.paused, can: team.seats[0].can_spawn_subagents },
}));
db.close();`;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repoRoot,
    env: { ...process.env, RIG_DB_PATH: dbPath },
    encoding: 'utf8',
  });
  const out = JSON.parse(stdout.split(/\r?\n/).find((l) => l.startsWith('@@')).slice(2));
  assert.equal(out.version.length, 1);
  assert.ok(out.version[0].version >= 4);
  for (const c of ['version', 'permission_mode', 'paused']) assert.ok(out.teamCols.includes(c), c);
  assert.ok(out.seatCols.includes('can_spawn_subagents'));
  assert.deepEqual(out.row, { version: 1, permission_mode: '', paused: false, can: true });
});
