// B1 / S5: run-once migrations. Every database here lives under os.tmpdir(); db.mjs is only ever
// imported in fresh child processes with RIG_DB_PATH pointing at the temp file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-migrations-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'parent-unused.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-migrations-token-0123456789';
const { runMigrations, getSchemaVersion, LATEST_SCHEMA_VERSION } = await import(
  '../src/server/migrations.mjs'
);
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

let dbCounter = 0;
function tempDbPath() {
  dbCounter += 1;
  return path.join(tempDir, `db-${dbCounter}.sqlite`);
}

// Imports db.mjs in a fresh process (so its import-time startup work runs), runs `body` with `db`
// in scope and returns the JSON the body prints via `out(...)`.
function openInChild(dbPath, body = '') {
  const code = `import { db } from './src/server/db.mjs';
const out = (v) => console.log('@@' + JSON.stringify(v));
${body}
db.close();`;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repoRoot,
    env: { ...process.env, RIG_DB_PATH: dbPath, RIG_BUS_TOKEN: 'b1-migrations-token-0123456789' },
    encoding: 'utf8',
  });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('@@'));
  return line ? JSON.parse(line.slice(2)) : undefined;
}

// A database as an older build left it: no schema_version table, no later columns.
function buildLegacyDb(dbPath, seed) {
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, lead_seat_id TEXT, use_worktrees INTEGER DEFAULT 1, created_at TEXT NOT NULL);
    CREATE TABLE seats (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
      cli TEXT NOT NULL CHECK (cli IN ('agy', 'claude', 'codex', 'ollama', 'nvidia')), model TEXT DEFAULT '', is_lead INTEGER DEFAULT 0,
      worktree_path TEXT NOT NULL, has_session INTEGER DEFAULT 0, status TEXT DEFAULT 'IDLE', phase TEXT DEFAULT 'IDLE',
      current_action TEXT DEFAULT 'Ready (Idle)', system_prompt TEXT DEFAULT '', updated_at TEXT NOT NULL, session_id TEXT DEFAULT '');
    CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, parent_task_id TEXT, assigned_seat_id TEXT NOT NULL, created_by_seat_id TEXT,
      title TEXT NOT NULL, description TEXT NOT NULL, acceptance_criteria TEXT DEFAULT '', status TEXT DEFAULT 'PENDING',
      report_summary TEXT DEFAULT '', changed_files TEXT DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, team_id TEXT DEFAULT '',
      use_worktrees INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  seed(legacy);
  legacy.close();
}

const T0 = '2026-01-01T00:00:00.000Z';

test('runMigrations on an empty database applies every migration and records the latest version', () => {
  const mem = new DatabaseSync(':memory:');
  mem.exec(`
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, description TEXT DEFAULT '');
    CREATE TABLE seats (id TEXT PRIMARY KEY, name TEXT, role TEXT, is_lead INTEGER DEFAULT 0, current_action TEXT DEFAULT '');
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, team_id TEXT DEFAULT '', created_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE questions (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE messages (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE activity_logs (id INTEGER PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
  `);
  assert.ok(LATEST_SCHEMA_VERSION >= 2);
  assert.equal(runMigrations(mem), LATEST_SCHEMA_VERSION);
  assert.equal(getSchemaVersion(mem), LATEST_SCHEMA_VERSION);
  assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM schema_version`).get().n, 1);
  // Second run is a no-op.
  assert.equal(runMigrations(mem), LATEST_SCHEMA_VERSION);
  assert.equal(mem.prepare(`SELECT COUNT(*) AS n FROM schema_version`).get().n, 1);
  mem.close();
});

test('a failing migration is rolled back and leaves the version unchanged', () => {
  const mem = new DatabaseSync(':memory:');
  mem.exec(`CREATE TABLE t (x INTEGER)`);
  const migrations = [
    { v: 1, up: (d) => d.exec(`INSERT INTO t (x) VALUES (1)`) },
    {
      v: 2,
      up: (d) => {
        d.exec(`INSERT INTO t (x) VALUES (2)`);
        throw new Error('boom');
      },
    },
  ];
  assert.throws(() => runMigrations(mem, migrations), /Migration v2 failed: boom/);
  assert.equal(getSchemaVersion(mem), 1);
  assert.deepEqual(
    mem.prepare(`SELECT x FROM t ORDER BY x`).all().map((r) => r.x),
    [1]
  );
  assert.equal(mem.isTransaction, false);
  mem.close();
});

test('seat named "Backend Lead" survives two opens', () => {
  const dbPath = tempDbPath();
  openInChild(
    dbPath,
    `db.prepare("INSERT INTO teams (id, name, project_path, created_at) VALUES ('team-x', 'X', '', '${T0}')").run();
     db.prepare("INSERT INTO seats (id, team_id, name, role, cli, worktree_path, updated_at) VALUES ('seat-be', 'team-x', 'Backend Lead', 'Backend', 'claude', '', '${T0}')").run();
     db.prepare("INSERT INTO seats (id, team_id, name, role, cli, worktree_path, updated_at) VALUES ('seat-fe', 'team-x', 'Frontend Dev', 'UI', 'claude', '', '${T0}')").run();
     db.prepare("INSERT INTO seats (id, team_id, name, role, cli, worktree_path, updated_at) VALUES ('seat-qa', 'team-x', 'QA Bot', 'Tests', 'claude', '', '${T0}')").run();`
  );
  for (let i = 0; i < 2; i++) {
    const names = openInChild(dbPath, `out(db.prepare("SELECT id, name, role FROM seats ORDER BY id").all());`);
    assert.deepEqual(names, [
      { id: 'seat-be', name: 'Backend Lead', role: 'Backend' },
      { id: 'seat-fe', name: 'Frontend Dev', role: 'UI' },
      { id: 'seat-qa', name: 'QA Bot', role: 'Tests' },
    ]);
  }
});

test('legacy DB with no schema_version: Turkish names translated once, version = latest', () => {
  const dbPath = tempDbPath();
  buildLegacyDb(dbPath, (d) => {
    d.exec(`INSERT INTO teams (id, name, project_path, lead_seat_id, created_at) VALUES ('team-core', 'Core Mühendislik Ekibi', '', 'seat-lead', '${T0}')`);
    d.exec(`INSERT INTO seats (id, team_id, name, role, cli, is_lead, worktree_path, current_action, updated_at)
            VALUES ('seat-lead', 'team-core', '👑 Takım Yöneticisi', 'Yönetici', 'claude', 1, '', 'Hazır (Idle)', '${T0}')`);
    d.exec(`INSERT INTO seats (id, team_id, name, role, cli, worktree_path, current_action, updated_at)
            VALUES ('seat-arch', 'team-core', 'Sistem Mimarı', 'Mimar', 'codex', '', 'Görevi tamamladı ve raporladı', '${T0}')`);
    d.exec(`INSERT INTO seats (id, team_id, name, role, cli, worktree_path, updated_at)
            VALUES ('seat-be', 'team-core', 'Backend Lead', 'Backend', 'claude', '', '${T0}')`);
    d.exec(`INSERT INTO projects (id, name, project_path, team_id, created_at, updated_at) VALUES ('proj-core', 'Demo Projesi', '', 'team-core', '${T0}', '${T0}')`);
  });

  const first = openInChild(
    dbPath,
    `out({
       version: db.prepare("SELECT version FROM schema_version").all(),
       team: db.prepare("SELECT name FROM teams WHERE id = 'team-core'").get().name,
       project: db.prepare("SELECT name FROM projects WHERE id = 'proj-core'").get().name,
       seats: db.prepare("SELECT id, name, current_action FROM seats ORDER BY id").all(),
     });`
  );
  assert.deepEqual(first.version, [{ version: LATEST_SCHEMA_VERSION }]);
  assert.equal(first.team, 'Core Engineering Squad (Default)');
  assert.equal(first.project, 'Demo Project');
  assert.deepEqual(first.seats, [
    { id: 'seat-arch', name: 'System Architect & Researcher', current_action: '✅ Task completed and reported' },
    { id: 'seat-be', name: 'Backend Lead', current_action: 'Ready (Idle)' },
    { id: 'seat-lead', name: 'Team Manager (Engineering Manager)', current_action: 'Ready (Idle)' },
  ]);

  // A user who later names a seat with a Turkish word keeps that name: v1 does not run again.
  openInChild(dbPath, `db.prepare("UPDATE seats SET name = 'Takım Yöneticisi Yardımcısı' WHERE id = 'seat-lead'").run();`);
  const second = openInChild(
    dbPath,
    `out({ version: db.prepare("SELECT version FROM schema_version").all(), name: db.prepare("SELECT name FROM seats WHERE id = 'seat-lead'").get().name });`
  );
  assert.deepEqual(second.version, [{ version: LATEST_SCHEMA_VERSION }]);
  assert.equal(second.name, 'Takım Yöneticisi Yardımcısı');
});

test('rows without a project created after the first open are not backfilled on the second open', () => {
  const dbPath = tempDbPath();
  buildLegacyDb(dbPath, (d) => {
    d.exec(`INSERT INTO teams (id, name, project_path, created_at) VALUES ('team-a', 'A', '', '${T0}')`);
    d.exec(`INSERT INTO projects (id, name, project_path, team_id, created_at, updated_at) VALUES ('proj-a1', 'A1', '', 'team-a', '${T0}', '${T0}')`);
    d.exec(`INSERT INTO projects (id, name, project_path, team_id, created_at, updated_at) VALUES ('proj-a2', 'A2', '', 'team-a', '2026-02-01T00:00:00.000Z', '${T0}')`);
    d.exec(`INSERT INTO tasks (id, team_id, assigned_seat_id, title, description, created_at, updated_at) VALUES ('task-old', 'team-a', 'seat-x', 'Old', 'd', '${T0}', '${T0}')`);
  });

  // First open: the legacy task is assigned to the team's first project.
  const first = openInChild(
    dbPath,
    `out(db.prepare("SELECT project_id FROM tasks WHERE id = 'task-old'").get().project_id);
     db.prepare("INSERT INTO tasks (id, team_id, project_id, assigned_seat_id, title, description, created_at, updated_at) VALUES ('task-new', 'team-a', '', 'seat-x', 'New', 'd', '${T0}', '${T0}')").run();`
  );
  assert.equal(first, 'proj-a1');

  const second = openInChild(
    dbPath,
    `out(db.prepare("SELECT id, project_id FROM tasks ORDER BY id").all());`
  );
  assert.deepEqual(second, [
    { id: 'task-new', project_id: '' },
    { id: 'task-old', project_id: 'proj-a1' },
  ]);
});
