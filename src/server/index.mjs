import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  db,
  uid,
  nowIso,
  SUPPORTED_PROVIDERS,
  defaultModelForCli,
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
  checkInstalledClisAsync,
  launchCliActionInTerminal,
  prepareTeamWorkspacesAsync,
  cleanupSeatWorktree,
  getGitStatusSummaryAsync,
  listAvailableProjectDirs,
  browseDirectoryAsync,
  createNewFolder,
} from './workspace.mjs';
import {
  setBroadcaster,
  setBusToken,
  setWorkspacePrepWaiter,
  enqueueSeatTurn,
  stopSeatProcess,
  stopTeamProcesses,
  stopAllProcesses,
  notifyTeamRosterChanged,
  shutdownAllProcesses,
  processBusCommand,
  handleUserQuestionAnswer,
} from './orchestrator.mjs';
import { setServerUrl } from './runtime.mjs';
import { DEFAULT_TEAM_TEMPLATES } from './default-teams.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DEFAULT_PORT = Number(process.env.PORT || 4321);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

let scheduleProjectPrep = () => {};

// Seed the default engineering squad templates if database has no teams yet
function ensureDefaultTeam() {
  const existingTeams = getTeams();
  if (existingTeams.length > 0) return;

  for (const tpl of DEFAULT_TEAM_TEMPLATES) {
    createOrUpdateTeam({
      id: tpl.id,
      name: tpl.name,
      description: tpl.description,
      project_path: '',
      use_worktrees: tpl.use_worktrees !== false,
      seats: tpl.seats,
    });
  }
}

function createOrUpdateTeam(payload) {
  let teamId = uid('team');
  if (payload.id !== undefined && String(payload.id).trim() !== '') {
    try {
      teamId = assertSafeId(payload.id, 'team_id');
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  }
  const now = nowIso();
  const existing = getTeamById(teamId);

  const projectPath = payload.project_path
    ? path.resolve(payload.project_path)
    : existing?.project_path || '';
  const useWorktrees =
    payload.use_worktrees !== undefined
      ? payload.use_worktrees !== false
        ? 1
        : 0
      : existing
      ? existing.use_worktrees
        ? 1
        : 0
      : 1;
  const description =
    payload.description !== undefined ? String(payload.description) : existing?.description || '';

  if (existing) {
    db.prepare(
      `UPDATE teams SET name = ?, description = ?, project_path = ?, use_worktrees = ? WHERE id = ?`
    ).run(payload.name, description, projectPath, useWorktrees, teamId);
  } else {
    db.prepare(
      `INSERT INTO teams (id, name, description, project_path, lead_seat_id, use_worktrees, created_at)
       VALUES (?, ?, ?, ?, '', ?, ?)`
    ).run(teamId, payload.name, description, projectPath, useWorktrees, now);
  }

  let leadSeatId = '';
  const rawSeats = Array.isArray(payload.seats) ? payload.seats : [];

  // Ensure exactly one lead seat is marked
  const hasLead = rawSeats.some((s) => Boolean(s.is_lead));
  if (!hasLead && rawSeats.length > 0) {
    rawSeats[0].is_lead = true;
  }

  const existingSeats = (existing ? existing.seats || [] : []).filter((s) => !s.is_ephemeral);
  const existingSeatMap = new Map(existingSeats.map((s) => [s.id, s]));
  const keptSeatIds = new Set();
  const addedSeats = [];
  const removedSeats = [];

  for (const s of rawSeats) {
    let seatId = uid('seat');
    if (s.id !== undefined && String(s.id).trim() !== '') {
      try {
        seatId = assertSafeId(s.id, 'seat_id');
      } catch (err) {
        throw new HttpError(400, err.message);
      }
    }
    keptSeatIds.add(seatId);
    const isLead = s.is_lead ? 1 : 0;
    if (isLead && !leadSeatId) {
      leadSeatId = seatId;
    }
    const validCli = SUPPORTED_PROVIDERS.includes(s.cli) ? s.cli : 'agy';
    const nextModel = s.model || defaultModelForCli(validCli);

    if (existingSeatMap.has(seatId)) {
      const prevSeat = existingSeatMap.get(seatId);
      const nextSystemPrompt =
        s.system_prompt !== undefined ? String(s.system_prompt) : prevSeat.system_prompt || '';
      db.prepare(
        `UPDATE seats SET name = ?, role = ?, cli = ?, model = ?, is_lead = ?, system_prompt = ?, updated_at = ? WHERE id = ? AND team_id = ?`
      ).run(
        s.name || 'Specialist Agent',
        s.role || 'Software Engineer',
        validCli,
        nextModel,
        isLead,
        nextSystemPrompt,
        now,
        seatId,
        teamId
      );
    } else {
      const insertName = s.name || 'Specialist Agent';
      const insertRole = s.role || 'Software Engineer';
      db.prepare(
        `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase, current_action, system_prompt, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'IDLE', 'IDLE', 'Ready (Idle)', ?, ?)`
      ).run(
        seatId,
        teamId,
        insertName,
        insertRole,
        validCli,
        nextModel,
        isLead,
        projectPath,
        s.system_prompt || '',
        now
      );
      if (existing) {
        addedSeats.push({
          id: seatId,
          name: insertName,
          role: insertRole,
          cli: validCli,
          model: nextModel,
          is_lead: Boolean(isLead),
        });
      }
    }
  }

  // Only remove persistent seats that the user explicitly deleted from this team (and prune their worktrees)
  const teamProjRows = db.prepare(`SELECT id, project_path FROM projects WHERE team_id = ?`).all(teamId);
  for (const oldSeat of existingSeats) {
    if (!oldSeat.is_ephemeral && !keptSeatIds.has(oldSeat.id)) {
      stopSeatProcess(oldSeat.id);
      if (oldSeat.worktree_path) {
        cleanupSeatWorktree(projectPath, oldSeat.worktree_path);
      }
      for (const p of teamProjRows) {
        const pss = db
          .prepare(`SELECT worktree_path FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
          .get(p.id, oldSeat.id);
        if (pss?.worktree_path) {
          cleanupSeatWorktree(p.project_path, pss.worktree_path);
        }
      }
      db.prepare(`DELETE FROM seats WHERE id = ? AND team_id = ?`).run(oldSeat.id, teamId);
      removedSeats.push(oldSeat);
    }
  }

  db.prepare(`UPDATE teams SET lead_seat_id = ? WHERE id = ?`).run(leadSeatId, teamId);

  // Sync only projects that are already explicitly assigned to this independent team
  const assignedProjects = db
    .prepare(`SELECT id, project_path, use_worktrees FROM projects WHERE team_id = ?`)
    .all(teamId);
  for (const p of assignedProjects) {
    ensureProjectSeatStates(p.id, teamId, p.project_path);
    scheduleProjectPrep(teamId, {
      ...p,
      use_worktrees: Boolean(p.use_worktrees),
    });
  }

  const updatedTeam = getTeamById(teamId);
  if (existing && (addedSeats.length > 0 || removedSeats.length > 0)) {
    notifyTeamRosterChanged({ teamId, addedSeats, removedSeats });
  }
  return updatedTeam;
}

function syncTeamWorkspaceToProject(teamId, project, { resetSessions = false, token = RIG_BUS_TOKEN } = {}) {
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

  scheduleProjectPrep(teamId, project, { resetSessions: false, token });
  return getTeamById(teamId, project.id);
}

function createOrUpdateProject(payload) {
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
  const projectPath = path.resolve(payload.project_path || existing?.project_path || './workspace-demo');
  const name = String(payload.name || existing?.name || path.basename(projectPath) || 'New Project').trim();
  const useWorktrees = payload.use_worktrees !== false ? 1 : 0;
  const pathChanged = existing ? path.resolve(existing.project_path || '') !== projectPath : false;

  let teamId =
    payload.team_id !== undefined ? String(payload.team_id || '').trim() : existing?.team_id || '';
  if (teamId && !getTeamById(teamId)) {
    teamId = '';
  }

  if (existing) {
    db.prepare(
      `UPDATE projects SET name = ?, project_path = ?, team_id = ?, use_worktrees = ?, updated_at = ? WHERE id = ?`
    ).run(name, projectPath, teamId, useWorktrees, now, projId);
  } else {
    db.prepare(
      `INSERT INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(projId, name, projectPath, teamId, useWorktrees, now, now);
  }

  const savedProj = getProjectById(projId);
  if (teamId) {
    syncTeamWorkspaceToProject(teamId, savedProj, { resetSessions: pathChanged });
  }
  return getProjectById(projId);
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

function sendJson(res, status, data) {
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

export function createAppServer({
  port = DEFAULT_PORT,
  token = RIG_BUS_TOKEN,
  ensureSeed = true,
  shutdownSecret = process.env.RIG_SHUTDOWN_SECRET || '',
  onShutdownRequested = null,
} = {}) {
  const pendingWorkspacePreps = new Map();
  let serverClosed = false;

  function scheduleProjectWorkspacePrep(teamId, project, { token: tok = token } = {}) {
    if (serverClosed || !teamId || !project?.id || !project?.project_path) return;
    const team = getTeamById(teamId);
    if (!team) return;
    const nextPath = path.resolve(project.project_path);
    const useWorktrees = project.use_worktrees !== false;
    const scopedTeam = {
      ...team,
      project_path: nextPath,
      use_worktrees: useWorktrees,
    };

    const prev = pendingWorkspacePreps.get(project.id) || Promise.resolve();
    const job = prev
      .catch(() => {})
      .then(async () => {
        if (serverClosed) return;
        const wsResults = await prepareTeamWorkspacesAsync(scopedTeam, team.seats, {
          projectId: project.id,
          token: tok,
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
  setWorkspacePrepWaiter(waitForProjectWorkspacePrep);
  setBusToken(token);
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

  // Last-resort guard: nothing thrown while handling a request may become an unhandled rejection.
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      const status = err?.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      if (status >= 500) {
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
        // Respond first; exit only after the process-tree kills settled (or the 3 s cap).
        waitForShutdownKills(stopped).then(() => {
          try {
            onShutdownRequested();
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
          clis,
        });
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
        const saved = saveAppConfig(incoming);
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
          saved_projects: getProjects(),
        });
        return;
      }

      // 1b-2. Independent Saved Projects CRUD (Teams are preserved independently of Projects)
      if (req.method === 'GET' && pathname === '/api/saved-projects') {
        sendJson(res, 200, { ok: true, projects: getProjects() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/saved-projects') {
        const body = await readJsonBody(req);
        if (!body.project_path || !String(body.project_path).trim()) {
          sendJson(res, 400, { error: 'Project directory path (project_path) is required.' });
          return;
        }
        const project = createOrUpdateProject(body);
        sendJson(res, 200, { ok: true, project, teams: getTeams() });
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
          ? syncTeamWorkspaceToProject(nextTeamId, updatedProj, { token })
          : null;
        sendJson(res, 200, {
          ok: true,
          project: getProjectById(projectId),
          team: syncedTeam,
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
        const nextPath = path.resolve((body.project_path || '').trim());
        if (!nextPath) {
          sendJson(res, 400, { error: 'A valid project directory path is required.' });
          return;
        }

        const projectId = String(body.project_id || '');
        if (projectId && getProjectById(projectId)) {
          db.prepare(`UPDATE projects SET project_path = ?, updated_at = ? WHERE id = ?`).run(
            nextPath,
            nowIso(),
            projectId
          );
          const syncedTeam = syncTeamWorkspaceToProject(teamId, getProjectById(projectId), {
            resetSessions: true,
            token,
          });
          sendJson(res, 200, { ok: true, team: syncedTeam, project: getProjectById(projectId) });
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
        const job = prepareTeamWorkspacesAsync(updatedTeam, updatedTeam.seats, { token })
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
        sendJson(res, 200, { ok: true, team: updatedTeam });
        return;
      }

      // 2. List Teams
      if (req.method === 'GET' && pathname === '/api/teams') {
        sendJson(res, 200, { teams: getTeams() });
        return;
      }

      // 3. Create or Update Team
      if (req.method === 'POST' && pathname === '/api/teams') {
        const body = await readJsonBody(req);
        if (!body.name || !Array.isArray(body.seats) || body.seats.length === 0) {
          sendJson(res, 400, { error: 'Team name and at least 1 seat are required.' });
          return;
        }
        const team = createOrUpdateTeam(body);
        broadcastToClients({
          team_id: team.id,
          project_id: '',
          type: 'TEAM_UPDATED',
          payload: team,
          timestamp: nowIso(),
        });
        sendJson(res, 200, { ok: true, team });
        return;
      }

      // 3a. Stop All Running Agents / Tasks in a Team (optionally scoped to project_id)
      if (req.method === 'POST' && /^\/api\/teams\/[^/]+\/stop$/.test(pathname)) {
        const teamId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const projectId = String(body.project_id || '');
        const result = stopTeamProcesses(teamId, projectId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 3b. Global Emergency Stop All Agents & Tasks across every Team/Project
      if (req.method === 'POST' && pathname === '/api/system/stop-all') {
        const result = stopAllProcesses();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      // 4. Delete Team (Independent: detaches from projects without deleting any projects)
      if (req.method === 'DELETE' && pathname.startsWith('/api/teams/')) {
        const teamId = pathname.split('/')[3];
        const existingTeam = getTeamById(teamId);
        if (existingTeam) {
          const teamProjRows = db.prepare(`SELECT id, project_path FROM projects WHERE team_id = ?`).all(teamId);
          for (const s of existingTeam.seats || []) {
            stopSeatProcess(s.id);
            if (s.worktree_path) {
              cleanupSeatWorktree(existingTeam.project_path, s.worktree_path);
            }
            for (const p of teamProjRows) {
              const pss = db
                .prepare(`SELECT worktree_path FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
                .get(p.id, s.id);
              if (pss?.worktree_path) {
                cleanupSeatWorktree(p.project_path, pss.worktree_path);
              }
            }
          }
        }
        db.prepare(`UPDATE projects SET team_id = '' WHERE team_id = ?`).run(teamId);
        db.prepare(`DELETE FROM teams WHERE id = ?`).run(teamId);
        sendJson(res, 200, { ok: true });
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
          team: { ...team, seats: seatsWithGit },
          tasks: getTeamTasks(teamId, projectId),
          questions: getTeamQuestions(teamId, projectId),
          messages: getTeamMessages(teamId, 200, projectId),
          activity_logs: getTeamActivityLogs(teamId, null, 300, projectId),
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

        const openEscalated = getTeamQuestions(teamId, projectId).filter(
          (q) => q.status === 'ESCALATED_TO_USER'
        );
        if (openEscalated.length === 1 && targetSeat.is_lead) {
          const updated = await handleUserQuestionAnswer(openEscalated[0].id, text);
          sendJson(res, 200, {
            ok: true,
            routed_to_escalation: openEscalated[0].id,
            question: updated,
            target_seat: targetSeat,
          });
          return;
        }
        if (openEscalated.length > 1 && targetSeat.is_lead) {
          const matched = openEscalated.find((eq) => text.includes(eq.id));
          if (matched) {
            const updated = await handleUserQuestionAnswer(matched.id, text);
            sendJson(res, 200, {
              ok: true,
              routed_to_escalation: matched.id,
              question: updated,
              target_seat: targetSeat,
            });
            return;
          }
        }

        const userMsg = insertMessage({
          team_id: teamId,
          project_id: projectId,
          sender_type: 'USER',
          recipient_type: 'SEAT',
          recipient_seat_id: targetSeat.id,
          message_type: 'CHAT',
          content: text,
        });

        broadcastToClients({
          team_id: teamId,
          project_id: projectId,
          type: 'NEW_MESSAGE',
          payload: userMsg,
          timestamp: nowIso(),
        });

        enqueueSeatTurn(targetSeat.id, text, {
          projectId,
          busToken: token,
          directUserChat: true,
          actionLabel: targetSeat.is_lead
            ? 'Analyzing user goal and delegating tasks'
            : 'Processing direct user instruction',
        });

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
        const updated = await handleUserQuestionAnswer(questionId, String(body.answer).trim());
        sendJson(res, 200, { ok: true, question: updated });
        return;
      }

      // 8. Stop Running Seat Process
      if (req.method === 'POST' && /^\/api\/seats\/[^/]+\/stop$/.test(pathname)) {
        const seatId = pathname.split('/')[3];
        const body = await readJsonBody(req);
        const projectId = String(body.project_id || '');
        const stopped = stopSeatProcess(seatId, projectId);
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
          const result = await processBusCommand(body);
          sendJson(res, 200, result);
        } catch (busErr) {
          const code = busErr.statusCode || 400;
          sendJson(res, code, { ok: false, error: busErr.message });
        }
        return;
      }

      // Static Files (Web Dashboard) — safe canonical containment on raw request path
      const resolvedPath = safeStaticPath(PUBLIC_DIR, rawPathname);
      if (!resolvedPath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const ext = path.extname(resolvedPath).toLowerCase();
        if (resolvedPath === path.join(PUBLIC_DIR, 'index.html')) {
          const html = fs.readFileSync(resolvedPath, 'utf8').replace(
            /<meta\s+name=["']rig-token["']\s+content=["'][^"']*["']\s*\/?>/i,
            `<meta name="rig-token" content="${token}" />`
          );
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return;
        }

        res.writeHead(200, {
          'Content-Type': contentTypeFor(ext),
          'Cache-Control': 'no-store',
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
        console.error('[SERVER ERROR]', err);
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (status === 413) {
        res.setHeader('Connection', 'close');
      }
      sendJson(res, status, { error: err.message });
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
          resolve(actualPort);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, '127.0.0.1');
      }),
    close: async () => {
      serverClosed = true;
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

  const shouldOpenBrowser = process.argv.includes('--open');
  let shuttingDown = false;
  let app = null;

  const handleShutdown = async (reason = 'signal') => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await waitForShutdownKills(shutdownAllProcesses({ reason }));
    } catch {}
    if (app) {
      try {
        await Promise.race([app.close(), new Promise((r) => setTimeout(r, 1500))]);
      } catch {}
    }
    releaseInstanceLock();
    process.exit(0);
  };

  app = createAppServer({
    port: DEFAULT_PORT,
    token: RIG_BUS_TOKEN,
    onShutdownRequested: () => {
      handleShutdown('internal_shutdown');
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
    const dashUrl = `http://localhost:${listeningPort}`;
    console.log(`\n=============================================================`);
    console.log(`🚀 Win-Agent-Rig (Native Windows Multi-CLI Orchestrator)`);
    console.log(`🖥️  Local Web Dashboard : ${dashUrl}`);
    console.log(`📡 Team-Bus API & WS   : ws://localhost:${listeningPort}/ws`);
    console.log(`=============================================================\n`);
    if (shouldOpenBrowser && process.platform === 'win32') {
      try {
        spawn('cmd', ['/c', 'start', '', dashUrl], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
      } catch {}
    }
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
    if (!shuttingDown) {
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
