// B13: the database lives in the user's local application data folder, with a one-time copy from
// the old place (<app root>/data). Every path here is under os.tmpdir(); the real database is never
// opened (db.mjs is only imported in a child process that is expected to refuse).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { resolveDbPath, migrateLegacyDbIfNeeded } from '../src/server/db-location.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b13-'));
process.on('exit', () => fs.rmSync(tempDir, { recursive: true, force: true }));

function makeLegacyDb(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'orchestrator.sqlite');
  const db = new DatabaseSync(p);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  db.exec('INSERT INTO schema_version (version) VALUES (7)');
  db.exec('CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT)');
  db.exec(`INSERT INTO teams (id, name) VALUES ('t1', 'Alpha'), ('t2', 'Beta')`);
  db.close();
  return p;
}

test('B13 resolveDbPath: RIG_DB_PATH wins', () => {
  const custom = path.join(tempDir, 'custom', 'x.sqlite');
  const p = resolveDbPath({
    env: { RIG_DB_PATH: custom, LOCALAPPDATA: 'C:\\ignored' },
    platform: 'win32',
    homedir: 'C:\\Users\\nobody',
    appRoot: 'C:\\app',
  });
  assert.equal(p, path.resolve(custom));
});

test('B13 resolveDbPath: Windows default is under LOCALAPPDATA\\Win-Agent-Rig\\data; falls back to the home folder without LOCALAPPDATA', () => {
  const withEnv = resolveDbPath({
    env: { LOCALAPPDATA: path.join(tempDir, 'Local') },
    platform: 'win32',
    homedir: path.join(tempDir, 'home'),
    appRoot: path.join(tempDir, 'app'),
  });
  assert.equal(withEnv, path.join(tempDir, 'Local', 'Win-Agent-Rig', 'data', 'orchestrator.sqlite'));

  const home = path.join(tempDir, 'home');
  const fallback = resolveDbPath({ env: {}, platform: 'win32', homedir: home, appRoot: path.join(tempDir, 'app') });
  assert.equal(fallback, path.join(home, 'AppData', 'Local', 'Win-Agent-Rig', 'data', 'orchestrator.sqlite'));
});

test('B13 resolveDbPath: other platforms use ~/.win-agent-rig/data', () => {
  const home = path.join(tempDir, 'home');
  for (const platform of ['linux', 'darwin']) {
    const p = resolveDbPath({ env: { LOCALAPPDATA: 'ignored' }, platform, homedir: home, appRoot: '/app' });
    assert.equal(p, path.join(home, '.win-agent-rig', 'data', 'orchestrator.sqlite'));
  }
});

test('B13 migrateLegacyDb: copies an existing legacy database (rows and schema version intact), leaves the legacy file, writes MOVED.txt', () => {
  const root = fs.mkdtempSync(path.join(tempDir, 'copy-'));
  const legacyPath = makeLegacyDb(path.join(root, 'app', 'data'));
  fs.writeFileSync(path.join(root, 'app', 'data', '.secret.key'), 'ab'.repeat(32));
  const newPath = path.join(root, 'local', 'data', 'orchestrator.sqlite');
  const before = fs.readFileSync(legacyPath);
  const lines = [];

  const moved = migrateLegacyDbIfNeeded({ newPath, legacyPath, log: (l) => lines.push(l) });

  assert.equal(moved, true);
  assert.deepEqual(lines, [`[WIN-AGENT-RIG] Database moved to ${newPath} (copied from ${legacyPath})`]);
  const db = new DatabaseSync(newPath, { readOnly: true });
  assert.equal(db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v, 7);
  assert.deepEqual(
    db.prepare('SELECT id, name FROM teams ORDER BY id').all().map((r) => ({ ...r })),
    [{ id: 't1', name: 'Alpha' }, { id: 't2', name: 'Beta' }]
  );
  db.close();
  assert.ok(fs.existsSync(legacyPath), 'legacy file is left in place');
  assert.ok(before.equals(fs.readFileSync(legacyPath)), 'legacy file is not modified');
  const note = fs.readFileSync(path.join(root, 'app', 'data', 'MOVED.txt'), 'utf8');
  assert.ok(note.includes(newPath), 'MOVED.txt names the new location');
  assert.match(note, /\d{4}-\d{2}-\d{2}T/, 'MOVED.txt carries the copy time');
  assert.equal(
    fs.readFileSync(path.join(root, 'local', 'data', '.secret.key'), 'utf8'),
    'ab'.repeat(32),
    'the encryption key travels with the database'
  );
  assert.deepEqual(fs.readdirSync(path.dirname(newPath)).sort(), ['.secret.key', 'orchestrator.sqlite']);
});

test('B13 migrateLegacyDb: does nothing when the new file exists or no legacy file exists', () => {
  const root = fs.mkdtempSync(path.join(tempDir, 'noop-'));
  const lines = [];
  const log = (l) => lines.push(l);

  // New file already exists: left untouched, no note.
  const legacyPath = makeLegacyDb(path.join(root, 'app', 'data'));
  const newPath = path.join(root, 'local', 'data', 'orchestrator.sqlite');
  fs.mkdirSync(path.dirname(newPath), { recursive: true });
  fs.writeFileSync(newPath, 'existing');
  assert.equal(migrateLegacyDbIfNeeded({ newPath, legacyPath, log }), false);
  assert.equal(fs.readFileSync(newPath, 'utf8'), 'existing');
  assert.ok(!fs.existsSync(path.join(root, 'app', 'data', 'MOVED.txt')));

  // No legacy file: nothing is created.
  const missingLegacy = path.join(root, 'nowhere', 'data', 'orchestrator.sqlite');
  const newPath2 = path.join(root, 'local2', 'data', 'orchestrator.sqlite');
  assert.equal(migrateLegacyDbIfNeeded({ newPath: newPath2, legacyPath: missingLegacy, log }), false);
  assert.ok(!fs.existsSync(newPath2));
  assert.deepEqual(lines, []);
});

test('B13 migrateLegacyDb: a failing copy throws and creates no new database', () => {
  const root = fs.mkdtempSync(path.join(tempDir, 'fail-'));
  const legacyDir = path.join(root, 'app', 'data');
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyPath = path.join(legacyDir, 'orchestrator.sqlite');
  fs.writeFileSync(legacyPath, 'this is not a sqlite database '.repeat(100));
  const newPath = path.join(root, 'local', 'data', 'orchestrator.sqlite');
  const lines = [];

  assert.throws(
    () => migrateLegacyDbIfNeeded({ newPath, legacyPath, log: (l) => lines.push(l) }),
    (err) => err.message.includes('Could not copy the existing database') && err.message.includes(legacyPath)
  );
  assert.ok(!fs.existsSync(newPath), 'no new database');
  assert.deepEqual(fs.readdirSync(path.dirname(newPath)), [], 'no partial file left');
  assert.ok(!fs.existsSync(path.join(legacyDir, 'MOVED.txt')));
  assert.deepEqual(lines, []);
});

test('B13 guard: importing db.mjs under node:test without RIG_DB_PATH throws', () => {
  const fake = fs.mkdtempSync(path.join(tempDir, 'guard-'));
  const env = { ...process.env, LOCALAPPDATA: path.join(fake, 'Local'), USERPROFILE: fake, HOME: fake, NODE_TEST_CONTEXT: 'child-v8' };
  delete env.RIG_DB_PATH;
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import('./src/server/db.mjs');`],
    { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 20000, windowsHide: true }
  );
  assert.notEqual(res.status, 0);
  assert.ok(
    res.stderr.includes('Tests must set RIG_DB_PATH to a temp file (refusing to open the real database).'),
    res.stderr
  );
  assert.deepEqual(fs.readdirSync(fake), [], 'the child created nothing under the fake data folders');
});
