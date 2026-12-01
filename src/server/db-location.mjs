// Where the database lives, and the one-time move from the old place (<app root>/data).
//
// Pure helpers: nothing here opens the real database. db.mjs and security.mjs call
// resolveDbPath() so the database, its `.secret.key`, the instance lock and `backups/` all share
// one folder.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { logEvent } from './logger.mjs';

export const DB_FILE_NAME = 'orchestrator.sqlite';
export const SECRET_KEY_FILE_NAME = '.secret.key';
export const MOVED_NOTE_NAME = 'MOVED.txt';

/**
 * `RIG_DB_PATH` wins. Otherwise: Windows `%LOCALAPPDATA%\Win-Agent-Rig\data\orchestrator.sqlite`
 * (home `AppData\Local` when LOCALAPPDATA is missing), other platforms `~/.win-agent-rig/data/...`.
 * `appRoot` is accepted for symmetry with the legacy lookup; the default never lives under it.
 */
export function resolveDbPath({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  appRoot = undefined, // eslint-disable-line no-unused-vars
} = {}) {
  if (env.RIG_DB_PATH) return path.resolve(env.RIG_DB_PATH);
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    return path.join(base, 'Win-Agent-Rig', 'data', DB_FILE_NAME);
  }
  return path.join(homedir, '.win-agent-rig', 'data', DB_FILE_NAME);
}

/**
 * Folders that hold the app's own data and that an agent has no business reading or writing:
 * the database folder (for the default location its parent, `%LOCALAPPDATA%\Win-Agent-Rig`, so logs
 * and backups are covered; for a custom `RIG_DB_PATH` the database's own folder) and the legacy
 * `<app root>/data` folder.
 */
export function protectedDataDirs({ appRoot, env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const dbPath = resolveDbPath({ env, platform, homedir, appRoot });
  const dbDir = path.dirname(dbPath);
  const dirs = [env.RIG_DB_PATH ? dbDir : path.dirname(dbDir)];
  if (appRoot) dirs.push(path.join(appRoot, 'data'));
  return dirs;
}

/** The pre-move location: `<app root>/data/orchestrator.sqlite`. */
export function legacyDbPath(appRoot) {
  return path.join(appRoot, 'data', DB_FILE_NAME);
}

/**
 * Copies the legacy database to `newPath` when `newPath` does not exist and `legacyPath` does.
 * Uses VACUUM INTO from a read-only connection (WAL content included, single consistent file),
 * also copies the legacy `.secret.key` (encrypted API keys are unreadable without it) unless the
 * new folder already has one, leaves the legacy files in place and writes `MOVED.txt` beside them.
 * Returns true when a copy was made. Throws (and leaves no new database behind) when it fails.
 */
export function migrateLegacyDbIfNeeded({ newPath, legacyPath, log = console.log, now = new Date(), beforePublish = () => {} }) {
  if (!newPath || !legacyPath) return false;
  if (path.resolve(newPath) === path.resolve(legacyPath)) return false;
  if (fs.existsSync(newPath) || !fs.existsSync(legacyPath)) return false;

  // Per-process temp name: two first starts at the same time must not write the same file.
  const tmpPath = `${newPath}.moving-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.rmSync(tmpPath, { force: true });
    const src = new DatabaseSync(legacyPath, { readOnly: true });
    try {
      src.exec(`VACUUM INTO '${tmpPath.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }

    const legacyKey = path.join(path.dirname(legacyPath), SECRET_KEY_FILE_NAME);
    const newKey = path.join(path.dirname(newPath), SECRET_KEY_FILE_NAME);
    if (fs.existsSync(legacyKey) && !fs.existsSync(newKey)) {
      fs.copyFileSync(legacyKey, newKey, fs.constants.COPYFILE_EXCL);
    }
    beforePublish();
    // Another process finished the same move while this copy ran: keep its database.
    if (fs.existsSync(newPath)) {
      fs.rmSync(tmpPath, { force: true });
      return false;
    }
    // Publish the database last: its presence is what marks the move as done.
    fs.renameSync(tmpPath, newPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    logEvent('error', 'db.legacy_move_failed', { from: legacyPath, to: newPath, error: err.message });
    throw new Error(
      `Could not copy the existing database from ${legacyPath} to ${newPath}: ${err.message}. ` +
        `Start-up is stopped so that no empty database is created next to a real one. ` +
        `Fix the problem (disk space, permissions, another process using the file) or set RIG_DB_PATH.`,
      { cause: err }
    );
  }

  try {
    fs.writeFileSync(
      path.join(path.dirname(legacyPath), MOVED_NOTE_NAME),
      `The Win-Agent-Rig database now lives at:\n${newPath}\n\n` +
        `Copied from ${legacyPath} on ${now.toISOString()}.\n` +
        `This old file was left as it is and is no longer used.\n`,
      'utf8'
    );
  } catch {
    // The note is informational (the legacy folder may be read-only); the copy itself succeeded.
  }
  logEvent('info', 'db.legacy_moved', { from: legacyPath, to: newPath });
  log(`[WIN-AGENT-RIG] Database moved to ${newPath} (copied from ${legacyPath})`);
  return true;
}
