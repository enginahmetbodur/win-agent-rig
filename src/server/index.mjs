import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  db,
  uid,
  nowIso,
  getAppConfig,
  saveAppConfig,
  getTeams,
  getTeamById,
  getProjects,
  getProjectById,
  getTeamSeats,
  getTeamTasks,
  getTeamQuestions,
  getTeamMessages,
  getTeamActivityLogs,
  insertMessage,
  updateSeatState,
  ensureProjectSeatStates,
  pruneActivityLogs,
  checkpointWal,
  DB_PATH,
  dbOwnedByOtherInstance,
} from './db.mjs';
import { acquireInstanceLock } from './instance-lock.mjs';
import {
  RIG_BUS_TOKEN,
  assertSafeId,
  validateHttpSecurity,
  validateWsUpgrade,
  safeStaticPath,
  isSafeNvidiaEndpointForStoredKey,
} from './security.mjs';
import {
  assertNotUncPath,
  checkInstalledClisAsync,
  launchCliActionInTerminal,
  prepareTeamWorkspacesAsync,
  cleanupSeatWorktreeAsync,
  getProjectRepoKindAsync,
  getGitStatusSummaryAsync,
  listAvailableProjectDirs,
  browseDirectoryAsync,
  createNewFolder,
} from './workspace.mjs';
import {
  setBroadcaster,
  setWorkspacePrepWaiter,
  enqueueSeatTurn,
  stopSeatProcess,
  stopTeamProcesses,
  stopAllProcesses,
  shutdownAllProcesses,
  processBusCommand,
  handleUserQuestionAnswer,
  pauseTeam,
  resumeTeam,
  getTeamHalt,
} from './orchestrator.mjs';
import {
  setServerUrl,
  getServerUrl,
  clearTeamHalt,
  isTeamPaused,
  drainProcessSlotWaiters,
} from './runtime.mjs';
import {
  recordUserChatMessage,
  getCurrentMission,
  getTeamMissions,
  reconcileMissionsAtStart,
} from './missions.mjs';
import { revokeSeatTokens } from './seat-tokens.mjs';
import {
  saveTeam,
  patchTeamMeta,
  addSeat,
  patchSeat,
  deleteSeat,
  setTeamPrepScheduler,
  isKeptWorktree,
} from './team-store.mjs';
import { DEFAULT_TEAM_TEMPLATES } from './default-teams.mjs';
import { logEvent } from './logger.mjs';
import {
  DIAGNOSTICS_DIR_NAME,
  buildDiagnostics,
  collectDiagnosticSources,
  readAppVersion,
  writeDiagnosticsFile,
} from './diagnostics.mjs';
import {
  createSession,
  getLaunchUrl,
  hasValidSession,
  launchKeyMatches,
  sessionCookieHeader,
} from './ui-session.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');
const LOCKED_HTML_PATH = path.join(PUBLIC_DIR, 'locked.html');

/** Sent on every HTML response (the dashboard and the locked page). */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  // http://ipc.localhost is the Tauri v2 IPC endpoint (window controls of the desktop shell).
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://ipc.localhost",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function htmlHeaders() {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  };
}

/** The locked page (no secrets, no script): 401 without a session, 403 for a wrong launch key. */
function sendLockedPage(res, status) {
  res.writeHead(status, htmlHeaders());
  res.end(fs.readFileSync(LOCKED_HTML_PATH, 'utf8'));
}
const DEFAULT_PORT = Number(process.env.PORT || 4321);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const STATE_ROUTE_ROW_LIMIT = 1000; // messages and activity-log rows per state snapshot

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

let scheduleProjectPrep = () => {};

const STORE_400_CODES = new Set([
  'multiple_leads',
  'invalid_model',
  'invalid_permission_mode',
  'lead_required',
  'team_name_required',
  'seats_required',
  'invalid_id',
  'duplicate_seat_id',
  'seat_id_taken',
  'invalid_expected_version',
  'expected_version_required',
  'unc_path_rejected',
]);
const STORE_404_CODES = new Set(['not_found', 'team_not_found', 'seat_not_found']);

/** Adds `kept_worktrees` to a route response when worktrees were kept (uncommitted work). */
function withKeptWorktreesBody(body, kept) {
  return Array.isArray(kept) && kept.length > 0 ? { ...body, kept_worktrees: kept } : body;
}

/** Maps a team-store error to { status, body }, or null when it is not a known store error. */
function mapStoreError(err, teamId) {
  const code = err?.code;
  if (code === 'version_conflict') {
    const team = withHalted(err.team || (teamId ? getTeamById(teamId) : null) || null);
    const currentVersion = err.current_version ?? err.currentVersion ?? team?.version ?? null;
    return {
      status: 409,
      body: { ok: false, error: err.message || 'Version conflict', code, current_version: currentVersion, team },
    };
  }
  if (STORE_400_CODES.has(code)) {
    return { status: 400, body: { ok: false, error: err.message, code } };
  }
  if (STORE_404_CODES.has(code)) {
    return { status: 404, body: { ok: false, error: err.message || 'Not found', code } };
  }
  if (err instanceof HttpError && err.statusCode >= 400 && err.statusCode < 500) {
    return { status: err.statusCode, body: { ok: false, error: err.message, code: code || 'bad_request' } };
  }
  return null;
}

/** undefined/null/'' → undefined (no check); a non-negative integer → that number; otherwise 400. */
function parseExpectedVersion(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw Object.assign(new HttpError(400, 'expected_version must be a non-negative integer'), {
      code: 'invalid_expected_version',
    });
  }
  return n;
}

/** L4: the single-purpose team / seat routes refuse a write without `expected_version`. */
function requireExpectedVersion(raw) {
  const n = parseExpectedVersion(raw);
  if (n === undefined) {
    throw Object.assign(new HttpError(400, 'expected_version is required'), {
      code: 'expected_version_required',
    });
  }
  return n;
}

// Team payloads always carry `halted` (null | 'paused' | 'stopped') from the runtime halt state.
// `projectId` is the project the payload is for: a stop from one project halts that project only.
function withHalted(team, projectId = '') {
  if (!team || typeof team !== 'object') return team;
  return { ...team, halted: getTeamHalt(team.id, projectId) ?? null };
}

/** Default project directory: under the user data directory, never relative to the server's cwd. */
export function defaultDemoProjectPath() {
  return path.join(process.env.LOCALAPPDATA || os.homedir(), 'Win-Agent-Rig', 'workspace-demo');
}

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;

/** Runs git in `cwd` without inherited repository overrides; trimmed stdout, or null on any failure. */
async function runGit(cwd, args) {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    });
    return String(stdout).trim();
  } catch {
    return null;
  }
}

/** Canonical, comparable form of a path (real long path when it exists; case-folded on Windows). */
function comparablePath(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function nearestExistingDir(p) {
  let cur = path.resolve(p);
  for (;;) {
    try {
      return fs.statSync(cur).isDirectory() ? cur : path.dirname(cur);
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Refuses (400 `project_inside_other_repo`) a project path that lies inside a git repository whose
 * top level is not the path itself, so no git operation ever runs on a parent repository. A path
 * that does not exist yet is checked from its nearest existing ancestor.
 */
async function assertNotInsideOtherRepo(projectPath, { allowNested = false, message = '' } = {}) {
  if (allowNested) return;
  const dir = nearestExistingDir(projectPath);
  if (!dir) return;
  const top = await runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!top || comparablePath(top) === comparablePath(projectPath)) return;
  throw Object.assign(
    new HttpError(
      400,
      message ||
        `The project directory lies inside another git repository (${path.resolve(top)}). ` +
          'Choose the repository root, or confirm with allow_nested_repo.'
    ),
    { code: 'project_inside_other_repo' }
  );
}

const TEAM_NESTED_FOLDER_MESSAGE =
  'This folder is inside another git repository. Add it as a project and allow the nested repository there.';

const BRANCH_CACHE_TTL_MS = 15000;
const branchCache = new Map(); // resolved project path -> { branch, at }

/** Cached `git rev-parse --abbrev-ref HEAD` of a project path; '' when it is not a repository. */
async function projectBranch(projectPath, { refresh = false } = {}) {
  if (!projectPath) return '';
  const key = path.resolve(projectPath);
  const hit = branchCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < BRANCH_CACHE_TTL_MS) return hit.branch;
  let branch = '';
  // Only a project that is its own repository has a branch: in a nested project the git command
  // would read the containing repository (same repo-kind check as workspace prep).
  if (fs.existsSync(key) && (await getProjectRepoKindAsync(key)) === 'own') {
    // An unborn branch (no commit yet) has no HEAD to rev-parse; symbolic-ref still names it.
    branch =
      (await runGit(key, ['rev-parse', '--abbrev-ref', 'HEAD'])) ??
      (await runGit(key, ['symbolic-ref', '--short', 'HEAD'])) ??
      '';
  }
  branchCache.set(key, { branch, at: Date.now() });
  return branch;
}

async function withBranch(project, opts) {
  if (!project || typeof project !== 'object') return project;
  // The embedded team carries `halted` like every other team payload.
  const team = project.team && typeof project.team === 'object' ? withHalted(project.team) : project.team;
  return { ...project, team, branch: await projectBranch(project.project_path, opts) };
}

const withBranches = (projects) => Promise.all((projects || []).map((p) => withBranch(p)));

function seatIdsOf(team) {
  return new Set((team?.seats || []).filter((s) => !s.is_ephemeral).map((s) => s.id));
}

// Seed the default engineering squad templates if the database has no teams yet. A template the
// store rejects is logged and skipped; it must never stop the server from starting.
function ensureDefaultTeam() {
  if (getTeams().length > 0) return;
  for (const tpl of DEFAULT_TEAM_TEMPLATES) {
    try {
      saveTeam({
        id: tpl.id,
        name: tpl.name,
        description: tpl.description,
        project_path: '',
        use_worktrees: tpl.use_worktrees !== false,
        seats: tpl.seats,
      });
    } catch (err) {
      console.error('[SEED] default team skipped', tpl.id, err?.code || '', err?.message || err);
    }
  }
}

function syncTeamWorkspaceToProject(teamId, project, { resetSessions = false } = {}) {
  if (!teamId || !project) return null;
  const team = getTeamById(teamId);
  if (!team) return null;
  const nextPath = path.resolve(project.project_path);

  ensureProjectSeatStates(project.id, teamId, nextPath);

  if (resetSessions) {
    // Worker seats of a worktree project keep their stored path until the scheduled prep replaces
    // it; they must never be pointed at the project directory itself (S6).
    db.prepare(
      `UPDATE project_seat_states SET
         worktree_path = CASE WHEN ? = 1 AND seat_id IN (SELECT id FROM seats WHERE COALESCE(is_lead, 0) = 0)
                              THEN worktree_path ELSE ? END,
         has_session = 0, session_id = '', status = 'IDLE', phase = 'IDLE', current_action = 'Project directory updated (Ready)', updated_at = ?
       WHERE project_id = ?`
    ).run(project.use_worktrees === false || project.use_worktrees === 0 ? 0 : 1, nextPath, nowIso(), project.id);
  }

  scheduleProjectPrep(teamId, project);
  return getTeamById(teamId, project.id);
}

async function createOrUpdateProject(payload) {
  let projId = uid('proj');
  if (payload.id !== undefined && String(payload.id).trim() !== '') {
    try {
      projId = assertSafeId(payload.id, 'project_id');
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  }
  const now = nowIso();
  const existing = getProjectById(projId);
  const rawPath = String(payload.project_path || '').trim();
  // M2: a UNC path would make git / fs calls contact a remote host (and send NTLM credentials).
  assertNotUncPath(rawPath);
  const projectPath = path.resolve(rawPath || existing?.project_path || defaultDemoProjectPath());
  const name = String(payload.name || existing?.name || path.basename(projectPath) || 'New Project').trim();
  const useWorktrees = payload.use_worktrees !== false ? 1 : 0;
  const pathChanged = existing ? path.resolve(existing.project_path || '') !== projectPath : false;
  // Checked when the path is new or changes; re-saving an already accepted path is not re-asked.
  if (!existing || pathChanged) {
    await assertNotInsideOtherRepo(projectPath, { allowNested: payload.allow_nested_repo === true });
  }
  // Remembered so workspace prep can tell a confirmed nested project from an old one (v6).
  const allowNestedRepo =
    payload.allow_nested_repo === true || (existing && !pathChanged && existing.allow_nested_repo) ? 1 : 0;

  let teamId =
    payload.team_id !== undefined ? String(payload.team_id || '').trim() : existing?.team_id || '';
  if (teamId && !getTeamById(teamId)) {
    teamId = '';
  }

  if (existing) {
    db.prepare(
      `UPDATE projects SET name = ?, project_path = ?, team_id = ?, use_worktrees = ?, allow_nested_repo = ?, updated_at = ? WHERE id = ?`
    ).run(name, projectPath, teamId, useWorktrees, allowNestedRepo, now, projId);
  } else {
    db.prepare(
      `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, allow_nested_repo, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(projId, name, projectPath, teamId, useWorktrees, allowNestedRepo, now, now);
  }

  const savedProj = getProjectById(projId);
  if (teamId) {
    syncTeamWorkspaceToProject(teamId, savedProj, { resetSessions: pathChanged });
  }
  return withBranch(getProjectById(projId), { refresh: true });
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.pause();
        reject(new HttpError(413, `Request body exceeds ${maxBytes} bytes limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks).toString('utf8');
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/** Names of the top-level config sections whose value differs (names only, never values). */
function changedSections(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter((k) => JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k]));
}

function sendJson(res, status, data) {
  // The request log (see createAppServer) reports this message for a 5xx answer.
  if (status >= 500 && !res.rigErrorMessage) res.rigErrorMessage = String(data?.error || '');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(data));
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/** Content-Type for a static file extension (with leading dot); unknown types are plain text. */
export function contentTypeFor(ext) {
  return MIME_MAP[String(ext || '').toLowerCase()] || 'text/plain; charset=utf-8';
}

const WS_MAX_PAYLOAD_BYTES = 1 << 20; // 1 MiB

export const SHUTDOWN_KILL_WAIT_MS = 3000;

/**
 * Resolves when the process-tree kills started by shutdownAllProcesses() have settled, or after
 * `capMs`, whichever comes first. Never rejects; the cap timer never keeps the process alive.
 */
export function waitForShutdownKills(shutdownResult, capMs = SHUTDOWN_KILL_WAIT_MS) {
  const kills = shutdownResult?.kills;
  if (!kills || typeof kills.then !== 'function') return Promise.resolve();
  let timer;
  const cap = new Promise((resolve) => {
    timer = setTimeout(resolve, capMs);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(kills).catch(() => {}), cap]).finally(() => clearTimeout(timer));
}

/**
 * Builds the process shutdown handler: stop every process tree and wait (capped), close the app
 * (capped), release the instance lock, exit. Runs once. A caller that already stopped and waited
 * (the internal shutdown route) passes `{ stopped }` so the stop and the wait are not repeated.
 */
export function createShutdownHandler({
  shutdownAll,
  waitKills = waitForShutdownKills,
  closeApp = null,
  release = () => {},
  exit = (code) => process.exit(code),
  closeCapMs = 1500,
}) {
  let shuttingDown = false;
  const handleShutdown = async (reason = 'signal', { stopped = null } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!stopped) {
      try {
        await waitKills(shutdownAll({ reason }));
      } catch {}
    }
    if (typeof closeApp === 'function') {
      let timer;
      try {
        await Promise.race([
          closeApp(),
          new Promise((r) => {
            timer = setTimeout(r, closeCapMs);
          }),
        ]);
      } catch {
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      release();
    } catch {}
    exit(0);
  };
  handleShutdown.isShuttingDown = () => shuttingDown;
  return handleShutdown;
}

export function createAppServer({
  port = DEFAULT_PORT,
  token = RIG_BUS_TOKEN,
  ensureSeed = true,
  shutdownSecret = process.env.RIG_SHUTDOWN_SECRET || '',
  onShutdownRequested = null,
} = {}) {
  const pendingWorkspacePreps = new Map();
  let serverClosed = false;

  function scheduleProjectWorkspacePrep(teamId, project) {
    if (serverClosed || !teamId || !project?.id || !project?.project_path) return;
    const team = getTeamById(teamId);
    if (!team) return;
    const nextPath = path.resolve(project.project_path);
    const useWorktrees = project.use_worktrees !== false;
    const scopedTeam = {
      ...team,
      project_path: nextPath,
      use_worktrees: useWorktrees,
      allow_nested_repo: Boolean(project.allow_nested_repo),
    };

    const prev = pendingWorkspacePreps.get(project.id) || Promise.resolve();
    const job = prev
      .catch(() => {})
      .then(async () => {
        if (serverClosed) return;
        const wsResults = await prepareTeamWorkspacesAsync(scopedTeam, team.seats, {
          projectId: project.id,
        });
        if (serverClosed) return;
        for (const w of wsResults) {
          try {
            const updatedSeat = updateSeatState(
              w.seat_id,
              w.error
                ? { project_id: project.id, worktree_path: '', current_action: w.error }
                : { project_id: project.id, worktree_path: w.worktree_path }
            );
            if (updatedSeat) {
              broadcastToClients({
                team_id: teamId,
                project_id: project.id,
                type: 'SEAT_UPDATED',
                payload: updatedSeat,
                timestamp: nowIso(),
              });
            }
          } catch {}
        }
      })
      .catch((err) => {
        console.error('[WORKSPACE PREP ERROR]', err?.message || err);
      })
      .finally(() => {
        if (pendingWorkspacePreps.get(project.id) === job) {
          pendingWorkspacePreps.delete(project.id);
        }
      });

    pendingWorkspacePreps.set(project.id, job);
  }

  function waitForProjectWorkspacePrep(projectId) {
    return pendingWorkspacePreps.get(projectId) || null;
  }

  scheduleProjectPrep = scheduleProjectWorkspacePrep;
  // The team store schedules prep itself after each committed roster write; it must be wired
  // before the default teams are seeded.
  setTeamPrepScheduler(scheduleProjectWorkspacePrep);
  setWorkspacePrepWaiter(waitForProjectWorkspacePrep);
  if (ensureSeed) {
    ensureDefaultTeam();
    try {
      db.prepare(`DELETE FROM activity_logs WHERE event_type = 'STDOUT'`).run();
    } catch {}
  }

  let server;
  const getActualPort = () => {
    const addr = server?.address();
    return typeof addr === 'object' && addr ? addr.port : port;
  };

  let wss;
  function broadcastToClients(msgObj) {
    if (!wss) return;
    const raw = JSON.stringify(msgObj);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(raw);
      }
    }
  }

  // Runs one team-store write. Store errors carrying a known `code` become the HTTP answer
  // (returns null); anything else is rethrown to the generic 500 handler.
  function runStoreWrite(res, teamId, write) {
    try {
      return write();
    } catch (err) {
      const mapped = mapStoreError(err, teamId);
      if (!mapped) throw err;
      sendJson(res, mapped.status, mapped.body);
      return null;
    }
  }

  // After a committed team write (the store already ran stop / cleanup / roster notify / prep):
  // revoke the tokens of seats that left the team and broadcast the full team.
  function afterTeamWrite(team, { prevSeatIds = new Set() } = {}) {
    if (!team?.id) return;
    const nextSeatIds = seatIdsOf(team);
    for (const seatId of prevSeatIds) {
      if (!nextSeatIds.has(seatId)) revokeSeatTokens({ seatId });
    }
    broadcastToClients({
      team_id: team.id,
      project_id: '',
      type: 'TEAM_UPDATED',
      payload: withHalted(getTeamById(team.id) || team),
      timestamp: nowIso(),
    });
  }

  // Last-resort guard: nothing thrown while handling a request may become an unhandled rejection.
  server = http.createServer((req, res) => {
    // G7: set before any branch so every response (errors, 401/403, static, shutdown) carries them.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Every request that ends in a 5xx is written to the event log: method, path (no query),
    // status and the error message.
    res.once('close', () => {
      if (res.statusCode >= 500) {
        logEvent('error', 'http.5xx', {
          method: req.method,
          path: String(req.url || '/').split('?')[0],
          status: res.statusCode,
          error: res.rigErrorMessage || '',
        });
      }
    });
    handleRequest(req, res).catch((err) => {
      const status = err?.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      if (status >= 500) {
        res.rigErrorMessage = err?.message || String(err);
        console.error('[SERVER ERROR]', err);
      }
      try {
        if (!res.headersSent) {
          sendJson(res, status, { error: status >= 500 ? 'Internal server error' : err.message });
        } else {
          res.destroy();
        }
      } catch {}
    });
  });
  // Node closes an idle keep-alive connection after 5 s by default. A client that sends its next
  // request at that moment (Node's fetch does not retry) gets ECONNRESET. Keep idle connections
  // far longer than any client reuses them; the headers timeout must stay above it.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  async function handleRequest(req, res) {
    const actualPort = getActualPort();
    const rawPathname = String(req.url || '/').split('?')[0];
    // Fixed base: the Host header is never used to build the URL (a malformed Host must not throw).
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      throw new HttpError(400, 'Malformed request URL');
    }
    const pathname = url.pathname;

    // Internal loopback shutdown hook used by the native desktop host on exit
    if (req.method === 'POST' && pathname === '/api/internal/shutdown') {
      const expected = String(shutdownSecret || '');
      const provided = String(req.headers['x-rig-shutdown-secret'] || '');
      const ip = String(req.socket?.remoteAddress || '');
      const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
      const expBuf = Buffer.from(expected, 'utf8');
      const provBuf = Buffer.from(provided, 'utf8');
      const secretOk =
        Boolean(expected) &&
        expBuf.length === provBuf.length &&
        crypto.timingSafeEqual(expBuf, provBuf);

      if (!isLoopback || !secretOk) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }

      // Shutdown keeps tasks and questions as they are (S2); it only stops processes and parks seats.
      const stopped = shutdownAllProcesses({ reason: 'internal_shutdown' });
      sendJson(res, 200, { ok: true, ...(stopped && typeof stopped === 'object' ? stopped : {}) });
      if (typeof onShutdownRequested === 'function') {
        // Respond first; exit only after the process-tree kills settled (or the 3 s cap). The result is
        // passed on so the shutdown handler does not stop and wait a second time.
        waitForShutdownKills(stopped).then(() => {
          try {
            onShutdownRequested(stopped && typeof stopped === 'object' ? stopped : { ok: true });
          } catch {}
        });
      }
      return;
    }

    const sec = validateHttpSecurity(req, res, {
      port: actualPort,
      token,
      pathname,
    });
    if (sec.handled) return;

    try {
      // 1. CLI Health & System Info
      if (req.method === 'GET' && pathname === '/api/health') {
        if (!sec.authenticated) {
          sendJson(res, 200, { ok: true });
          return;
        }
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const rawCli = String(url.searchParams.get('cli') || '').trim().toLowerCase();
        const targetCli = ['agy', 'claude', 'codex'].includes(rawCli) ? rawCli : '';
        const appCfg = getAppConfig({ includeSecrets: false });
        const clis = await checkInstalledClisAsync(appCfg, { forceRefresh, targetCli });
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          node: process.version,
          shell: process.env.RIG_DESKTOP === '1' ? 'desktop' : 'web',
          server_url: getServerUrl() || `http://127.0.0.1:${actualPort}`,
          clis,
        });
        return;
      }

      // Diagnostics export: one JSON file in `<data dir>/diagnostics/` the user can send in.
      if (req.method === 'POST' && pathname === '/api/diagnostics/export') {
        const sources = await collectDiagnosticSources({
          db,
          getAppConfig,
          getTeams,
          getProjects,
          // Answered from the health cache (the same call as /api/health without `refresh`).
          getClis: () => checkInstalledClisAsync(getAppConfig({ includeSecrets: false })),
        });
        const written = writeDiagnosticsFile(
          path.join(path.dirname(DB_PATH), DIAGNOSTICS_DIR_NAME),
          buildDiagnostics(sources)
        );
        logEvent('info', 'diagnostics.exported', { path: written.path, bytes: written.bytes });
        sendJson(res, 200, { ok: true, path: written.path, bytes: written.bytes });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/cli/action') {
        const body = await readJsonBody(req);
        const cli = String(body.cli || '').trim().toLowerCase();
        const action = String(body.action || '').trim().toLowerCase();
        if (!['agy', 'claude', 'codex'].includes(cli)) {
          sendJson(res, 400, { ok: false, error: 'Unsupported CLI (allowed: agy, claude, codex)' });
          return;
        }
        if (!['login', 'update'].includes(action)) {
          sendJson(res, 400, { ok: false, error: 'Unsupported action (allowed: login, update)' });
          return;
        }
        const result = launchCliActionInTerminal(cli, action);
        sendJson(res, 200, result);
        return;
      }

      // 1a. Global Configuration API (Providers, Failover, UI Preferences)
      if (req.method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, {
          ok: true,
          config: getAppConfig({ includeSecrets: false }),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const incoming = body.config && typeof body.config === 'object' ? body.config : body;
        const before = getAppConfig({ includeSecrets: false });
        const saved = saveAppConfig(incoming);
        logEvent('info', 'config.saved', { sections: changedSections(before, getAppConfig({ includeSecrets: false })) });
        // A raised limits.max_concurrent_processes starts waiting turns now, not at the next release.
        drainProcessSlotWaiters();
        sendJson(res, 200, {
          ok: true,
          config: saved,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config/test-provider') {
        const body = await readJsonBody(req);
        const provider = String(body.provider || '').toLowerCase();
        const storedCfg = getAppConfig({ includeSecrets: true });

        if (provider === 'ollama') {
          const endpoint = String(
            body.endpoint || storedCfg.providers?.ollama?.endpoint || 'http://127.0.0.1:11434'
          ).replace(/\/+$/, '');
          try {
            const r = await fetch(`${endpoint}/api/tags`, {
              method: 'GET',
              signal: AbortSignal.timeout(6000),
            });
            if (!r.ok) {
              throw new Error(`HTTP ${r.status}`);
            }
            const data = await r.json().catch(() => ({}));
            const models = Array.isArray(data.models)
              ? data.models.map((m) => m.name || m.model).filter(Boolean)
              : [];
            sendJson(res, 200, { ok: true, provider: 'ollama', endpoint, models });
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              error: `Could not reach Ollama server (${endpoint}): ${err.message}`,
            });
          }
          return;
        }

        if (provider === 'nvidia') {
          const savedEndpoint =
            storedCfg.providers?.nvidia?.endpoint || 'https://integrate.api.nvidia.com/v1';
          const endpoint = String(body.endpoint || savedEndpoint).replace(/\/+$/, '');
          const providedKey = body.api_key !== undefined ? String(body.api_key).trim() : '';

          if (!providedKey && !isSafeNvidiaEndpointForStoredKey(endpoint, savedEndpoint)) {
            sendJson(res, 400, {
              ok: false,
              error: 'Endpoint changed: please re-enter your API Token to test a new endpoint.',
            });
            return;
          }

          const rawKey = providedKey || String(storedCfg.providers?.nvidia?.api_key || '').trim();
          if (!rawKey) {
            sendJson(res, 400, {
              ok: false,
              error: 'API Token is required to test NVIDIA NIM (nvapi-...).',
            });
          } else {
            try {
              const r = await fetch(`${endpoint}/models`, {
                method: 'GET',
                headers: {
                  Authorization: `Bearer ${rawKey}`,
                  Accept: 'application/json',
                },
                signal: AbortSignal.timeout(8000),
              });
              const data = await r.json().catch(() => ({}));
              if (!r.ok) {
                const msg = data?.error?.message || data?.detail || `HTTP ${r.status}`;
                throw new Error(msg);
              }
              const models = Array.isArray(data.data)
                ? data.data.map((m) => m.id).filter(Boolean)
                : [];
              sendJson(res, 200, { ok: true, provider: 'nvidia', endpoint, models });
            } catch (err) {
              sendJson(res, 400, {
                ok: false,
                error: `NVIDIA NIM connection error: ${err.message}`,
              });
            }
          }
          return;
        }

        sendJson(res, 400, { ok: false, error: `Unsupported provider: ${provider}` });
        return;
      }

      // 1b. List Available Local Repo Directories
      if (req.method === 'GET' && pathname === '/api/projects') {
        sendJson(res, 200, {
          projects: listAvailableProjectDirs(),
          saved_projects: await withBranches(getProjects()),
        });
        return;
      }

      // 1b-2. Independent Saved Projects CRUD (Teams are preserved independently of Projects)
      if (req.method === 'GET' && pathname === '/api/saved-projects') {
        sendJson(res, 200, { ok: true, projects: await withBranches(getProjects()) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/saved-projects') {
        const body = await readJsonBody(req);
        if (!body.project_path || !String(body.project_path).trim()) {
          sendJson(res, 400, {
            ok: false,
            error: 'Project directory path (project_path) is required.',
            code: 'project_path_required',
          });
          return;
        }
        const project = await createOrUpdateProject(body);
        sendJson(res, 200, { ok: true, project, teams: getTeams().map(withHalted) });
        return;
      }

      if (req.method === 'POST' && /^\/api\/saved-projects\/[^/]+\/activate$/.test(pathname)) {
        const projectId = pathname.split('/')[3];
        const existingProj = getProjectById(projectId);
        if (!existingProj) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        const body = await readJsonBody(req);
        const hasTeamField = Object.prototype.hasOwnProperty.call(body, 'team_id');
        const nextTeamId = hasTeamField
          ? String(body.team_id || '').trim()
          : existingProj.team_id;
        if (nextTeamId && !getTeamById(nextTeamId)) {
          sendJson(res, 404, { error: 'Team not found' });
          return;
        }
        if (nextTeamId !== existingProj.team_id) {
          db.prepare(`UPDATE projects SET team_id = ?, updated_at = ? WHERE id = ?`).run(
            nextTeamId,
            nowIso(),
            projectId
          );
        } else {
          db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(nowIso(), projectId);
        }
        const updatedProj = getProjectById(projectId);
        const syncedTeam = nextTeamId
          ? syncTeamWorkspaceToProject(nextTeamId, updatedProj)
          : null;
        sendJson(res, 200, {
          ok: true,
          project: await withBranch(getProjectById(projectId)),
          team: withHalted(syncedTeam),
        });
        return;
      }

      if (req.method === 'DELETE' && /^\/api\/saved-projects\/[^/]+$/.test(pathname)) {
        const projectId = pathname.split('/')[3];
        const existingProj = getProjectById(projectId);
        if (!existingProj) {
          sendJson(res, 404, { error: 'Project not found' });
          return;
        }
        // Delete ONLY the project and its project-scoped state/logs; the Team (`teams` & `seats`) is 100% preserved
        db.prepare(`DELETE FROM project_seat_states WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM tasks WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM questions WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM messages WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM missions WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM activity_logs WHERE project_id = ?`).run(projectId);
        db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
        sendJson(res, 200, {
          ok: true,
          deleted_project_id: projectId,
          preserved_team_id: existingProj.team_id,
        });
        return;
      }

      // 1c. Built-in Web Folder Explorer API
      if (req.method === 'GET' && pathname === '/api/fs/browse') {
        const targetPath = url.searchParams.get('path') || '';
        sendJson(res, 200, await browseDirectoryAsync(targetPath));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
        const body = await readJsonBody(req);
        const createdPath = createNewFolder(body.parent_path || '', body.name || '');
        sendJson(res, 200, { ok: true, path: createdPath });
        return;
      }

      // 1d. Quick Change Active Team/Project Directory
      if (req.method === 'POST' && /^\/api\/teams\/[^/]+\/project$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        const team = getTeamById(teamId);
        if (!team) {
          sendJson(res, 404, { error: 'Team not found' });
          return;
        }
        const body = await readJsonBody(req);
        // Checked before resolving: path.resolve('') is the server's cwd, never a valid project.
        const rawPath = String(body.project_path ?? '').trim();
        if (!rawPath) {
          sendJson(res, 400, {
            ok: false,
            error: 'A valid project directory path is required.',
            code: 'project_path_required',
          });
          return;
        }
        assertNotUncPath(rawPath);
        const nextPath = path.resolve(rawPath);
        const projectId = String(body.project_id || '');
        const isProjectRoute = Boolean(projectId && getProjectById(projectId));
        // The nested-repository confirmation is stored on a project only; the team-level folder has
        // nowhere to keep it (every worker turn would then fail), so it never accepts the flag.
        await assertNotInsideOtherRepo(
          nextPath,
          isProjectRoute
            ? { allowNested: body.allow_nested_repo === true }
            : { message: TEAM_NESTED_FOLDER_MESSAGE }
        );

        if (isProjectRoute) {
          db.prepare(
            `UPDATE projects SET project_path = ?, allow_nested_repo = ?, updated_at = ? WHERE id = ?`
          ).run(nextPath, body.allow_nested_repo === true ? 1 : 0, nowIso(), projectId);
          const syncedTeam = syncTeamWorkspaceToProject(teamId, getProjectById(projectId), {
            resetSessions: true,
          });
          sendJson(res, 200, {
            ok: true,
            team: withHalted(syncedTeam),
            project: await withBranch(getProjectById(projectId), { refresh: true }),
          });
          return;
        }

        db.prepare(`UPDATE teams SET project_path = ? WHERE id = ?`).run(nextPath, teamId);
        // Worker seats of a worktree team keep their stored path until the prep below replaces it;
        // they must never be pointed at the project directory itself (S6).
        db.prepare(
          `UPDATE seats SET worktree_path = CASE WHEN ? = 1 AND COALESCE(is_lead, 0) = 0 THEN worktree_path ELSE ? END,
             has_session = 0, session_id = '', status = 'IDLE', phase = 'IDLE', current_action = 'Project directory updated (Ready)'
           WHERE team_id = ?`
        ).run(team.use_worktrees ? 1 : 0, nextPath, teamId);

        const updatedTeam = getTeamById(teamId);
        const teamJobKey = `team:${teamId}`;
        const job = prepareTeamWorkspacesAsync(updatedTeam, updatedTeam.seats)
          .then((wsResults) => {
            if (serverClosed) return;
            for (const w of wsResults) {
              try {
                const updatedSeat = updateSeatState(
                  w.seat_id,
                  w.error
                    ? { worktree_path: '', current_action: w.error }
                    : { worktree_path: w.worktree_path }
                );
                if (updatedSeat && w.error) {
                  broadcastToClients({
                    team_id: teamId,
                    project_id: '',
                    type: 'SEAT_UPDATED',
                    payload: updatedSeat,
                    timestamp: nowIso(),
                  });
                }
              } catch {}
            }
          })
          .catch(() => {})
          .finally(() => {
            if (pendingWorkspacePreps.get(teamJobKey) === job) {
              pendingWorkspacePreps.delete(teamJobKey);
            }
          });
        pendingWorkspacePreps.set(teamJobKey, job);
        sendJson(res, 200, { ok: true, team: withHalted(updatedTeam) });
        return;
      }

      // 2. List Teams
      if (req.method === 'GET' && pathname === '/api/teams') {
        sendJson(res, 200, { teams: getTeams().map(withHalted) });
        return;
      }

      // 3. Create or Update Team
      if (req.method === 'POST' && pathname === '/api/teams') {
        const body = await readJsonBody(req);
        if (!body.name || !Array.isArray(body.seats) || body.seats.length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: 'Team name and at least 1 seat are required.',
            code: body.name ? 'seats_required' : 'team_name_required',
          });
          return;
        }
        const expectedVersion = parseExpectedVersion(body.expected_version);
        const teamIdForWrite = String(body.id || '').trim();
        const prevSeatIds = seatIdsOf(teamIdForWrite ? getTeamById(teamIdForWrite) : null);
        const saved = runStoreWrite(res, teamIdForWrite, () => saveTeam(body, { expectedVersion }));
        if (!saved) return;
        const team = withHalted(saved);
        afterTeamWrite(team, { prevSeatIds });
        sendJson(res, 200, withKeptWorktreesBody({ ok: true, team }, await saved.keptWorktrees));
        return;
      }

      // 3-meta. Patch team name / description / permission_mode only (never touches seats)
      const teamMetaMatch = /^\/api\/teams\/([^/]+)$/.exec(pathname);
      if (req.method === 'PATCH' && teamMetaMatch) {
        const teamId = teamMetaMatch[1];
        const body = await readJsonBody(req);
        const expectedVersion = requireExpectedVersion(body.expected_version);
        const meta = {};
        for (const key of ['name', 'description', 'permission_mode']) {
          if (body[key] !== undefined) meta[key] = body[key];
        }
        const result = runStoreWrite(res, teamId, () => patchTeamMeta(teamId, meta, { expectedVersion }));
        if (!result) return;
        const team = withHalted(result.team || result);
        afterTeamWrite(team);
        sendJson(res, 200, { ok: true, team });
        return;
      }

      // 3-seats. Seat-level writes (each bumps the team version)
      const seatCollectionMatch = /^\/api\/teams\/([^/]+)\/seats$/.exec(pathname);
      if (req.method === 'POST' && seatCollectionMatch) {
        const teamId = seatCollectionMatch[1];
        const body = await readJsonBody(req);
        const expectedVersion = requireExpectedVersion(body.expected_version);
        const seatInput = body.seat && typeof body.seat === 'object' ? body.seat : null;
        if (!seatInput) {
          sendJson(res, 400, { ok: false, error: 'seat object is required', code: 'seat_required' });
          return;
        }
        const prevSeatIds = seatIdsOf(getTeamById(teamId));
        const result = runStoreWrite(res, teamId, () => addSeat(teamId, seatInput, { expectedVersion }));
        if (!result) return;
        const team = withHalted(result.team || result);
        const seat =
          result.seat || (team.seats || []).find((s) => !prevSeatIds.has(s.id)) || null;
        afterTeamWrite(team, { prevSeatIds });
        sendJson(res, 201, { ok: true, team, seat });
        return;
      }

      const seatItemMatch = /^\/api\/teams\/([^/]+)\/seats\/([^/]+)$/.exec(pathname);
      if ((req.method === 'PATCH' || req.method === 'DELETE') && seatItemMatch) {
        const teamId = seatItemMatch[1];
        const seatId = seatItemMatch[2];
        const prevSeatIds = seatIdsOf(getTeamById(teamId));
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const expectedVersion = requireExpectedVersion(body.expected_version);
          const { expected_version: _ignored, id: _id, team_id: _teamId, ...patch } = body;
          const result = runStoreWrite(res, teamId, () =>
            patchSeat(teamId, seatId, patch, { expectedVersion })
          );
          if (!result) return;
          const team = withHalted(result.team || result);
          const seat = result.seat || (team.seats || []).find((s) => s.id === seatId) || null;
          afterTeamWrite(team, { prevSeatIds });
          sendJson(res, 200, { ok: true, team, seat });
          return;
        }
        const expectedVersion = requireExpectedVersion(url.searchParams.get('expected_version') ?? undefined);
        const result = runStoreWrite(res, teamId, () => deleteSeat(teamId, seatId, { expectedVersion }));
        if (!result) return;
        const team = withHalted(result.team || result);
        revokeSeatTokens({ seatId });
        afterTeamWrite(team, { prevSeatIds });
        sendJson(res, 200, withKeptWorktreesBody({ ok: true, team }, await result.keptWorktrees));
        return;
      }

      // 3-halt. Pause (hold new turns) / resume (clear paused or stopped, replay held turns FIFO)
      const haltMatch = /^\/api\/teams\/([^/]+)\/(pause|resume)$/.exec(pathname);
      if (req.method === 'POST' && haltMatch) {
        const teamId = haltMatch[1];
        if (!getTeamById(teamId)) {
          sendJson(res, 404, { ok: false, error: 'Team not found', code: 'team_not_found' });
          return;
        }
        await readJsonBody(req);
        const result = haltMatch[2] === 'pause' ? pauseTeam(teamId) : resumeTeam(teamId);
        logEvent('info', `team.${haltMatch[2]}`, { team_id: teamId });
        sendJson(res, 200, { ok: true, team_id: teamId, ...result });
        return;
      }

      // 3a. Stop All Running Agents / Tasks in a Team (optionally scoped to project_id)
      if (req.method === 'POST' && /^\/api\/teams\/[^/]+\/stop$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        if (!getTeamById(teamId)) {
          sendJson(res, 404, { ok: false, error: 'Team not found', code: 'team_not_found' });
          return;
        }
        const projectId = String(body.project_id || '');
        const result = stopTeamProcesses(teamId, projectId);
        logEvent('info', 'team.stop', { team_id: teamId, project_id: projectId });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 3b. Global Emergency Stop All Agents & Tasks across every Team/Project
      if (req.method === 'POST' && pathname === '/api/system/stop-all') {
        const result = stopAllProcesses();
        logEvent('warn', 'system.stop_all', {});
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 4. Delete Team (Independent: detaches from projects without deleting any projects)
      if (req.method === 'DELETE' && /^\/api\/teams\/[^/]+$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        const existingTeam = getTeamById(teamId);
        if (!existingTeam) {
          sendJson(res, 404, { ok: false, error: 'Team not found', code: 'team_not_found' });
          return;
        }
        revokeSeatTokens({ teamId });
        // Every seat of the team, ephemeral ones of every project included (getTeamById only lists
        // the project-less ones); an empty project id stops the seat in every project.
        const allSeatIds = db.prepare(`SELECT id FROM seats WHERE team_id = ?`).all(teamId).map((r) => r.id);
        for (const seatId of allSeatIds) {
          stopSeatProcess(seatId);
        }
        // A worktree with uncommitted work is never force-removed; it is kept and reported.
        // Paths are collected before the rows are deleted; removal runs on the async git runner so
        // a large worktree never blocks the event loop.
        const targets = [];
        const teamProjRows = db.prepare(`SELECT id, project_path FROM projects WHERE team_id = ?`).all(teamId);
        for (const s of existingTeam.seats || []) {
          targets.push({ seatId: s.id, projectPath: existingTeam.project_path, worktreePath: s.worktree_path });
          for (const p of teamProjRows) {
            const pss = db
              .prepare(`SELECT worktree_path FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
              .get(p.id, s.id);
            targets.push({ seatId: s.id, projectPath: p.project_path, worktreePath: pss?.worktree_path });
          }
        }
        db.prepare(`UPDATE projects SET team_id = '' WHERE team_id = ?`).run(teamId);
        db.prepare(`DELETE FROM teams WHERE id = ?`).run(teamId);
        clearTeamHalt(teamId);
        const kept = [];
        const done = new Set();
        for (const { seatId, projectPath, worktreePath } of targets) {
          if (!worktreePath || done.has(worktreePath)) continue;
          done.add(worktreePath);
          const result = await cleanupSeatWorktreeAsync(projectPath, worktreePath, { force: false });
          if (isKeptWorktree(result)) {
            kept.push({ seat_id: seatId, worktree_path: worktreePath, reason: result.reason });
          }
        }
        sendJson(res, 200, withKeptWorktreesBody({ ok: true }, kept));
        return;
      }

      // 5. Get Full Team State Snapshot (project-scoped)
      if (req.method === 'GET' && /^\/api\/teams\/[^/]+\/state$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        let projectId = url.searchParams.get('project_id') || '';
        if (!projectId) {
          const linkedProj = db
            .prepare(`SELECT id FROM projects WHERE team_id = ? ORDER BY updated_at DESC LIMIT 1`)
            .get(teamId);
          projectId = linkedProj?.id || '';
        }
        const team = getTeamById(teamId, projectId);
        if (!team) {
          sendJson(res, 404, { error: 'Team not found' });
          return;
        }
        const seatsWithGit = await Promise.all(
          team.seats.map(async (s) => ({
            ...s,
            git_changes: await getGitStatusSummaryAsync(s.worktree_path),
          }))
        );
        sendJson(res, 200, {
          project_id: projectId,
          team: withHalted({ ...team, seats: seatsWithGit }, projectId),
          tasks: getTeamTasks(teamId, projectId),
          questions: getTeamQuestions(teamId, projectId),
          messages: getTeamMessages(teamId, STATE_ROUTE_ROW_LIMIT, projectId),
          activity_logs: getTeamActivityLogs(teamId, null, STATE_ROUTE_ROW_LIMIT, projectId),
          mission: getCurrentMission(teamId, projectId),
          missions: getTeamMissions(teamId, projectId),
        });
        return;
      }

      // 6. Send User Message / Goal to Team Manager (or specific seat)
      if (req.method === 'POST' && /^\/api\/teams\/[^/]+\/chat$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const projectId = String(body.project_id || '');
        const team = getTeamById(teamId, projectId);
        if (!team) {
          sendJson(res, 404, { error: 'Team not found' });
          return;
        }
        const text = (body.message || '').trim();
        if (!text) {
          sendJson(res, 400, { error: 'Message cannot be empty' });
          return;
        }

        const seats = getTeamSeats(teamId, projectId);
        const targetSeat =
          (body.target_seat_id && seats.find((s) => s.id === body.target_seat_id)) ||
          seats.find((s) => s.is_lead) ||
          seats[0];

        // An answer clears `stopped` but not `paused`: while paused the lead turn the answer starts
        // is parked like any other turn, and the reply says so (202 held), as in the normal branch.
        const answerEscalation = async (questionId) => {
          const updated = await handleUserQuestionAnswer(questionId, text);
          const heldAnswer = isTeamPaused(teamId);
          const { delivered_to_seat_id: deliveredTo, ...question } = updated;
          sendJson(res, heldAnswer ? 202 : 200, {
            ok: true,
            ...(heldAnswer ? { held: true } : {}),
            routed_to_escalation: questionId,
            question,
            target_seat: targetSeat,
            // The seat the answer was delivered to: the asker (ask-user / escalated agent question)
            // or the lead (its own question, loop breaker). target_seat stays the chat target.
            delivered_to: deliveredTo || '',
          });
        };
        // A chat message is taken as the answer when exactly one escalated question is open: to the
        // lead, any open one (the answer still reaches the seat that asked); to another seat, one
        // that seat asked itself. Otherwise the message is a normal chat turn.
        const openEscalated = getTeamQuestions(teamId, projectId).filter(
          (q) => q.status === 'ESCALATED_TO_USER' && (targetSeat.is_lead || q.from_seat_id === targetSeat.id)
        );
        if (openEscalated.length === 1 && !targetSeat.is_lead) {
          await answerEscalation(openEscalated[0].id);
          return;
        }
        if (openEscalated.length === 1 && targetSeat.is_lead) {
          await answerEscalation(openEscalated[0].id);
          return;
        }
        if (openEscalated.length > 1 && targetSeat.is_lead) {
          const matched = openEscalated.find((eq) => text.includes(eq.id));
          if (matched) {
            await answerEscalation(matched.id);
            return;
          }
        }

        // With no ACTIVE mission for this team + project the message starts one (it is the goal);
        // otherwise it is a follow-up of the ACTIVE mission.
        const { message: userMsg } = recordUserChatMessage(teamId, projectId, text, () =>
          insertMessage({
            team_id: teamId,
            project_id: projectId,
            sender_type: 'USER',
            recipient_type: 'SEAT',
            recipient_seat_id: targetSeat.id,
            message_type: 'CHAT',
            content: text,
          })
        );

        broadcastToClients({
          team_id: teamId,
          project_id: projectId,
          type: 'NEW_MESSAGE',
          payload: userMsg,
          timestamp: nowIso(),
        });

        // A user turn clears `stopped`; while `paused` the runtime parks it until /resume.
        const held = isTeamPaused(teamId);
        enqueueSeatTurn(targetSeat.id, text, {
          projectId,
          directUserChat: true,
          userInitiated: true,
          actionLabel: targetSeat.is_lead
            ? 'Analyzing user goal and delegating tasks'
            : 'Processing direct user instruction',
        });

        if (held) {
          sendJson(res, 202, { ok: true, held: true, message: userMsg, target_seat: targetSeat });
          return;
        }
        sendJson(res, 200, { ok: true, message: userMsg, target_seat: targetSeat });
        return;
      }

      // 7. Answer an Escalated Question from User
      if (req.method === 'POST' && /^\/api\/questions\/[^/]+\/answer$/.test(pathname)) {
        const questionId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        if (!body.answer || !String(body.answer).trim()) {
          sendJson(res, 400, { error: 'Answer cannot be empty' });
          return;
        }
        const { delivered_to_seat_id: deliveredTo, ...updated } = await handleUserQuestionAnswer(
          questionId,
          String(body.answer).trim()
        );
        // Like /chat: while the team is paused the turn the answer starts is parked (202 held).
        const heldAnswer = isTeamPaused(updated.team_id);
        sendJson(res, heldAnswer ? 202 : 200, {
          ok: true,
          ...(heldAnswer ? { held: true } : {}),
          question: updated,
          delivered_to: deliveredTo || '',
        });
        return;
      }

      // 8. Stop Running Seat Process
      if (req.method === 'POST' && /^\/api\/seats\/[^/]+\/stop$/.test(pathname)) {
        const seatId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const projectId = String(body.project_id || '');
        const stopped = stopSeatProcess(seatId, projectId);
        logEvent('info', 'seat.stop', { seat_id: seatId, project_id: projectId, stopped: Boolean(stopped) });
        sendJson(res, 200, { ok: true, stopped });
        return;
      }

      // 9. Reset Seat CLI Session
      if (req.method === 'POST' && /^\/api\/seats\/[^/]+\/reset-session$/.test(pathname)) {
        const seatId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const projectId = String(body.project_id || '');
        stopSeatProcess(seatId, projectId);
        const updated = updateSeatState(seatId, {
          project_id: projectId,
          status: 'IDLE',
          phase: 'IDLE',
          current_action: 'Session reset (Ready)',
          has_session: false,
          session_id: '',
        });
        sendJson(res, 200, { ok: true, seat: updated });
        return;
      }

      // 10. Internal Team-Bus Endpoint (used by MCP & rig-bus.mjs)
      if (req.method === 'POST' && pathname === '/api/bus') {
        const body = await readJsonBody(req);
        try {
          const result = await processBusCommand(body, { principal: sec.principal });
          sendJson(res, 200, result);
        } catch (busErr) {
          const status = busErr.statusCode || 400;
          sendJson(res, status, {
            ok: false,
            error: busErr.message,
            ...(busErr.code ? { code: busErr.code } : {}),
          });
        }
        return;
      }

      // Exact routes only: an /api path no branch above matched never falls through to static files.
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: 'Not found', code: 'not_found' });
        return;
      }

      // Static Files (Web Dashboard) — safe canonical containment on raw request path
      const resolvedPath = safeStaticPath(PUBLIC_DIR, rawPathname);
      if (!resolvedPath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      // The dashboard page: launch-key exchange, then only with a valid session cookie. Compared
      // case-insensitively because Windows paths are (`/Index.html` is the same file).
      if (resolvedPath.toLowerCase() === INDEX_HTML_PATH.toLowerCase()) {
        if (url.searchParams.has('k')) {
          if (!launchKeyMatches(url.searchParams.get('k'))) {
            sendLockedPage(res, 403);
            return;
          }
          res.writeHead(302, {
            Location: '/',
            'Set-Cookie': sessionCookieHeader(createSession()),
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        if (!hasValidSession(req)) {
          sendLockedPage(res, 401);
          return;
        }
        res.writeHead(200, htmlHeaders());
        res.end(fs.readFileSync(INDEX_HTML_PATH, 'utf8'));
        return;
      }

      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const ext = path.extname(resolvedPath).toLowerCase();
        res.writeHead(200, {
          'Content-Type': contentTypeFor(ext),
          'Cache-Control': 'no-store',
          ...(ext === '.html' ? { 'Content-Security-Policy': CONTENT_SECURITY_POLICY } : {}),
        });
        const stream = fs.createReadStream(resolvedPath);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
          }
          res.destroy();
        });
        stream.pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) {
        res.rigErrorMessage = err?.message || String(err);
        console.error('[SERVER ERROR]', err);
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (status === 413) {
        res.setHeader('Connection', 'close');
      }
      sendJson(
        res,
        status,
        status < 500 && typeof err.code === 'string'
          ? { ok: false, error: err.message, code: err.code }
          : { error: err.message }
      );
      if (status === 413) {
        res.once('finish', () => {
          try {
            req.destroy();
          } catch {}
        });
      }
    }
  }

  // WebSocket Server for Live Dashboard Updates (Origin + Token validated)
  wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    verifyClient: (info, cb) => {
      cb(validateWsUpgrade(info, { port: getActualPort(), token }));
    },
  });
  // ws re-emits HTTP server errors (e.g. EADDRINUSE) on wss; an unhandled 'error' would throw.
  wss.on('error', (err) => {
    console.error('[WS SERVER ERROR]', err?.message || err);
  });
  wss.on('connection', (ws) => {
    ws.on('error', (err) => {
      console.error('[WS CLIENT ERROR]', err?.message || err);
    });
  });

  setBroadcaster(broadcastToClients);
  // Missions left ACTIVE by a previous run (seats were reset when db.mjs loaded): same idle rule.
  try {
    reconcileMissionsAtStart();
  } catch (err) {
    console.error('[missions] start reconciliation failed:', err?.message || err);
  }

  return {
    server,
    wss,
    token,
    getPort: getActualPort,
    // Resolves with the bound port; rejects on a listen error (EADDRINUSE etc.). May be called
    // again after a rejection, e.g. start(0) to fall back to a free port.
    start: (listenPort = port) =>
      new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const actualPort = getActualPort();
          setServerUrl(`http://127.0.0.1:${actualPort}`);
          let defaultMode = 'bypass';
          try {
            defaultMode = getAppConfig({ includeSecrets: false }).security?.permission_mode || 'bypass';
          } catch {}
          logEvent('info', 'server.start', {
            version: readAppVersion(),
            port: actualPort,
            db_path: DB_PATH,
            permission_mode_default: defaultMode,
            shell: process.env.RIG_DESKTOP === '1' ? 'desktop' : 'web',
          });
          // Warm the CLI health cache (the probes take seconds) so the first page load is answered
          // from cache. Skipped where probes are switched off (tests).
          if (process.env.RIG_SKIP_CLI_PROBES !== '1' && !process.env.NODE_TEST_CONTEXT) {
            checkInstalledClisAsync().catch(() => {});
          }
          resolve(actualPort);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, '127.0.0.1');
      }),
    close: async () => {
      serverClosed = true;
      logEvent('info', 'server.stop', { port: getActualPort() });
      // Nothing may keep publishing the URL of a server that no longer listens.
      setServerUrl('');
      await Promise.allSettled([...pendingWorkspacePreps.values()]);
      await new Promise((resolve) => {
        for (const client of wss.clients) {
          try {
            client.terminate();
          } catch {}
        }
        wss.close(() => {
          server.close(() => {
            pruneActivityLogs();
            checkpointWal();
            resolve();
          });
        });
      });
    },
  };
}

const isMainEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  process.on('unhandledRejection', (err) => {
    console.error('[UNHANDLED REJECTION]', err);
  });

  if (dbOwnedByOtherInstance) {
    console.error(
      `[WIN-AGENT-RIG] The database ${DB_PATH} is already in use by another Win-Agent-Rig process ` +
        `(pid ${dbOwnedByOtherInstance.pid}). Close that instance first, or set RIG_DB_PATH to a different file.`
    );
    process.exit(3);
  }
  let instanceLock = null;
  try {
    instanceLock = acquireInstanceLock(DB_PATH);
  } catch (err) {
    console.error(
      `[WIN-AGENT-RIG] Could not take the instance lock for ${DB_PATH}` +
        (err?.pid ? ` (held by pid ${err.pid})` : '') +
        `: ${err?.message || err}`
    );
    process.exit(3);
  }
  const releaseInstanceLock = () => {
    try {
      instanceLock?.release();
    } catch {}
  };

  let app = null;

  const handleShutdown = createShutdownHandler({
    shutdownAll: (opts) => shutdownAllProcesses(opts),
    closeApp: () => (app ? app.close() : undefined),
    release: releaseInstanceLock,
    exit: (code) => process.exit(code),
  });

  app = createAppServer({
    port: DEFAULT_PORT,
    token: RIG_BUS_TOKEN,
    // The route already stopped every process and waited for the kills: do not do it twice.
    onShutdownRequested: (stopped) => {
      handleShutdown('internal_shutdown', { stopped });
    },
  });

  // With no explicit PORT, a busy default port falls back once to a free port; otherwise exit 2.
  const startServer = async () => {
    try {
      return await app.start();
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && !process.env.PORT) {
        console.warn(`[WIN-AGENT-RIG] Port ${DEFAULT_PORT} is in use; retrying on a free port.`);
        return app.start(0);
      }
      throw err;
    }
  };

  startServer().then((listeningPort) => {
    // The launch URL carries the launch key. The desktop shell already has it and sends this output
    // to a log file, so in desktop mode only the bare origin is printed.
    const launchUrl = getLaunchUrl(listeningPort);
    const isDesktop = process.env.RIG_DESKTOP === '1';
    const dashUrl = isDesktop ? `http://127.0.0.1:${listeningPort}/` : launchUrl;
    console.log(`\n=============================================================`);
    console.log(`🚀 Win-Agent-Rig (Native Windows Multi-CLI Orchestrator)`);
    console.log(`🖥️  Local Web Dashboard : ${dashUrl}`);
    console.log(`📡 Team-Bus API & WS   : ws://localhost:${listeningPort}/ws`);
    console.log(`=============================================================\n`);
  }, (err) => {
    const target = err?.port !== undefined ? `127.0.0.1:${err.port}` : `port ${DEFAULT_PORT}`;
    console.error(
      `[WIN-AGENT-RIG] Could not start the server on ${target}: ${err?.code || ''} ${err?.message || err}`.trim()
    );
    releaseInstanceLock();
    process.exit(2);
  });

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGBREAK', () => handleShutdown('SIGBREAK'));
  process.on('SIGHUP', () => handleShutdown('SIGHUP'));
  process.on('exit', () => {
    // handleShutdown already stopped everything; only an unplanned exit still needs it here.
    if (!handleShutdown.isShuttingDown()) {
      try {
        // No further event-loop turn runs in an exit handler: kill every tree synchronously.
        shutdownAllProcesses({ reason: 'exit', sync: true });
      } catch {}
    }
    releaseInstanceLock();
  });

  const parentPid = Number(process.env.RIG_PARENT_PID || 0);
  if (Number.isInteger(parentPid) && parentPid > 0) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (err) {
        if (err?.code === 'ESRCH') {
          clearInterval(watchdog);
          handleShutdown('parent_exit');
        }
      }
    }, 1500);
    watchdog.unref();
  }
}
