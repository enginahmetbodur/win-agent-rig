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

/**
 * Returns `{ pid }` when the lock file exists, its pid is a live process and its heartbeat is
 * fresh; otherwise `null`. The caller decides whether a live pid equal to `process.pid` counts as
 * "another instance".
 */
export function readLiveLock(dbPath) {
  const info = readLockFile(lockPathFor(dbPath));
  if (!info || !isPidAlive(info.pid) || !isHeartbeatFresh(info)) return null;
  return { pid: info.pid };
}

function writeLockExclusive(lockPath) {
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
  } finally {
    fs.closeSync(fd);
  }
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

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeLockExclusive(lockPath);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      const live = readLiveLock(dbPath);
      if (live && live.pid === process.pid) break;
      if (live) {
        const busy = new Error(`Database ${path.resolve(dbPath)} is already in use by process ${live.pid}`);
        busy.code = 'ELOCKED';
        busy.pid = live.pid;
        throw busy;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') throw unlinkErr;
      }
      if (attempt === 2) throw err;
    }
  }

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
