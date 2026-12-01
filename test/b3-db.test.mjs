// B3-W6: migration v5 (timeline fields), task/seat time stamps, failover/limits config keys, the
// persisted pause flag, team-delete activity-log cleanup and constant-query getTeams/getProjects.
// Every database here lives under os.tmpdir(); RIG_DB_PATH is set before any server module loads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-db-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'b3.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-db-token-0123456789';
delete process.env.NVIDIA_API_KEY;

const dbm = await import('../src/server/db.mjs');
const { db } = dbm;
const { runMigrations, getSchemaVersion, hasColumn, LATEST_SCHEMA_VERSION } = await import(
  '../src/server/migrations.mjs'
);
const { saveTeam, addSeat, setTeamPrepScheduler } = await import('../src/server/team-store.mjs');
setTeamPrepScheduler(null);

test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const iso = (n) => `2026-11-30T10:00:0${n}.000Z`;

function insertTeam(id, createdAt = new Date().toISOString()) {
  db.prepare(
    `INSERT INTO teams (id, name, project_path, lead_seat_id, use_worktrees, created_at) VALUES (?, ?, '', ?, 0, ?)`
  ).run(id, `Team ${id}`, `${id}-lead`, createdAt);
  db.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, updated_at)
     VALUES (?, ?, 'Lead', 'Manager', 'claude', 'claude-opus-5-5', 1, '', ?)`
  ).run(`${id}-lead`, id, createdAt);
}

function insertTask(id, teamId, status, at, projectId = '') {
  db.prepare(
    `INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, title, description, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 't', 'd', ?, ?, ?)`
  ).run(id, teamId, projectId, `${teamId}-lead`, status, at, at);
}

function setTaskStatus(id, status, at) {
  db.prepare(`UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`).run(status, at, id);
}

function taskTimes(id) {
  return { ...db.prepare(`SELECT started_at, completed_at FROM tasks WHERE id = ?`).get(id) };
}

function insertQuestion(id, teamId, status, projectId = '') {
  db.prepare(
    `INSERT INTO questions (id, team_id, project_id, from_seat_id, to_seat_id, question_text, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'q?', ?, ?)`
  ).run(id, teamId, projectId, `${teamId}-lead`, `${teamId}-lead`, status, new Date().toISOString());
}

// Counts db.prepare calls made while `fn` runs (each SQL statement goes through db.prepare).
function countPrepares(fn) {
  let count = 0;
  const original = db.prepare;
  db.prepare = function countingPrepare(...args) {
    count += 1;
    return original.apply(db, args);
  };
  try {
    fn();
  } finally {
    delete db.prepare;
  }
  return count;
}

test('migration v5 on a wave-3 database adds the three timeline columns and bumps the version', () => {
  const file = path.join(tempDir, 'wave3.sqlite');
  const w3 = new DatabaseSync(file);
  try {
    w3.exec(`
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE seats (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT DEFAULT 'PENDING', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_version (version, applied_at) VALUES (4, '2026-11-01T00:00:00.000Z');
      INSERT INTO teams VALUES ('t1', 'T', '', '2026-11-01T00:00:00.000Z');
      INSERT INTO seats VALUES ('s1', 't1', 'S', '2026-11-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('k1', 't1', 'IN_PROGRESS', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    `);
    assert.equal(getSchemaVersion(w3), 4);
    // v6 (projects.allow_nested_repo), v7 (protocol text) and v8 (ask-user columns) and v9 (missions) and v10 (turn usage, mission limits) followed later.
    assert.equal(LATEST_SCHEMA_VERSION, 10);
    assert.equal(runMigrations(w3), 10);
    assert.equal(getSchemaVersion(w3), 10);
    assert.ok(hasColumn(w3, 'tasks', 'started_at'));
    assert.ok(hasColumn(w3, 'tasks', 'completed_at'));
    assert.ok(hasColumn(w3, 'seats', 'created_at'));
    // Existing rows stay NULL.
    assert.deepEqual({ ...w3.prepare(`SELECT started_at, completed_at FROM tasks WHERE id = 'k1'`).get() }, {
      started_at: null,
      completed_at: null,
    });
    assert.equal(w3.prepare(`SELECT created_at FROM seats WHERE id = 's1'`).get().created_at, null);
    // Run-once: a second run changes nothing.
    assert.equal(runMigrations(w3), 10);
  } finally {
    w3.close();
  }
});

test('the server database is at the latest schema (v10) and has the timeline columns', () => {
  assert.equal(getSchemaVersion(db), 10);
  for (const [t, c] of [
    ['tasks', 'started_at'],
    ['tasks', 'completed_at'],
    ['seats', 'created_at'],
  ]) {
    assert.ok(hasColumn(db, t, c), `${t}.${c}`);
  }
});

test('task status transitions stamp started_at and completed_at once', () => {
  insertTeam('team-ts');
  insertTask('task-a', 'team-ts', 'PENDING', iso(0));
  assert.deepEqual(taskTimes('task-a'), { started_at: null, completed_at: null });

  setTaskStatus('task-a', 'IN_PROGRESS', iso(1));
  assert.deepEqual(taskTimes('task-a'), { started_at: iso(1), completed_at: null });

  setTaskStatus('task-a', 'BLOCKED_MANAGER', iso(2));
  setTaskStatus('task-a', 'IN_PROGRESS', iso(3)); // a second IN_PROGRESS does not move started_at
  assert.deepEqual(taskTimes('task-a'), { started_at: iso(1), completed_at: null });

  setTaskStatus('task-a', 'COMPLETED', iso(4));
  assert.deepEqual(taskTimes('task-a'), { started_at: iso(1), completed_at: iso(4) });

  setTaskStatus('task-a', 'IN_PROGRESS', iso(5));
  setTaskStatus('task-a', 'COMPLETED', iso(6)); // stamped once
  assert.deepEqual(taskTimes('task-a'), { started_at: iso(1), completed_at: iso(4) });

  // A task inserted straight as IN_PROGRESS (bus-commands delegate / spawn) is stamped on insert.
  insertTask('task-b', 'team-ts', 'IN_PROGRESS', iso(7));
  assert.deepEqual(taskTimes('task-b'), { started_at: iso(7), completed_at: null });

  // CANCELLED also sets completed_at; a task never started keeps started_at NULL.
  insertTask('task-c', 'team-ts', 'PENDING', iso(0));
  setTaskStatus('task-c', 'CANCELLED', iso(8));
  assert.deepEqual(taskTimes('task-c'), { started_at: null, completed_at: iso(8) });

  // FAILED is not a completion.
  insertTask('task-d', 'team-ts', 'IN_PROGRESS', iso(0));
  setTaskStatus('task-d', 'FAILED', iso(9));
  assert.equal(taskTimes('task-d').completed_at, null);

  // An update that does not touch status leaves the stamps alone.
  db.prepare(`UPDATE tasks SET hop_count = 3, updated_at = ? WHERE id = 'task-a'`).run(iso(9));
  assert.deepEqual(taskTimes('task-a'), { started_at: iso(1), completed_at: iso(4) });
});

test('seats.created_at is set on insert (team-store, raw insert and ephemeral seats); ephemeral seats copy the parent can_spawn flag', () => {
  const team = saveTeam({
    id: 'team-seat-ts',
    name: 'Seat stamps',
    seats: [
      { id: 'seat-ts-lead', name: 'Lead', role: 'Manager', cli: 'claude', is_lead: true },
      { id: 'seat-ts-dev', name: 'Dev', role: 'Dev', cli: 'claude', can_spawn_subagents: false },
    ],
  });
  for (const s of team.seats) assert.match(String(s.created_at), /^\d{4}-\d\d-\d\dT/, s.id);

  const added = addSeat('team-seat-ts', { id: 'seat-ts-new', name: 'New', role: 'QA', cli: 'claude' });
  assert.match(String(added.seat.created_at), /^\d{4}-\d\d-\d\dT/);
  const before = added.seat.created_at;
  db.prepare(`UPDATE seats SET name = 'Renamed', updated_at = ? WHERE id = 'seat-ts-new'`).run(iso(9));
  assert.equal(dbm.getSeatById('seat-ts-new').created_at, before, 'an update does not move created_at');

  insertTeam('team-raw-seat', iso(3));
  assert.equal(dbm.getSeatById('team-raw-seat-lead').created_at, iso(3));

  const devSeat = dbm.getSeatById('seat-ts-dev');
  assert.equal(devSeat.can_spawn_subagents, false);
  const sub = dbm.createEphemeralSubagentSeat({
    teamId: 'team-seat-ts',
    parentSeat: devSeat,
    name: 'Sub',
    role: 'Sub',
    cli: 'claude',
    model: 'claude-opus-5-5',
  });
  assert.match(String(sub.created_at), /^\d{4}-\d\d-\d\dT/);
  assert.equal(sub.can_spawn_subagents, false, 'copied from a parent that cannot spawn');

  // A raw parent row (0/1, not boolean) works too, and a spawning parent passes true on.
  const rawParent = db.prepare(`SELECT * FROM seats WHERE id = 'seat-ts-lead'`).get();
  const sub2 = dbm.createEphemeralSubagentSeat({
    teamId: 'team-seat-ts',
    parentSeat: rawParent,
    name: 'Sub2',
    role: 'Sub',
    cli: 'claude',
    model: 'claude-opus-5-5',
  });
  assert.equal(sub2.can_spawn_subagents, true);
  const sub3 = dbm.createEphemeralSubagentSeat({
    teamId: 'team-seat-ts',
    parentSeat: { ...rawParent, can_spawn_subagents: 0 },
    name: 'Sub3',
    role: 'Sub',
    cli: 'claude',
    model: 'claude-opus-5-5',
  });
  assert.equal(sub3.can_spawn_subagents, false);
});

test('failover.idle_timeout_ms and limits.max_concurrent_processes are defaulted and clamped', () => {
  db.prepare(`DELETE FROM app_config`).run();
  let cfg = dbm.getAppConfig();
  assert.equal(cfg.failover.idle_timeout_ms, 0);
  assert.deepEqual(cfg.limits, {
    max_concurrent_processes: 16,
    max_turns_per_mission: 80,
    max_mission_minutes: 180,
    max_mission_cost_usd: 0,
  });

  const cases = [
    [0, 0],
    [-5, 0],
    ['abc', 0],
    [null, 0],
    [1, 30000],
    [29999, 30000],
    [30000, 30000],
    [120000, 120000],
    [3600000, 3600000],
    [9999999, 3600000],
  ];
  for (const [input, expected] of cases) {
    cfg = dbm.saveAppConfig({ failover: { idle_timeout_ms: input } });
    assert.equal(cfg.failover.idle_timeout_ms, expected, `idle_timeout_ms ${input}`);
  }

  for (const [input, expected] of [
    [0, 1],
    [1, 1],
    [8, 8],
    [64, 64],
    [65, 64],
    ['x', 16],
  ]) {
    cfg = dbm.saveAppConfig({ limits: { max_concurrent_processes: input } });
    assert.equal(cfg.limits.max_concurrent_processes, expected, `max_concurrent_processes ${input}`);
  }

  // Saving an unrelated block keeps the stored values (no reset to the defaults).
  dbm.saveAppConfig({ failover: { idle_timeout_ms: 60000 }, limits: { max_concurrent_processes: 4 } });
  cfg = dbm.saveAppConfig({ ui: { locale: 'tr' } });
  assert.equal(cfg.failover.idle_timeout_ms, 60000);
  assert.equal(cfg.limits.max_concurrent_processes, 4);
  assert.equal(dbm.getAppConfig().limits.max_concurrent_processes, 4);
  db.prepare(`DELETE FROM app_config`).run();
});

test('setTeamPaused round-trips through loadPausedTeamIds and the team row', () => {
  insertTeam('team-p1', iso(1));
  insertTeam('team-p2', iso(2));
  assert.deepEqual(dbm.loadPausedTeamIds().filter((id) => id.startsWith('team-p')), []);

  assert.equal(dbm.setTeamPaused('team-p2', true), true);
  assert.equal(dbm.setTeamPaused('team-p1', true), true);
  assert.deepEqual(dbm.loadPausedTeamIds().filter((id) => id.startsWith('team-p')), ['team-p1', 'team-p2']);
  assert.equal(dbm.getTeamById('team-p1').paused, true);
  assert.equal(dbm.getTeams().find((t) => t.id === 'team-p1').paused, true);
  const versionBefore = dbm.getTeamById('team-p1').version;

  assert.equal(dbm.setTeamPaused('team-p1', false), true);
  assert.deepEqual(dbm.loadPausedTeamIds().filter((id) => id.startsWith('team-p')), ['team-p2']);
  assert.equal(dbm.getTeamById('team-p1').paused, false);
  assert.equal(dbm.getTeamById('team-p1').version, versionBefore, 'pausing does not bump the version');

  assert.equal(dbm.setTeamPaused('team-missing', true), false);
  dbm.setTeamPaused('team-p2', false);
});

test('deleting a team removes its activity logs; the (team_id, project_id, created_at) index exists', () => {
  insertTeam('team-del');
  insertTeam('team-keep');
  for (const teamId of ['team-del', 'team-keep']) {
    dbm.insertActivityLog({ team_id: teamId, project_id: 'proj-x', seat_id: `${teamId}-lead`, event_type: 'INFO', summary: 's' });
  }
  const countLogs = (teamId) =>
    db.prepare(`SELECT COUNT(*) AS n FROM activity_logs WHERE team_id = ?`).get(teamId).n;
  assert.equal(countLogs('team-del'), 1);

  db.prepare(`DELETE FROM teams WHERE id = ?`).run('team-del'); // what DELETE /api/teams/:id runs
  assert.equal(countLogs('team-del'), 0);
  assert.equal(countLogs('team-keep'), 1);

  const idx = db.prepare(`PRAGMA index_list(activity_logs)`).all().map((r) => r.name);
  assert.ok(idx.includes('idx_activity_logs_team_project_created'), idx.join(','));
  const cols = db
    .prepare(`PRAGMA index_info(idx_activity_logs_team_project_created)`)
    .all()
    .map((r) => r.name);
  assert.deepEqual(cols, ['team_id', 'project_id', 'created_at']);
});

test('getTeams and getProjects issue a constant number of SQL statements and list only open tasks and questions', () => {
  // Isolated data set: wipe what the earlier tests created.
  db.exec(`DELETE FROM teams; DELETE FROM projects; DELETE FROM project_seat_states; DELETE FROM seats;`);
  const now = Date.now();
  const addTeamWithWork = (i) => {
    const id = `team-n${String(i).padStart(2, '0')}`;
    insertTeam(id, new Date(now + i * 1000).toISOString());
    const projId = `proj-n${String(i).padStart(2, '0')}`;
    db.prepare(
      `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`
    ).run(projId, `P${i}`, `C:\\p${i}`, id, iso(0), new Date(now + i * 1000).toISOString());
    dbm.ensureProjectSeatStates(projId, id, '');
    insertTask(`${id}-open`, id, 'IN_PROGRESS', iso(1), projId);
    insertTask(`${id}-pending`, id, 'PENDING', iso(2), projId);
    insertTask(`${id}-done`, id, 'COMPLETED', iso(3), projId);
    insertTask(`${id}-cancel`, id, 'CANCELLED', iso(4), projId);
    insertQuestion(`${id}-q-open`, id, 'ESCALATED_TO_USER', projId);
    insertQuestion(`${id}-q-done`, id, 'ANSWERED', projId);
    return { id, projId };
  };

  const first = addTeamWithWork(0);
  const teamsFor1 = countPrepares(() => dbm.getTeams());
  const projectsFor1 = countPrepares(() => dbm.getProjects());
  for (let i = 1; i < 20; i += 1) addTeamWithWork(i);
  let teams;
  let projects;
  const teamsFor20 = countPrepares(() => {
    teams = dbm.getTeams();
  });
  const projectsFor20 = countPrepares(() => {
    projects = dbm.getProjects();
  });
  console.log(
    `[b3-db] getTeams statements: 1 team=${teamsFor1}, 20 teams=${teamsFor20}; getProjects: 1=${projectsFor1}, 20=${projectsFor20}`
  );
  assert.equal(teams.length, 20);
  assert.equal(projects.length, 20);
  assert.equal(teamsFor20, teamsFor1, 'getTeams statement count is constant');
  assert.equal(projectsFor20, projectsFor1, 'getProjects statement count is constant');

  const t0 = teams.find((t) => t.id === first.id);
  assert.deepEqual(t0.tasks.map((tk) => tk.id).sort(), [`${first.id}-open`, `${first.id}-pending`]);
  assert.deepEqual(t0.questions.map((q) => q.id), [`${first.id}-q-open`]);
  assert.equal(t0.questions[0].escalated_to_user, false);
  assert.deepEqual(t0.questions[0].options, []);
  assert.deepEqual(t0.seats.map((s) => s.id), [`${first.id}-lead`]);
  assert.equal(t0.assigned_projects.length, 1);
  assert.deepEqual(t0.stats, { running_seats: 0, waiting_seats: 0, active_tasks: 1, escalated_questions: 1 });
  assert.ok('started_at' in t0.tasks[0] && 'completed_at' in t0.tasks[0]);
  assert.ok('created_at' in t0.seats[0]);

  const p0 = projects.find((p) => p.id === first.projId);
  assert.equal(p0.team.id, first.id);
  assert.equal(p0.team.seat_count, 1);
  assert.deepEqual(p0.tasks.map((tk) => tk.id).sort(), [`${first.id}-open`, `${first.id}-pending`]);
  assert.deepEqual(p0.questions.map((q) => q.id), [`${first.id}-q-open`]);
  assert.equal(p0.seats[0].current_action, 'Ready (Idle)', 'project seat state is merged');
  assert.deepEqual(p0.stats, { running_seats: 0, waiting_seats: 0, active_tasks: 1, escalated_questions: 1 });

  // The per-team history readers (state route) still return everything.
  assert.equal(dbm.getTeamTasks(first.id, first.projId).length, 4);
  assert.equal(dbm.getTeamQuestions(first.id, first.projId).length, 2);
});

test('getProjects keeps per-project ephemeral seats and project seat state', () => {
  const { id: teamId } = { id: 'team-n00' };
  const lead = dbm.getSeatById(`${teamId}-lead`);
  const sub = dbm.createEphemeralSubagentSeat({
    teamId,
    projectId: 'proj-n00',
    parentSeat: lead,
    name: 'Eph',
    role: 'Sub',
    cli: 'claude',
    model: 'claude-opus-5-5',
  });
  dbm.updateSeatState(`${teamId}-lead`, { status: 'RUNNING', project_id: 'proj-n00' });
  const p0 = dbm.getProjects().find((p) => p.id === 'proj-n00');
  const p1 = dbm.getProjects().find((p) => p.id === 'proj-n01');
  assert.deepEqual(p0.seats.map((s) => s.id), [`${teamId}-lead`, sub.id]);
  assert.equal(p0.seats[0].status, 'RUNNING');
  assert.equal(p0.stats.running_seats, 1);
  assert.equal(p0.team.seat_count, 2);
  assert.ok(!p1.seats.some((s) => s.id === sub.id));
  // getTeams lists persistent seats only.
  const t0 = dbm.getTeams().find((t) => t.id === teamId);
  assert.deepEqual(t0.seats.map((s) => s.id), [`${teamId}-lead`]);
});
