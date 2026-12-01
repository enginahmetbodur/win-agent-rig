// Backup copy of an existing database before a one-way schema upgrade (see migrations.mjs).
//
// db.mjs calls backupBeforeUpgrade() right after opening the database, before the baseline
// CREATE / ALTER statements and before runMigrations. The copy is made with VACUUM INTO, which
// yields a consistent single-file snapshot even while the database is in WAL mode.

import fs from 'node:fs';
import path from 'node:path';
import { LATEST_SCHEMA_VERSION } from './migrations.mjs';
import { logEvent } from './logger.mjs';

export const BACKUPS_DIR_NAME = 'backups';
export const KEEP_BACKUPS = 5;

const pad = (n) => String(n).padStart(2, '0');

/** UTC timestamp `yyyyMMdd-HHmmss`. */
export function backupTimestamp(date = new Date()) {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

function dbBaseName(dbPath) {
  return path.basename(dbPath, path.extname(dbPath));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Deletes all but the newest `keep` backups of this database; other files are never touched. */
function pruneBackups(dir, baseName, keep) {
  const pattern = new RegExp(`^${escapeRegExp(baseName)}-(\\d{8}-\\d{6})-v\\d+(?:-p\\d+)?\\.sqlite$`);
  const mine = fs
    .readdirSync(dir)
    .map((name) => ({ name, m: pattern.exec(name) }))
    .filter((e) => e.m)
    .map((e) => ({ name: e.name, stamp: e.m[1] }))
    .sort((a, b) => (a.stamp === b.stamp ? a.name.localeCompare(b.name) : a.stamp.localeCompare(b.stamp)));
  for (const old of mine.slice(0, Math.max(0, mine.length - keep))) {
    try {
      fs.rmSync(path.join(dir, old.name), { force: true });
    } catch {
      // A leftover old backup is harmless; the upgrade itself must not fail because of it.
    }
  }
}

/**
 * Writes `<db dir>/backups/<name>-<UTC stamp>-v<fromVersion>.sqlite` and prunes older ones.
 * Returns the backup path. Throws an Error naming the path and the reason when the copy fails.
 */
export function backupBeforeMigration(db, dbPath, fromVersion, toVersion, { now = new Date() } = {}) {
  const dir = path.join(path.dirname(dbPath), BACKUPS_DIR_NAME);
  const baseName = dbBaseName(dbPath);
  let target = path.join(dir, `${baseName}-${backupTimestamp(now)}-v${fromVersion}.sqlite`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Another process may already own this name in the same second: never overwrite its file,
    // use a pid-suffixed name instead (the prune pattern accepts `-p<pid>`).
    if (fs.existsSync(target)) {
      target = path.join(dir, `${baseName}-${backupTimestamp(now)}-v${fromVersion}-p${process.pid}.sqlite`);
    }
    // A leftover of this process's own failed attempt is replaced.
    fs.rmSync(target, { force: true });
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } catch (err) {
    try {
      fs.rmSync(target, { force: true });
    } catch {}
    logEvent('error', 'db.backup_failed', { path: target, from_version: fromVersion, to_version: toVersion, error: err.message });
    throw new Error(
      `Database backup before upgrade v${fromVersion} -> v${toVersion} failed (${target}): ${err.message}. ` +
        `The database was not upgraded. Fix the problem or set RIG_SKIP_MIGRATION_BACKUP=1 to skip the backup.`,
      { cause: err }
    );
  }
  console.log(`[WIN-AGENT-RIG] Database backup before upgrade v${fromVersion} -> v${toVersion}: ${target}`);
  logEvent('info', 'db.backup_written', { path: target, from_version: fromVersion, to_version: toVersion });
  pruneBackups(dir, baseName, KEEP_BACKUPS);
  return target;
}

/**
 * Decides whether an upgrade is about to happen and backs up if so. Read-only on the database: it
 * never creates `schema_version`. Returns the backup path, or null when no backup was needed/made.
 */
export function backupBeforeUpgrade(db, dbPath, { toVersion = LATEST_SCHEMA_VERSION, now } = {}) {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return null;
  const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'`).get();
  if (!hasTable) {
    // A database older than the version table still holds data worth keeping: back it up as v0.
    // A file with no user tables at all is empty; nothing to protect.
    const hasUserTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`)
      .get();
    if (!hasUserTable) return null;
  }
  const fromVersion = hasTable
    ? Number(db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get()?.v) || 0
    : 0;
  if (fromVersion >= toVersion) return null;
  if (process.env.RIG_SKIP_MIGRATION_BACKUP === '1') {
    logEvent('warn', 'db.backup_skipped', { from_version: fromVersion, to_version: toVersion });
    console.warn(
      `[WIN-AGENT-RIG] RIG_SKIP_MIGRATION_BACKUP=1: no database backup before upgrade v${fromVersion} -> v${toVersion}`
    );
    return null;
  }
  return backupBeforeMigration(db, dbPath, fromVersion, toVersion, { now });
}
