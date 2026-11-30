import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSeatToken } from './seat-tokens.mjs';
import { hasValidSession } from './ui-session.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const RIG_BUS_TOKEN =
  process.env.RIG_BUS_TOKEN || crypto.randomBytes(24).toString('hex');

// Ids become path segments (.rig-seats/<team>/<seat>, worktree dirs, branch names): the first
// character must be alphanumeric and '..' is rejected anywhere.
export const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

export function assertSafeId(val, label = 'id') {
  const s = String(val ?? '').trim();
  if (!SAFE_ID_RE.test(s) || s.includes('..')) {
    throw new Error(`Invalid ${label}: must match ${SAFE_ID_RE} and must not contain '..'`);
  }
  return s;
}

export function assertSafeModel(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  if (!SAFE_MODEL_RE.test(s)) {
    throw new Error(`Invalid model name: "${s}"`);
  }
  return s;
}

export function assertSafeSessionId(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  if (!SAFE_SESSION_ID_RE.test(s)) {
    throw new Error(`Invalid session_id: "${s}"`);
  }
  return s;
}

export function isAllowedHost(hostHeader) {
  if (!hostHeader) return false;
  const raw = String(hostHeader).trim().toLowerCase();
  // Strip optional :port (IPv4/hostname only for local loopback)
  const colonIdx = raw.lastIndexOf(':');
  const hostname = colonIdx !== -1 ? raw.slice(0, colonIdx) : raw;
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

export function isAllowedOrigin(origin, port) {
  if (!origin) return false;
  const normalized = String(origin).trim().toLowerCase().replace(/\/+$/, '');
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0) return false;
  return (
    normalized === `http://localhost:${p}` ||
    normalized === `http://127.0.0.1:${p}`
  );
}

export function extractRequestToken(req) {
  const headerToken = req.headers['x-rig-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export function tokensMatch(candidate, expected = RIG_BUS_TOKEN) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(String(candidate), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getPortFromRequest(req, fallbackPort) {
  const host = String(req.headers.host || '').trim();
  const idx = host.lastIndexOf(':');
  if (idx !== -1) {
    const parsed = Number(host.slice(idx + 1));
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return Number(fallbackPort || 4321);
}

function writeJsonError(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, ...body }));
}

/**
 * Validates Host, Origin (blocks cross-origin & wildcard CORS), and Bearer/X-Rig-Token auth.
 * Returns { handled: boolean, authenticated: boolean, principal }.
 *
 * principal is { kind: 'ui' } for the UI token, { kind: 'seat', teamId, seatId, projectId } for a
 * live seat token (accepted on POST /api/bus only; any other /api/* route answers 403
 * seat_token_forbidden), or null when the request carries neither.
 */
export function validateHttpSecurity(req, res, { port, token = RIG_BUS_TOKEN, pathname }) {
  if (!isAllowedHost(req.headers.host)) {
    writeJsonError(res, 403, { error: 'Forbidden host header', code: 'forbidden_host' });
    return { handled: true, authenticated: false, principal: null };
  }

  const effectivePort = port || getPortFromRequest(req, 4321);
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin, effectivePort)) {
      writeJsonError(res, 403, { error: 'Forbidden cross-origin request', code: 'forbidden_origin' });
      return { handled: true, authenticated: false, principal: null };
    }
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Rig-Token, X-Rig-UI, Authorization');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return { handled: true, authenticated: false, principal: null };
  }

  const candidate = extractRequestToken(req);
  if (tokensMatch(candidate, token)) {
    return { handled: false, authenticated: true, principal: { kind: 'ui' } };
  }

  const seat = resolveSeatToken(candidate);
  if (seat) {
    if (req.method === 'POST' && pathname === '/api/bus') {
      return { handled: false, authenticated: true, principal: { kind: 'seat', ...seat } };
    }
    if (pathname.startsWith('/api/')) {
      writeJsonError(res, 403, {
        error: 'Seat tokens are accepted only on POST /api/bus',
        code: 'seat_token_forbidden',
      });
      return { handled: true, authenticated: false, principal: null };
    }
    // Static files need no token; a seat token there grants nothing.
    return { handled: false, authenticated: false, principal: null };
  }

  // Dashboard session cookie (Host and Origin already checked above). A write must also carry
  // `X-Rig-UI: 1`, which a cross-site form cannot set.
  if (hasValidSession(req)) {
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (!isRead && req.headers['x-rig-ui'] !== '1') {
      writeJsonError(res, 403, { error: 'Missing X-Rig-UI header', code: 'ui_header_required' });
      return { handled: true, authenticated: false, principal: null };
    }
    return { handled: false, authenticated: true, principal: { kind: 'ui' } };
  }

  if (pathname.startsWith('/api/')) {
    if (req.method === 'GET' && pathname === '/api/health') {
      return { handled: false, authenticated: false, principal: null };
    }
    writeJsonError(res, 401, {
      error: 'Unauthorized: missing or invalid X-Rig-Token',
      code: 'unauthorized',
    });
    return { handled: true, authenticated: false, principal: null };
  }

  return { handled: false, authenticated: false, principal: null };
}

export function validateWsUpgrade(info, { port, token = RIG_BUS_TOKEN }) {
  const req = info?.req;
  if (!req) return false;
  if (!isAllowedHost(req.headers.host)) return false;

  const effectivePort = port || getPortFromRequest(req, 4321);
  const origin = req.headers.origin;
  if (origin !== undefined && !isAllowedOrigin(origin, effectivePort)) {
    return false;
  }

  let candidate = extractRequestToken(req);
  if (!candidate && req.url) {
    try {
      const u = new URL(req.url, `http://127.0.0.1:${effectivePort}`);
      candidate = u.searchParams.get('token') || '';
    } catch {
      return false;
    }
  }
  if (tokensMatch(candidate, token)) return true;
  // Dashboard session: the cookie alone is not enough, the upgrade must come from our own page.
  return origin !== undefined && hasValidSession(req);
}

/**
 * Resolves a request pathname safely under publicDir without prefix bypass.
 * Returns resolved path string or null if traversal/escape is attempted.
 */
export function safeStaticPath(publicDir, pathname) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(pathname || '/'));
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const base = path.resolve(publicDir);
  const cleanRel = decoded === '/' ? 'index.html' : decoded.replace(/^[/\\]+/, '');
  const resolved = path.resolve(base, cleanRel);
  const rel = path.relative(base, resolved);

  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

export function normalizeEndpointUrl(endpoint) {
  return String(endpoint || '').trim().replace(/\/+$/, '');
}

export function isSafeNvidiaEndpointForStoredKey(requestedEndpoint, savedEndpoint) {
  const reqNorm = normalizeEndpointUrl(requestedEndpoint || savedEndpoint);
  const savedNorm = normalizeEndpointUrl(savedEndpoint || 'https://integrate.api.nvidia.com/v1');
  if (!reqNorm || !savedNorm) return false;
  return reqNorm === savedNorm;
}

// ============================================================================
// At-rest AES-256-GCM encryption for stored API keys
// ============================================================================
const ENC_PREFIX = 'enc:v1:';

function getSecretKeyPath() {
  const dbPath = process.env.RIG_DB_PATH
    ? path.resolve(process.env.RIG_DB_PATH)
    : path.resolve(__dirname, '../../data/orchestrator.sqlite');
  return path.join(path.dirname(dbPath), '.secret.key');
}

function getOrCreateEncryptionKey() {
  const keyPath = getSecretKeyPath();
  const dir = path.dirname(keyPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) return buf;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function encryptSecret(plaintext) {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  if (clean.startsWith(ENC_PREFIX)) return clean;

  const key = getOrCreateEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(stored) {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (!raw.startsWith(ENC_PREFIX)) {
    // Transparent legacy plaintext compatibility
    return raw;
  }
  try {
    const parts = raw.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) return '';
    const [ivHex, tagHex, dataHex] = parts;
    const key = getOrCreateEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}
