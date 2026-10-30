import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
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
  getSeatById,
  getTeamTasks,
  getTeamQuestions,
  getTeamMessages,
  getTeamActivityLogs,
  insertMessage,
  updateSeatState,
} from './db.mjs';
import {
  checkInstalledClis,
  prepareTeamWorkspaces,
  getGitStatusSummary,
  listAvailableProjectDirs,
  browseDirectory,
  createNewFolder,
} from './workspace.mjs';
import {
  setBroadcaster,
  enqueueSeatTurn,
  stopSeatProcess,
  processBusCommand,
  handleUserQuestionAnswer,
} from './orchestrator.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 4321);

// Seed a default showcase team and project if database has none yet
function ensureDefaultTeam() {
  const defaultProjectPath = path.resolve(__dirname, '../../workspace-demo');
  if (!fs.existsSync(defaultProjectPath)) {
    fs.mkdirSync(defaultProjectPath, { recursive: true });
  }

  let existingTeams = getTeams();
  if (existingTeams.length === 0) {
    createOrUpdateTeam({
      name: 'Core Engineering Squad (Default)',
      description: 'Full-stack software engineering, architecture, UI, and QA squad (AGY + Claude + Codex)',
      project_path: defaultProjectPath,
      use_worktrees: true,
      seats: [
        {
          name: 'Team Manager (Engineering Manager)',
          role: 'Task Analysis, Delegation, Blocker Resolution & Product Owner Coordination',
          cli: 'agy',
          model: 'gemini-4-argon-high',
          is_lead: true,
        },
        {
          name: 'System Architect & Researcher',
          role: 'Codebase Analysis, Architecture Design & Service Contracts',
          cli: 'agy',
          model: 'gemini-4-argon-high',
          is_lead: false,
        },
        {
          name: 'Backend & Algorithm Specialist',
          role: 'API Development, Business Logic, Database & Performance',
          cli: 'codex',
          model: 'o4-mini',
          is_lead: false,
        },
        {
          name: 'Frontend & UI Specialist',
          role: 'UI Components, State Management & User Experience',
          cli: 'claude',
          model: 'claude-opus-5-5',
          is_lead: false,
        },
        {
          name: 'QA & Code Reviewer',
          role: 'Code Review, Edge-Case Analysis & Automated Testing',
          cli: 'codex',
          model: 'o4-mini',
          is_lead: false,
        },
      ],
    });
    existingTeams = getTeams();
  }

  const existingProjects = getProjects();
  if (existingProjects.length === 0 && existingTeams[0]) {
    const t = existingTeams[0];
    createOrUpdateProject({
      name: `${path.basename(t.project_path || defaultProjectPath)} Project`,
      project_path: t.project_path || defaultProjectPath,
      team_id: t.id,
      use_worktrees: t.use_worktrees,
    });
  }
}

function createOrUpdateTeam(payload) {
  const teamId = payload.id || uid('team');
  const now = nowIso();
  const existing = getTeamById(teamId);

  const projectPath = payload.project_path
    ? path.resolve(payload.project_path)
    : existing?.project_path || path.resolve(__dirname, '../../workspace-demo');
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

  const existingSeats = existing ? existing.seats || [] : [];
  const existingSeatIds = new Set(existingSeats.map((s) => s.id));
  const keptSeatIds = new Set();

  for (const s of rawSeats) {
    const seatId = s.id && existingSeatIds.has(s.id) ? s.id : s.id || uid('seat');
    keptSeatIds.add(seatId);
    const isLead = s.is_lead ? 1 : 0;
    if (isLead && !leadSeatId) {
      leadSeatId = seatId;
    }
    const validCli = SUPPORTED_PROVIDERS.includes(s.cli) ? s.cli : 'agy';
    const nextModel = s.model || defaultModelForCli(validCli);

    if (existingSeatIds.has(seatId)) {
      db.prepare(
        `UPDATE seats SET name = ?, role = ?, cli = ?, model = ?, is_lead = ?, system_prompt = ?, updated_at = ? WHERE id = ? AND team_id = ?`
      ).run(
        s.name || 'Specialist Agent',
        s.role || 'Software Engineer',
        validCli,
        nextModel,
        isLead,
        s.system_prompt ?? '',
        now,
        seatId,
        teamId
      );
    } else {
      db.prepare(
        `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, current_action, system_prompt, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'IDLE', 'Ready (Idle)', ?, ?)`
      ).run(
        seatId,
        teamId,
        s.name || 'Specialist Agent',
        s.role || 'Software Engineer',
        validCli,
        nextModel,
        isLead,
        projectPath,
        s.system_prompt || '',
        now
      );
    }
  }

  // Only remove seats that the user explicitly deleted from this team
  for (const oldSeat of existingSeats) {
    if (!keptSeatIds.has(oldSeat.id)) {
      db.prepare(`DELETE FROM seats WHERE id = ? AND team_id = ?`).run(oldSeat.id, teamId);
    }
  }

  db.prepare(`UPDATE teams SET lead_seat_id = ? WHERE id = ?`).run(leadSeatId, teamId);

  const team = getTeamById(teamId);
  const wsResults = prepareTeamWorkspaces(team, team.seats);
  for (const w of wsResults) {
    db.prepare(`UPDATE seats SET worktree_path = ? WHERE id = ?`).run(
      w.worktree_path,
      w.seat_id
    );
  }

  return getTeamById(teamId);
}

function syncTeamWorkspaceToProject(teamId, project) {
  if (!teamId || !project) return null;
  const team = getTeamById(teamId);
  if (!team) return null;
  const nextPath = path.resolve(project.project_path);
  const useWorktrees = project.use_worktrees !== false ? 1 : 0;
  const pathChanged = path.resolve(team.project_path || '') !== nextPath;

  db.prepare(`UPDATE teams SET project_path = ?, use_worktrees = ? WHERE id = ?`).run(
    nextPath,
    useWorktrees,
    teamId
  );

  if (pathChanged) {
    db.prepare(
      `UPDATE seats SET worktree_path = ?, has_session = 0, session_id = '', status = 'IDLE', current_action = 'Project attached (Ready)' WHERE team_id = ?`
    ).run(nextPath, teamId);
  }

  const updatedTeam = getTeamById(teamId);
  const wsResults = prepareTeamWorkspaces(updatedTeam, updatedTeam.seats);
  for (const w of wsResults) {
    db.prepare(`UPDATE seats SET worktree_path = ? WHERE id = ?`).run(
      w.worktree_path,
      w.seat_id
    );
  }
  return getTeamById(teamId);
}

function createOrUpdateProject(payload) {
  const projId = payload.id || uid('proj');
  const now = nowIso();
  const existing = getProjectById(projId);
  const projectPath = path.resolve(payload.project_path || existing?.project_path || './workspace-demo');
  const name = String(payload.name || existing?.name || path.basename(projectPath) || 'New Project').trim();
  const useWorktrees = payload.use_worktrees !== false ? 1 : 0;

  let teamId = payload.team_id !== undefined ? String(payload.team_id || '') : existing?.team_id || '';
  if (teamId && !getTeamById(teamId)) {
    teamId = '';
  }
  if (!teamId) {
    const firstTeam = getTeams()[0];
    if (firstTeam) teamId = firstTeam.id;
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
    syncTeamWorkspaceToProject(teamId, savedProj);
  }
  return getProjectById(projId);
}

ensureDefaultTeam();
// Clean up legacy fragmented STDOUT entries from activity_logs
try {
  db.prepare(`DELETE FROM activity_logs WHERE event_type = 'STDOUT'`).run();
} catch {}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    sendJson(res, 200, { ok: true });
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // 1. CLI Health & System Info
    if (req.method === 'GET' && pathname === '/api/health') {
      const appCfg = getAppConfig({ includeSecrets: false });
      const clis = checkInstalledClis(appCfg);
      sendJson(res, 200, {
        ok: true,
        platform: process.platform,
        node: process.version,
        clis,
      });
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
        const endpoint = String(
          body.endpoint ||
            storedCfg.providers?.nvidia?.endpoint ||
            'https://integrate.api.nvidia.com/v1'
        ).replace(/\/+$/, '');
        const rawKey = String(body.api_key || storedCfg.providers?.nvidia?.api_key || '').trim();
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
      const nextTeamId = body.team_id !== undefined ? String(body.team_id || '') : existingProj.team_id;
      if (nextTeamId && nextTeamId !== existingProj.team_id) {
        db.prepare(`UPDATE projects SET team_id = ?, updated_at = ? WHERE id = ?`).run(
          nextTeamId,
          nowIso(),
          projectId
        );
      } else {
        db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(nowIso(), projectId);
      }
      const updatedProj = getProjectById(projectId);
      const syncedTeam = nextTeamId ? syncTeamWorkspaceToProject(nextTeamId, updatedProj) : null;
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
      // Delete ONLY the project and its project-scoped logs; the Team (`teams` & `seats`) is 100% preserved
      db.prepare(`DELETE FROM tasks WHERE project_id = ?`).run(projectId);
      db.prepare(`DELETE FROM questions WHERE project_id = ?`).run(projectId);
      db.prepare(`DELETE FROM messages WHERE project_id = ?`).run(projectId);
      db.prepare(`DELETE FROM activity_logs WHERE project_id = ?`).run(projectId);
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
      sendJson(res, 200, { ok: true, deleted_project_id: projectId, preserved_team_id: existingProj.team_id });
      return;
    }

    // 1c. Built-in Web Folder Explorer API
    if (req.method === 'GET' && pathname === '/api/fs/browse') {
      const targetPath = url.searchParams.get('path') || '';
      sendJson(res, 200, browseDirectory(targetPath));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/fs/mkdir') {
      const body = await readJsonBody(req);
      const createdPath = createNewFolder(body.parent_path || '', body.name || '');
      sendJson(res, 200, { ok: true, path: createdPath });
      return;
    }

    // 1d. Quick Change Active Team's Project Directory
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
      db.prepare(`UPDATE teams SET project_path = ? WHERE id = ?`).run(nextPath, teamId);
      // Reset seat sessions and prepare new worktrees in the new project folder
      db.prepare(
        `UPDATE seats SET worktree_path = ?, has_session = 0, status = 'IDLE', current_action = 'Project directory updated (Ready)' WHERE team_id = ?`
      ).run(nextPath, teamId);

      const updatedTeam = getTeamById(teamId);
      const wsResults = prepareTeamWorkspaces(updatedTeam, updatedTeam.seats);
      for (const w of wsResults) {
        db.prepare(`UPDATE seats SET worktree_path = ? WHERE id = ?`).run(
          w.worktree_path,
          w.seat_id
        );
      }
      sendJson(res, 200, { ok: true, team: getTeamById(teamId) });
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
      sendJson(res, 200, { ok: true, team });
      return;
    }

    // 4. Delete Team (Independent: detaches from projects without deleting any projects)
    if (req.method === 'DELETE' && pathname.startsWith('/api/teams/')) {
      const teamId = pathname.split('/')[3];
      const fallbackTeam = getTeams().find((t) => t.id !== teamId);
      db.prepare(`UPDATE projects SET team_id = ? WHERE team_id = ?`).run(
        fallbackTeam ? fallbackTeam.id : '',
        teamId
      );
      db.prepare(`DELETE FROM teams WHERE id = ?`).run(teamId);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 5. Get Full Team State Snapshot
    if (req.method === 'GET' && /^\/api\/teams\/[^/]+\/state$/.test(pathname)) {
      const teamId = pathname.split('/')[3];
      const team = getTeamById(teamId);
      if (!team) {
        sendJson(res, 404, { error: 'Team not found' });
        return;
      }
      const seatsWithGit = team.seats.map((s) => ({
        ...s,
        git_changes: getGitStatusSummary(s.worktree_path),
      }));
      sendJson(res, 200, {
        team: { ...team, seats: seatsWithGit },
        tasks: getTeamTasks(teamId),
        questions: getTeamQuestions(teamId),
        messages: getTeamMessages(teamId, 200),
        activity_logs: getTeamActivityLogs(teamId, null, 300),
      });
      return;
    }

    // 6. Send User Message / Goal to Team Manager (or specific seat)
    if (req.method === 'POST' && /^\/api\/teams\/[^/]+\/chat$/.test(pathname)) {
      const teamId = pathname.split('/')[3];
      const team = getTeamById(teamId);
      if (!team) {
        sendJson(res, 404, { error: 'Team not found' });
        return;
      }
      const body = await readJsonBody(req);
      const text = (body.message || '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'Message cannot be empty' });
        return;
      }

      const seats = getTeamSeats(teamId);
      const targetSeat =
        (body.target_seat_id && seats.find((s) => s.id === body.target_seat_id)) ||
        seats.find((s) => s.is_lead) ||
        seats[0];

      // If there are open ESCALATED_TO_USER questions and the user replies via the main chat box,
      // automatically resolve the most recent escalated question with this message
      const openEscalated = getTeamQuestions(teamId).filter(
        (q) => q.status === 'ESCALATED_TO_USER'
      );
      if (openEscalated.length > 0 && targetSeat.is_lead) {
        const now = nowIso();
        for (const eq of openEscalated) {
          db.prepare(
            `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ?`
          ).run(text, now, eq.id);
          const updatedQ = getTeamQuestions(teamId).find((x) => x.id === eq.id);
          if (updatedQ) {
            broadcastToClients({
              team_id: teamId,
              type: 'QUESTION_UPDATED',
              payload: updatedQ,
              timestamp: now,
            });
          }
        }
      }

      const userMsg = insertMessage({
        team_id: teamId,
        sender_type: 'USER',
        recipient_type: 'SEAT',
        recipient_seat_id: targetSeat.id,
        message_type: 'CHAT',
        content: text,
      });

      broadcastToClients({
        team_id: teamId,
        type: 'NEW_MESSAGE',
        payload: userMsg,
        timestamp: nowIso(),
      });

      enqueueSeatTurn(targetSeat.id, text, {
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
      const stopped = stopSeatProcess(seatId);
      sendJson(res, 200, { ok: true, stopped });
      return;
    }

    // 9. Reset Seat CLI Session
    if (req.method === 'POST' && /^\/api\/seats\/[^/]+\/reset-session$/.test(pathname)) {
      const seatId = pathname.split('/')[3];
      stopSeatProcess(seatId);
      const updated = updateSeatState(seatId, {
        status: 'IDLE',
        current_action: 'Session reset (Ready)',
        has_session: false,
      });
      sendJson(res, 200, { ok: true, seat: updated });
      return;
    }

    // 10. Internal Team-Bus Endpoint (used by MCP & rig-bus.mjs)
    if (req.method === 'POST' && pathname === '/api/bus') {
      const body = await readJsonBody(req);
      const result = await processBusCommand(body);
      sendJson(res, 200, result);
      return;
    }

    // Static Files (Web Dashboard)
    let filePath = pathname === '/' ? path.join(PUBLIC_DIR, 'index.html') : path.join(PUBLIC_DIR, pathname);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
      };
      res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'text/plain; charset=utf-8' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[SERVER ERROR]', err);
    sendJson(res, 500, { error: err.message });
  }
});

// WebSocket Server for Live Dashboard Updates
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcastToClients(msgObj) {
  const raw = JSON.stringify(msgObj);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(raw);
    }
  }
}

setBroadcaster(broadcastToClients);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n=============================================================`);
  console.log(`🚀 Win-Agent-Rig (Native Windows Multi-CLI Orchestrator)`);
  console.log(`🖥️  Local Web Dashboard : http://localhost:${PORT}`);
  console.log(`📡 Team-Bus API & WS   : ws://localhost:${PORT}/ws`);
  console.log(`=============================================================\n`);
});
