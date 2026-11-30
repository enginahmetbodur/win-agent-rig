// UI session (review finding C1): the dashboard is opened with a launch key (`/?k=<key>`) that is
// traded once for an HttpOnly session cookie. The key and the session ids live only in memory: they
// are never written to the database, to a turn config, to a log or to any file.
import crypto from 'node:crypto';

const MIN_LAUNCH_KEY_LENGTH = 32;
export const SESSION_COOKIE = 'rig_session';

const envKey = String(process.env.RIG_LAUNCH_KEY || '');
const LAUNCH_KEY = envKey.length >= MIN_LAUNCH_KEY_LENGTH ? envKey : crypto.randomBytes(32).toString('hex');
// Every child that copies process.env (git and its hooks, CLI probes, terminals) must not inherit it.
delete process.env.RIG_LAUNCH_KEY;

const sessions = new Set();

export function getLaunchKey() {
  return LAUNCH_KEY;
}

export function getLaunchUrl(port) {
  return `http://127.0.0.1:${port}/?k=${LAUNCH_KEY}`;
}

function timingSafeStringEqual(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(String(candidate), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function launchKeyMatches(candidate) {
  return timingSafeStringEqual(candidate, LAUNCH_KEY);
}

/** Creates a session and returns its id (32 random bytes, hex). */
export function createSession() {
  const id = crypto.randomBytes(32).toString('hex');
  sessions.add(id);
  return id;
}

export function sessionCookieHeader(id) {
  return `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`;
}

/** The `rig_session` value from the Cookie header, or ''. */
export function readSessionCookie(req) {
  const header = req?.headers?.cookie;
  if (typeof header !== 'string' || !header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === SESSION_COOKIE) return part.slice(idx + 1).trim();
  }
  return '';
}

export function hasValidSession(req) {
  const id = readSessionCookie(req);
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  // Set lookup by value; the id itself is a 256-bit random secret.
  return sessions.has(id);
}
