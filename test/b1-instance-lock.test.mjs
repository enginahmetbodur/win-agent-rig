// B1 / S11: single-instance lock. Databases live under os.tmpdir(); db.mjs is only imported in
// fresh child processes with RIG_DB_PATH pointing at the temp file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-lock-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'parent-unused.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-lock-token-0123456789';
const { readLiveLock, acquireInstanceLock, lockPathFor } = await import(
  '../src/server/instance-lock.mjs'
);
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

let counter = 0;
function tempDbPath() {
  counter += 1;
  return path.join(tempDir, `db-${counter}.sqlite`);
}

function childEnv(dbPath) {
  return { ...process.env, RIG_DB_PATH: dbPath, RIG_BUS_TOKEN: 'b1-lock-token-0123456789' };
}

function runModule(dbPath, code) {
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: repoRoot,
    env: childEnv(dbPath),
    encoding: 'utf8',
  });
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('@@'));
  return line ? JSON.parse(line.slice(2)) : undefined;
}

// A pid that belonged to a process which has already exited.
function deadPid() {
  const r = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0);
  return pid;
}

function writeLock(dbPath, pid) {
  fs.writeFileSync(lockPathFor(dbPath), JSON.stringify({ pid, started_at: new Date().toISOString() }));
}

// Creates the schema through db.mjs (in a child), then marks a seat and its project state RUNNING.
function prepareRunningDb(dbPath) {
  runModule(dbPath, `import { db } from './src/server/db.mjs'; db.close();`);
  const d = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  d.prepare(`INSERT INTO teams (id, name, project_path, created_at) VALUES ('team-l', 'L', '', ?)`).run(now);
  d.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, worktree_path, status, current_action, updated_at)
     VALUES ('seat-l', 'team-l', 'Lead', 'Lead', 'claude', 'claude-opus-5-5', '', 'RUNNING', 'Working', ?)`
  ).run(now);
  d.prepare(
    `INSERT INTO projects (id, name, project_path, team_id, created_at, updated_at) VALUES ('proj-l', 'P', '', 'team-l', ?, ?)`
  ).run(now, now);
  d.prepare(
    `INSERT INTO project_seat_states (project_id, seat_id, status, current_action, updated_at) VALUES ('proj-l', 'seat-l', 'RUNNING', 'Working', ?)`
  ).run(now);
  d.close();
}

const PROBE = `import { db, dbOwnedByOtherInstance } from './src/server/db.mjs';
const seat = db.prepare("SELECT status, current_action FROM seats WHERE id = 'seat-l'").get();
const pss = db.prepare("SELECT status FROM project_seat_states WHERE project_id = 'proj-l' AND seat_id = 'seat-l'").get();
console.log('@@' + JSON.stringify({ owned: dbOwnedByOtherInstance, seat: { ...seat }, pss: pss.status }));
db.close();`;

test('a fresh-process import with a live lock pid keeps RUNNING rows', () => {
  const dbPath = tempDbPath();
  prepareRunningDb(dbPath);
  // This test process is alive and is not the child, so to the child it is "another instance".
  writeLock(dbPath, process.pid);
  const res = runModule(dbPath, PROBE);
  assert.deepEqual(res.owned, { pid: process.pid });
  assert.equal(res.seat.status, 'RUNNING');
  assert.equal(res.seat.current_action, 'Working');
  assert.equal(res.pss, 'RUNNING');
});

test('a fresh-process import with a stale lock pid resets RUNNING rows', () => {
  const dbPath = tempDbPath();
  prepareRunningDb(dbPath);
  writeLock(dbPath, deadPid());
  const res = runModule(dbPath, PROBE);
  assert.equal(res.owned, null);
  assert.equal(res.seat.status, 'IDLE');
  assert.equal(res.seat.current_action, 'Recovered after restart');
  assert.equal(res.pss, 'IDLE');
});

test('without a lock file db.mjs reports no other owner and runs crash recovery', () => {
  const dbPath = tempDbPath();
  prepareRunningDb(dbPath);
  const res = runModule(dbPath, PROBE);
  assert.equal(res.owned, null);
  assert.equal(res.seat.status, 'IDLE');
});

test('readLiveLock: missing, unreadable, stale and live lock files', () => {
  const dbPath = tempDbPath();
  assert.equal(readLiveLock(dbPath), null);
  fs.writeFileSync(lockPathFor(dbPath), 'not json');
  // A fresh unparsable lock is another process between create and write (M2): live, pid unknown.
  assert.deepEqual(readLiveLock(dbPath), { pid: null });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPathFor(dbPath), old, old);
  assert.equal(readLiveLock(dbPath), null);
  writeLock(dbPath, deadPid());
  assert.equal(readLiveLock(dbPath), null);
  writeLock(dbPath, process.pid);
  assert.deepEqual(readLiveLock(dbPath), { pid: process.pid });
});

test('acquireInstanceLock writes {pid, started_at} and release removes the file', () => {
  const dbPath = tempDbPath();
  const lock = acquireInstanceLock(dbPath);
  const content = JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8'));
  assert.equal(content.pid, process.pid);
  assert.ok(!Number.isNaN(Date.parse(content.started_at)));
  assert.deepEqual(readLiveLock(dbPath), { pid: process.pid });
  lock.release();
  assert.equal(fs.existsSync(lockPathFor(dbPath)), false);
  lock.release(); // idempotent
});

test('acquireInstanceLock replaces a stale lock', () => {
  const dbPath = tempDbPath();
  writeLock(dbPath, deadPid());
  const lock = acquireInstanceLock(dbPath);
  assert.equal(JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8')).pid, process.pid);
  lock.release();
});

test('acquireInstanceLock in another process fails with ELOCKED while the lock is held', () => {
  const dbPath = tempDbPath();
  const lock = acquireInstanceLock(dbPath);
  try {
    const res = runModule(
      dbPath,
      `import { acquireInstanceLock } from './src/server/instance-lock.mjs';
       try { acquireInstanceLock(process.env.RIG_DB_PATH); console.log('@@' + JSON.stringify({ ok: true })); }
       catch (e) { console.log('@@' + JSON.stringify({ code: e.code, pid: e.pid })); }`
    );
    assert.deepEqual(res, { code: 'ELOCKED', pid: process.pid });
  } finally {
    lock.release();
  }
});

test('lock heartbeat constants are exported', async () => {
  const mod = await import('../src/server/instance-lock.mjs');
  assert.equal(mod.LOCK_HEARTBEAT_MS, 10_000);
  assert.equal(mod.LOCK_STALE_MS, 30_000);
});

test('a live pid with a heartbeat 60 s old is stale (PID reuse)', () => {
  const dbPath = tempDbPath();
  const old = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(
    lockPathFor(dbPath),
    JSON.stringify({ pid: process.pid, started_at: old, heartbeat_at: old })
  );
  assert.equal(readLiveLock(dbPath), null);
});

test('a live pid with a heartbeat 5 s old is live, even when started_at is old', () => {
  const dbPath = tempDbPath();
  fs.writeFileSync(
    lockPathFor(dbPath),
    JSON.stringify({
      pid: process.pid,
      started_at: new Date(Date.now() - 3_600_000).toISOString(),
      heartbeat_at: new Date(Date.now() - 5_000).toISOString(),
    })
  );
  assert.deepEqual(readLiveLock(dbPath), { pid: process.pid });
});

test('without a heartbeat, started_at decides; with neither timestamp the lock is stale', () => {
  const dbPath = tempDbPath();
  fs.writeFileSync(
    lockPathFor(dbPath),
    JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 60_000).toISOString() })
  );
  assert.equal(readLiveLock(dbPath), null);
  fs.writeFileSync(lockPathFor(dbPath), JSON.stringify({ pid: process.pid }));
  assert.equal(readLiveLock(dbPath), null);
});

test('a stale-heartbeat lock with a live pid is replaced by acquireInstanceLock', () => {
  const dbPath = tempDbPath();
  const otherPid = process.ppid > 0 ? process.ppid : process.pid;
  const old = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(lockPathFor(dbPath), JSON.stringify({ pid: otherPid, started_at: old, heartbeat_at: old }));
  const lock = acquireInstanceLock(dbPath);
  try {
    assert.equal(JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8')).pid, process.pid);
  } finally {
    lock.release();
  }
});

test('the heartbeat rewrites heartbeat_at for the owner and stops after release', async (t) => {
  const dbPath = tempDbPath();
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const lock = acquireInstanceLock(dbPath);
  try {
    const first = JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8'));
    t.mock.timers.tick(10_000);
    const second = JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8'));
    assert.equal(second.pid, process.pid);
    assert.equal(second.started_at, first.started_at);
    assert.ok(Date.parse(second.heartbeat_at) >= Date.parse(first.started_at) + 10_000, 'heartbeat advanced');
  } finally {
    lock.release();
  }
  assert.equal(fs.existsSync(lockPathFor(dbPath)), false);
  t.mock.timers.tick(20_000);
  assert.equal(fs.existsSync(lockPathFor(dbPath)), false, 'no heartbeat recreates the file after release');
});

test('the heartbeat never overwrites a lock that another process now owns', (t) => {
  const dbPath = tempDbPath();
  t.mock.timers.enable({ apis: ['setInterval'] });
  const lock = acquireInstanceLock(dbPath);
  const otherPid = process.ppid > 0 ? process.ppid : process.pid + 1;
  writeLock(dbPath, otherPid);
  t.mock.timers.tick(10_000);
  assert.equal(JSON.parse(fs.readFileSync(lockPathFor(dbPath), 'utf8')).pid, otherPid);
  lock.release();
  fs.rmSync(lockPathFor(dbPath), { force: true });
});

test('release does not remove a lock that another process now owns', () => {
  const dbPath = tempDbPath();
  const lock = acquireInstanceLock(dbPath);
  const otherPid = process.ppid > 0 ? process.ppid : process.pid + 1;
  writeLock(dbPath, otherPid);
  lock.release();
  assert.equal(fs.existsSync(lockPathFor(dbPath)), true);
  fs.rmSync(lockPathFor(dbPath), { force: true });
});
