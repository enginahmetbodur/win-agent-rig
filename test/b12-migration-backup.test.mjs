// B12: a backup copy is written before an existing database is upgraded. Every database lives
// under os.tmpdir(). The older database is built with the migration runner itself:
// runMigrations(db, MIGRATIONS.filter((m) => m.v <= OLD_VERSION)) on a minimal table set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b12-backup-'));
const { MIGRATIONS, runMigrations, getSchemaVersion, LATEST_SCHEMA_VERSION } = await import(
  '../src/server/migrations.mjs'
);
const { backupBeforeUpgrade, backupBeforeMigration } = await import('../src/server/db-backup.mjs');

const OLD_VERSION = 5;
const savedSkip = process.env.RIG_SKIP_MIGRATION_BACKUP;
delete process.env.RIG_SKIP_MIGRATION_BACKUP;
const realLog = console.log;

test.after(() => {
  if (savedSkip === undefined) delete process.env.RIG_SKIP_MIGRATION_BACKUP;
  else process.env.RIG_SKIP_MIGRATION_BACKUP = savedSkip;
  console.log = realLog;
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let counter = 0;
function newDir() {
  counter += 1;
  const dir = path.join(tempDir, `case-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function createTables(db) {
  db.exec(`
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, description TEXT DEFAULT '');
    CREATE TABLE seats (id TEXT PRIMARY KEY, name TEXT, role TEXT, is_lead INTEGER DEFAULT 0, current_action TEXT DEFAULT '');
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, team_id TEXT DEFAULT '', created_at TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE questions (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE messages (id TEXT PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
    CREATE TABLE activity_logs (id INTEGER PRIMARY KEY, team_id TEXT, project_id TEXT DEFAULT '');
  `);
}

/** Creates `<dir>/orchestrator.sqlite` at schema version OLD_VERSION with two team rows; returns the path. */
function buildOlderDb(dir) {
  const dbPath = path.join(dir, 'orchestrator.sqlite');
  const db = new DatabaseSync(dbPath);
  createTables(db);
  db.exec(`INSERT INTO teams (id, name) VALUES ('t1', 'Alpha'), ('t2', 'Beta')`);
  assert.equal(runMigrations(db, MIGRATIONS.filter((m) => m.v <= OLD_VERSION)), OLD_VERSION);
  db.close();
  return dbPath;
}

function quietly(fn) {
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  try {
    return { result: fn(), lines };
  } finally {
    console.log = realLog;
  }
}

const backupFiles = (dir) =>
  fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')).sort() : [];

test('B12 backup: an existing older database is copied to backups/ before it is upgraded, and the copy still has the old schema version and the old rows', () => {
  const dir = newDir();
  const dbPath = buildOlderDb(dir);
  const db = new DatabaseSync(dbPath);
  const now = new Date(Date.UTC(2026, 11, 1, 9, 8, 7));
  const { result: backupPath, lines } = quietly(() => backupBeforeUpgrade(db, dbPath, { now }));

  const expected = path.join(dir, 'backups', `orchestrator-20261201-090807-v${OLD_VERSION}.sqlite`);
  assert.equal(backupPath, expected);
  assert.ok(fs.existsSync(expected));
  assert.deepEqual(lines, [
    `[WIN-AGENT-RIG] Database backup before upgrade v${OLD_VERSION} -> v${LATEST_SCHEMA_VERSION}: ${expected}`,
  ]);

  // The live database is untouched by the backup; upgrade it afterwards.
  assert.equal(getSchemaVersion(db), OLD_VERSION);
  assert.equal(runMigrations(db), LATEST_SCHEMA_VERSION);
  db.close();

  const copy = new DatabaseSync(expected, { readOnly: true });
  assert.equal(copy.prepare(`SELECT MAX(version) AS v FROM schema_version`).get().v, OLD_VERSION);
  assert.deepEqual(
    copy.prepare(`SELECT id, name FROM teams ORDER BY id`).all().map((r) => ({ ...r })),
    [
      { id: 't1', name: 'Alpha' },
      { id: 't2', name: 'Beta' },
    ]
  );
  const hasMissions = copy.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'missions'`).get();
  assert.equal(hasMissions, undefined, 'the copy predates migration v9');
  copy.close();
});

test('B12 backup: a new database and an up-to-date database produce no backup', () => {
  // Brand-new file: no tables at all.
  const dirNew = newDir();
  const newPath = path.join(dirNew, 'orchestrator.sqlite');
  const fresh = new DatabaseSync(newPath);
  assert.equal(backupBeforeUpgrade(fresh, newPath), null);
  assert.equal(fresh.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'schema_version'`).get(), undefined,
    'the check must not create schema_version');
  fresh.close();
  assert.deepEqual(backupFiles(dirNew), []);

  // Tables but no schema_version, and an in-memory database.
  const dirLegacy = newDir();
  const legacyPath = path.join(dirLegacy, 'orchestrator.sqlite');
  const legacy = new DatabaseSync(legacyPath);
  createTables(legacy);
  assert.equal(backupBeforeUpgrade(legacy, legacyPath), null);
  legacy.close();
  const mem = new DatabaseSync(':memory:');
  createTables(mem);
  runMigrations(mem, MIGRATIONS.filter((m) => m.v <= OLD_VERSION));
  assert.equal(backupBeforeUpgrade(mem, ':memory:'), null);
  mem.close();
  assert.deepEqual(backupFiles(dirLegacy), []);

  // Already at the latest version.
  const dirCurrent = newDir();
  const curPath = path.join(dirCurrent, 'orchestrator.sqlite');
  const cur = new DatabaseSync(curPath);
  createTables(cur);
  assert.equal(runMigrations(cur), LATEST_SCHEMA_VERSION);
  assert.equal(backupBeforeUpgrade(cur, curPath), null);
  cur.close();
  assert.deepEqual(backupFiles(dirCurrent), []);
});

test('B12 backup: only the newest five backups of this database are kept; other files in the folder are untouched', () => {
  const dir = newDir();
  const dbPath = buildOlderDb(dir);
  const backups = path.join(dir, 'backups');
  fs.mkdirSync(backups);
  const others = [
    'notes.txt',
    'orchestrator-latest.sqlite',
    'orchestrator-20200101-000000-v1.sqlite.bak',
    'other-20200101-000000-v1.sqlite',
    'orchestrator-x-20200101-000000-v1.sqlite',
  ];
  for (const name of others) fs.writeFileSync(path.join(backups, name), 'keep me');
  // Seven earlier backups of this database (days 1..7).
  const mine = [];
  for (let d = 1; d <= 7; d += 1) {
    const name = `orchestrator-2026110${d}-120000-v3.sqlite`;
    fs.writeFileSync(path.join(backups, name), 'old backup');
    mine.push(name);
  }

  const db = new DatabaseSync(dbPath);
  const now = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));
  const { result: created } = quietly(() => backupBeforeUpgrade(db, dbPath, { now }));
  db.close();

  const newName = path.basename(created);
  const remaining = fs.readdirSync(backups).sort();
  const remainingMine = remaining.filter((n) => /^orchestrator-\d{8}-\d{6}-v\d+\.sqlite$/.test(n));
  assert.deepEqual(remainingMine, [...mine.slice(3), newName].sort(), 'newest five of this database remain');
  for (const name of others) assert.ok(remaining.includes(name), `${name} must not be deleted`);
});

test('B12 backup: a failing backup stops the upgrade and leaves the database at the old version', () => {
  const dir = newDir();
  const dbPath = buildOlderDb(dir);
  // A plain file where the backups folder must go: mkdir fails on every platform.
  fs.writeFileSync(path.join(dir, 'backups'), 'not a folder');

  const db = new DatabaseSync(dbPath);
  assert.throws(
    () => backupBeforeUpgrade(db, dbPath),
    (err) =>
      err.message.includes(path.join(dir, 'backups')) &&
      /v5 -> v\d+ failed/.test(err.message) &&
      /not upgraded/.test(err.message)
  );
  assert.equal(getSchemaVersion(db), OLD_VERSION);
  db.close();

  // Wiring: db.mjs (imported in a fresh process, as b1 does) must refuse to start.
  let failed = null;
  try {
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `await import('./src/server/db.mjs');`],
      {
        cwd: repoRoot,
        env: { ...process.env, RIG_DB_PATH: dbPath, RIG_BUS_TOKEN: 'b12-backup-token-0123456789' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  } catch (err) {
    failed = err;
  }
  assert.ok(failed, 'start-up must fail when the backup fails');
  assert.match(String(failed.stderr), /Database backup before upgrade/);
  const after = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(after.prepare(`SELECT MAX(version) AS v FROM schema_version`).get().v, OLD_VERSION);
  after.close();
});

test('B12 backup: RIG_SKIP_MIGRATION_BACKUP=1 upgrades without a backup', () => {
  const dir = newDir();
  const dbPath = buildOlderDb(dir);
  const db = new DatabaseSync(dbPath);
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  process.env.RIG_SKIP_MIGRATION_BACKUP = '1';
  try {
    assert.equal(backupBeforeUpgrade(db, dbPath), null);
  } finally {
    delete process.env.RIG_SKIP_MIGRATION_BACKUP;
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RIG_SKIP_MIGRATION_BACKUP=1/);
  assert.equal(runMigrations(db), LATEST_SCHEMA_VERSION);
  db.close();
  assert.deepEqual(backupFiles(dir), []);
  // backupBeforeMigration itself stays callable directly.
  assert.equal(typeof backupBeforeMigration, 'function');
});
