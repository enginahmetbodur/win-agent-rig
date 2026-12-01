import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b15-stream-storage-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b15-stream-token-0123456789abcdef';
delete process.env.RIG_SKIP_MIGRATION_BACKUP;

const { db } = await import('../src/server/db.mjs');
const { runSingleCliProcess, setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const { backupBeforeUpgrade } = await import('../src/server/db-backup.mjs');
const { migrateLegacyDbIfNeeded } = await import('../src/server/db-location.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };

const TEAM_ID = 'team-b15';
const projDir = path.join(tempDir, 'project');
fs.mkdirSync(projDir, { recursive: true });
db.prepare(`INSERT OR IGNORE INTO teams (id, name, project_path, created_at) VALUES (?, ?, ?, ?)`).run(
  TEAM_ID,
  'B15',
  projDir,
  new Date().toISOString()
);
const team = { id: TEAM_ID, name: 'B15', project_path: projDir };

test.before(() => setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget }));
test.after(() => {
  setCliResolverForTest(null);
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
// `model` goes through `--model/-m`; `scenario` through FAKE_CLI_SCENARIO (no model argument).
function run({ cli, model = '', scenario = '', permissionMode = 'bypass' }) {
  seq += 1;
  const seatId = `b15-seat-${seq}`;
  return runSingleCliProcess({
    team,
    seat: { id: seatId, cli, model, session_id: '', has_session: 0 },
    projectId: '',
    cliToRun: cli,
    useExistingSession: false,
    promptToSend: 'b15 prompt',
    workDir: projDir,
    seatMetaDir: path.join(projDir, '.rig-seats', TEAM_ID, seatId),
    mcpConfigPath: '',
    env: { ...process.env, ...(scenario ? { FAKE_CLI_SCENARIO: scenario } : {}) },
    taskId: '',
    permissionMode,
  });
}

test('B15 stream: a multi-byte character split across two chunks arrives intact', async () => {
  const reply = await run({ cli: 'codex', model: 'fake-codex-utf8-split' });
  assert.equal(reply.trim(), 'ğüşiöç 日本語 🙂');
  assert.ok(!reply.includes('�'), 'no replacement character');
});

test('B15 stream: a plain stdout permission denial after a JSON event is recognised (restricted mode) and stays out of the reply', async () => {
  const text = await run({ cli: 'agy', scenario: 'fake-plain-denial-after-json', permissionMode: 'workspace' });
  assert.match(text, /blocked by the permission mode/i);
  assert.ok(!/headless mode cannot prompt/i.test(text), 'the denial line is not the reply');
  // Bypass mode keeps failing the attempt (the denial is not a mode doing its job there).
  await assert.rejects(run({ cli: 'agy', scenario: 'fake-plain-denial-after-json', permissionMode: 'bypass' }), /headless mode|exited with code 1/);
});

test('B15 stream: a non-zero exit with only a plain stdout error reports that text', async () => {
  await assert.rejects(
    run({ cli: 'claude', scenario: 'fake-plain-fatal-after-json' }),
    /fatal: the workspace volume is unavailable/
  );
});

test('B15 codex: a message item with an array of text parts is flattened', async () => {
  const reply = await run({ cli: 'codex', model: 'fake-codex-array-message' });
  assert.equal(reply.trim(), 'part one, part two');
  assert.ok(!reply.includes('[object Object]'));
});

test('B15 backup: a database without a schema_version table but with tables is backed up as v0', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'bk-'));
  const dbPath = path.join(dir, 'orchestrator.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT); INSERT INTO teams VALUES ('t1', 'Alpha');`);
  const realLog = console.log;
  console.log = () => {};
  let backup;
  try {
    backup = backupBeforeUpgrade(legacy, dbPath);
  } finally {
    console.log = realLog;
  }
  assert.ok(backup && /-v0\.sqlite$/.test(backup), String(backup));
  const copy = new DatabaseSync(backup, { readOnly: true });
  assert.equal(copy.prepare(`SELECT name FROM teams`).get().name, 'Alpha');
  copy.close();
  assert.equal(legacy.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'schema_version'`).get(), undefined, 'read-only check');
  legacy.close();

  // No tables at all: nothing to protect.
  const emptyPath = path.join(fs.mkdtempSync(path.join(tempDir, 'bk-')), 'orchestrator.sqlite');
  const empty = new DatabaseSync(emptyPath);
  assert.equal(backupBeforeUpgrade(empty, emptyPath), null);
  empty.close();
});

test('B15 move: when the new database appears during the copy, the existing one is kept', () => {
  const root = fs.mkdtempSync(path.join(tempDir, 'mv-'));
  const legacyPath = path.join(root, 'legacy', 'orchestrator.sqlite');
  const newPath = path.join(root, 'new', 'orchestrator.sqlite');
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  const src = new DatabaseSync(legacyPath);
  src.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('legacy');`);
  src.close();

  const moved = migrateLegacyDbIfNeeded({
    newPath,
    legacyPath,
    log: () => {},
    beforePublish: () => {
      // The other process wins the race.
      const other = new DatabaseSync(newPath);
      other.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('other');`);
      other.close();
    },
  });
  assert.equal(moved, false);
  const kept = new DatabaseSync(newPath, { readOnly: true });
  assert.equal(kept.prepare(`SELECT v FROM t`).get().v, 'other', 'not overwritten');
  kept.close();
  assert.deepEqual(
    fs.readdirSync(path.dirname(newPath)).filter((n) => n.includes('.moving')),
    [],
    'the temp copy is removed'
  );
});
