// Server event log: one JSON line per event in `<data dir>/logs/server-events.log`.
//
// The data dir is the folder of the database (resolveDbPath). Writing never throws into the caller
// and never blocks start-up: every failure is swallowed. Prompt text, message contents, tokens,
// cookies, API keys and environment values are never logged: callers pass ids, names and counts,
// and `logEvent` runs the fields through redactForLog as a second line of defence.
//
// Under `node --test` (NODE_TEST_CONTEXT set) nothing is written unless RIG_EVENT_LOG_DIR is set,
// so test runs leave no files behind.

import fs from 'node:fs';
import path from 'node:path';
import { resolveDbPath } from './db-location.mjs';

export const EVENT_LOG_NAME = 'server-events.log';
export const MAX_EVENT_LOG_BYTES = 5 * 1024 * 1024;
export const KEEP_OLD_EVENT_LOGS = 2;
const MAX_STRING_CHARS = 500;
const MAX_DEPTH = 6;
const REDACTED = '<redacted>';
const LEVELS = new Set(['info', 'warn', 'error']);
const SECRET_KEY_RE = /token|secret|key|password|cookie|authorization/i;
// A 32+ character hex string (session ids, launch keys, tokens), a bearer header value, or a
// well-known API key prefix.
const SECRET_VALUE_RES = [
  /\b[0-9a-f]{32,}\b/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|nvapi|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{16,}/g,
];

/** Folder that holds `server-events.log`, or '' when logging is switched off (tests without a dir). */
export function eventLogDir(env = process.env) {
  if (env.RIG_EVENT_LOG_DIR) return path.resolve(env.RIG_EVENT_LOG_DIR);
  if (env.NODE_TEST_CONTEXT) return '';
  return path.join(path.dirname(resolveDbPath({ env })), 'logs');
}

/** Full path of the current event log, or '' when logging is off. */
export function eventLogPath(env = process.env) {
  const dir = eventLogDir(env);
  return dir ? path.join(dir, EVENT_LOG_NAME) : '';
}

function redactString(s) {
  let out = String(s);
  for (const re of SECRET_VALUE_RES) out = out.replace(re, REDACTED);
  return out.length > MAX_STRING_CHARS ? `${out.slice(0, MAX_STRING_CHARS)}...` : out;
}

/**
 * A copy of `value` that is safe to write to a log: strings cut to 500 characters, secret-looking
 * strings replaced, values under keys named like token / secret / key / password / cookie /
 * authorization replaced by `<redacted>` (booleans stay: `api_key_set: true` holds no secret).
 */
export function redactForLog(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Error) return redactString(value.message || value.name || 'Error');
  if (depth >= MAX_DEPTH) return '<truncated>';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactForLog(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) && typeof v !== 'boolean' && v !== null && v !== undefined) {
        out[k] = REDACTED;
      } else {
        out[k] = redactForLog(v, depth + 1);
      }
    }
    return out;
  }
  return undefined;
}

function maxBytes(env) {
  const n = Number(env.RIG_EVENT_LOG_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : MAX_EVENT_LOG_BYTES;
}

function rotateIfNeeded(file, limit) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return;
  }
  if (size <= limit) return;
  const base = file.replace(/\.log$/, '');
  // Drop the oldest, shift the rest up, then move the current file to `.1`.
  for (let i = KEEP_OLD_EVENT_LOGS; i >= 1; i -= 1) {
    const from = i === 1 ? file : `${base}.${i - 1}.log`;
    const to = `${base}.${i}.log`;
    try {
      if (i === KEEP_OLD_EVENT_LOGS) fs.rmSync(to, { force: true });
      if (fs.existsSync(from)) fs.renameSync(from, to);
    } catch {
      // A locked old file must not stop logging; the next write tries again.
    }
  }
  // Anything older than the kept files goes too.
  try {
    fs.rmSync(`${base}.${KEEP_OLD_EVENT_LOGS + 1}.log`, { force: true });
  } catch {}
}

/**
 * Appends `{ ts, level, event, ...fields }` as one line. Never throws. Errors are also written to
 * `console.error` in one line.
 */
export function logEvent(level, event, fields = {}) {
  try {
    const lvl = LEVELS.has(level) ? level : 'info';
    const safe = redactForLog(fields && typeof fields === 'object' ? fields : {}) || {};
    const entry = { ts: new Date().toISOString(), level: lvl, event: String(event), ...safe };
    // ts / level / event of the caller's fields must not overwrite the envelope.
    entry.level = lvl;
    entry.event = String(event);
    const line = JSON.stringify(entry);
    if (lvl === 'error') {
      try {
        console.error(`[${entry.event}] ${line}`);
      } catch {}
    }
    const file = eventLogPath();
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateIfNeeded(file, maxBytes(process.env));
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {
    // Logging must never fail the caller.
  }
}

/**
 * One event of an agent turn (started, failed, finished ...). `error` may be an Error or a string;
 * only its message is kept. The level is `error` when `error` is set, `warn` for an outcome of
 * `failed` / `timeout` / `stopped`, else `info`. Never pass prompt text or output here.
 */
export function logTurnEvent(event, { teamId, projectId, seatId, cli, model, mode, outcome, error } = {}) {
  const message = error ? (error instanceof Error ? error.message : String(error)) : undefined;
  const level = message
    ? 'error'
    : ['failed', 'timeout', 'stopped'].includes(String(outcome || '').toLowerCase())
      ? 'warn'
      : 'info';
  logEvent(level, event, {
    team_id: teamId,
    project_id: projectId,
    seat_id: seatId,
    cli,
    model,
    mode,
    outcome,
    error: message,
  });
}
