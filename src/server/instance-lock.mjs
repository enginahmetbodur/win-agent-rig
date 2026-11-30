// Single-instance lock for one database file.
//
// The lock is a sibling file `${dbPath}.lock` created with the exclusive `wx` flag and holding
// `{ pid, started_at, heartbeat_at }`. The owner rewrites `heartbeat_at` every LOCK_HEARTBEAT_MS.
// A lock is live only when its pid exists AND its heartbeat (or `started_at` before the first
// heartbeat) is at most LOCK_STALE_MS old: Windows recycles pids, so after a crash an unrelated
// process may reuse the pid. A stale lock may be taken over. Only the main entry acquires the
// lock; db.mjs only reads it.
import fs from 'node:fs';
import path from 'node:path';

export const LOCK_HEARTBEAT_MS = 10_000;
export const LOCK_STALE_MS = 30_000;

export function lockPathFor(dbPath) {
  return `${path.resolve(dbPath)}.lock`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err?.code !== 'ESRCH';
  }
}

function readLockFile(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pid = Number(parsed?.pid);
    return Number.isInteger(pid) && pid > 0
      ? {
          pid,
          started_at: String(parsed.started_at || ''),
          heartbeat_at: String(parsed.heartbeat_at || ''),
        }
      : null;
  } catch {
    return null;
  }
}

function isHeartbeatFresh(info) {
  const at = Date.parse(info.heartbeat_at || info.started_at || '');
  if (Number.isNaN(at)) return false;
  return Date.now() - at <= LOCK_STALE_MS;
}

// A lock file that cannot be parsed is younger than this while its owner is between the
// exclusive create and the write; it counts as live during that window.
export const LOCK_WRITE_GRACE_MS = 2_000;

function liveLockAt(lockPath) {
  const info = readLockFile(lockPath);
  if (!info) {
    let stat;
    try {
      stat = fs.statSync(lockPath);
    } catch {
      return null; // no lock file
    }
    return Date.now() - stat.mtimeMs < LOCK_WRITE_GRACE_MS ? { pid: null } : null;
  }
  if (!isPidAlive(info.pid) || !isHeartbeatFresh(info)) return null;
  return { pid: info.pid };
}

/**
 * Returns `{ pid }` when the lock file exists, its pid is a live process and its heartbeat is
 * fresh; `{ pid: null }` for an unparsable lock file younger than LOCK_WRITE_GRACE_MS (another
 * process is between create and write); otherwise `null`. The caller decides whether a live pid
 * equal to `process.pid` counts as "another instance".
 */
export function readLiveLock(dbPath) {
  return liveLockAt(lockPathFor(dbPath));
}

function lockedError(dbPath, pid) {
  const busy = new Error(
    `Database ${path.resolve(dbPath)} is already in use by ${pid ? `process ${pid}` : 'another process'}`
  );
  busy.code = 'ELOCKED';
  busy.pid = pid ?? null;
  return busy;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeLockExclusive(lockPath) {
  const content = { pid: process.pid, started_at: new Date().toISOString() };
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeSync(fd, JSON.stringify(content));
  } finally {
    fs.closeSync(fd);
  }
  return content;
}

/**
 * True when the lock file still holds exactly what this process wrote. A missing or unparsable
 * file is re-read a few times: a racer that moved a live lock aside puts it back at once.
 */
function lockStillOurs(lockPath, written) {
  for (let i = 0; i < 5; i++) {
    const info = readLockFile(lockPath);
    if (info) return info.pid === written.pid && info.started_at === written.started_at;
    sleepSync(20);
  }
  return false;
}

/**
 * Takes over a stale lock: moves it to a unique name and deletes that, so two processes can never
 * both remove the shared name. If the moved file turns out to be live (another process replaced
 * the stale lock in between), it is put back and ELOCKED is thrown.
 */
function takeOverStaleLock(dbPath, lockPath) {
  const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(lockPath, stalePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return; // someone else took it; go on to the exclusive create
    if (['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) return; // being moved by a racer
    throw err;
  }
  const moved = liveLockAt(stalePath);
  if (moved) {
    try {
      fs.linkSync(stalePath, lockPath); // never overwrites a lock created meanwhile
    } catch {}
    try {
      fs.rmSync(stalePath, { force: true });
    } catch {}
    throw lockedError(dbPath, moved.pid);
  }
  try {
    fs.rmSync(stalePath, { force: true });
  } catch {}
}

/** Rewrites `heartbeat_at`, but only while the file still names this process as the owner. */
function writeHeartbeat(lockPath) {
  const info = readLockFile(lockPath);
  if (!info || info.pid !== process.pid) return;
  const content = JSON.stringify({
    pid: process.pid,
    started_at: info.started_at,
    heartbeat_at: new Date().toISOString(),
  });
  // Write a temp file and rename it over the lock so a reader never sees a truncated (empty) lock
  // and mistakes it for a stale one. A direct write is the fallback when the rename is refused.
  const tmpPath = `${lockPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, lockPath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    try {
      fs.writeFileSync(lockPath, content);
    } catch {}
  }
}

/**
 * Takes the lock for `dbPath` and returns `{ release }`.
 * Throws an Error with `code = 'ELOCKED'` and `pid` when another live process holds it.
 * A stale lock (dead pid, old heartbeat or unreadable content) is replaced.
 * While held, an unref'd interval refreshes `heartbeat_at` every LOCK_HEARTBEAT_MS.
 */
export function acquireInstanceLock(dbPath) {
  const lockPath = lockPathFor(dbPath);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
    let written;
    try {
      written = writeLockExclusive(lockPath);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const live = readLiveLock(dbPath);
      if (live && live.pid === process.pid) {
        acquired = true;
        break;
      }
      if (live) throw lockedError(dbPath, live.pid);
      takeOverStaleLock(dbPath, lockPath);
      continue;
    }
    // Another process that judged the old lock stale may have replaced ours in between.
    if (!lockStillOurs(lockPath, written)) {
      throw lockedError(dbPath, readLockFile(lockPath)?.pid ?? null);
    }
    acquired = true;
  }
  if (!acquired) throw lockedError(dbPath, readLockFile(lockPath)?.pid ?? null);

  const heartbeat = setInterval(() => writeHeartbeat(lockPath), LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      const info = readLockFile(lockPath);
      if (info && info.pid !== process.pid) return;
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    },
  };
}
