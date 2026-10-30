import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'orchestrator.sqlite');
export const db = new DatabaseSync(DB_PATH);

// Enable WAL mode for high concurrency between daemon and CLI/MCP helpers
db.exec(`PRAGMA journal_mode = WAL;`);
db.exec(`PRAGMA foreign_keys = ON;`);

db.exec(`
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project_path TEXT NOT NULL,
    lead_seat_id TEXT,
    use_worktrees INTEGER DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS seats (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    cli TEXT NOT NULL CHECK (cli IN ('agy', 'claude', 'codex', 'ollama', 'nvidia')),
    model TEXT DEFAULT '',
    is_lead INTEGER DEFAULT 0,
    worktree_path TEXT NOT NULL,
    has_session INTEGER DEFAULT 0,
    status TEXT DEFAULT 'IDLE',
    current_action TEXT DEFAULT 'Ready (Idle)',
    system_prompt TEXT DEFAULT '',
    updated_at TEXT NOT NULL,
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    parent_task_id TEXT,
    assigned_seat_id TEXT NOT NULL,
    created_by_seat_id TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    acceptance_criteria TEXT DEFAULT '',
    status TEXT DEFAULT 'PENDING',
    report_summary TEXT DEFAULT '',
    changed_files TEXT DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    task_id TEXT,
    from_seat_id TEXT NOT NULL,
    to_seat_id TEXT NOT NULL,
    escalated_to_user INTEGER DEFAULT 0,
    question_text TEXT NOT NULL,
    context_text TEXT DEFAULT '',
    options_json TEXT DEFAULT '[]',
    manager_answer TEXT DEFAULT '',
    user_answer TEXT DEFAULT '',
    status TEXT DEFAULT 'PENDING_MANAGER',
    created_at TEXT NOT NULL,
    answered_at TEXT DEFAULT '',
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    sender_type TEXT NOT NULL,
    sender_seat_id TEXT DEFAULT '',
    recipient_type TEXT NOT NULL,
    recipient_seat_id TEXT DEFAULT '',
    message_type TEXT NOT NULL,
    content TEXT NOT NULL,
    metadata_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS activity_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL,
    seat_id TEXT NOT NULL,
    task_id TEXT DEFAULT '',
    event_type TEXT NOT NULL,
    summary TEXT NOT NULL,
    raw_text TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
`);

try {
  db.exec(`ALTER TABLE seats ADD COLUMN session_id TEXT DEFAULT ''`);
} catch {
  // Column already exists
}

// Migrate existing `seats` table if its CHECK constraint does not yet include 'ollama' and 'nvidia'
try {
  const seatTableInfo = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'seats'`)
    .get();
  if (seatTableInfo?.sql && !seatTableInfo.sql.includes("'nvidia'")) {
    db.exec(`PRAGMA foreign_keys = OFF;`);
    db.exec(`BEGIN TRANSACTION;`);
    db.exec(`
      CREATE TABLE seats_new (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        cli TEXT NOT NULL CHECK (cli IN ('agy', 'claude', 'codex', 'ollama', 'nvidia')),
        model TEXT DEFAULT '',
        is_lead INTEGER DEFAULT 0,
        worktree_path TEXT NOT NULL,
        has_session INTEGER DEFAULT 0,
        status TEXT DEFAULT 'IDLE',
        current_action TEXT DEFAULT 'Ready (Idle)',
        system_prompt TEXT DEFAULT '',
        updated_at TEXT NOT NULL,
        session_id TEXT DEFAULT '',
        FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
      );
      INSERT INTO seats_new (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, current_action, system_prompt, updated_at, session_id)
      SELECT id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, current_action, system_prompt, updated_at, COALESCE(session_id, '')
      FROM seats;
      DROP TABLE seats;
      ALTER TABLE seats_new RENAME TO seats;
    `);
    db.exec(`COMMIT;`);
    db.exec(`PRAGMA foreign_keys = ON;`);
  }
} catch (migErr) {
  try {
    db.exec(`ROLLBACK;`);
  } catch {}
  try {
    db.exec(`PRAGMA foreign_keys = ON;`);
  } catch {}
  console.error('[DB MIGRATION WARNING]', migErr.message);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    project_path TEXT NOT NULL,
    team_id TEXT DEFAULT '',
    use_worktrees INTEGER DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

try {
  db.exec(`ALTER TABLE teams ADD COLUMN description TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE tasks ADD COLUMN project_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE questions ADD COLUMN project_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE messages ADD COLUMN project_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE activity_logs ADD COLUMN project_id TEXT DEFAULT ''`);
} catch {}

// Migrate any existing team-embedded projects into the independent `projects` table
try {
  const existingProjectsCount = db.prepare(`SELECT COUNT(*) AS cnt FROM projects`).get()?.cnt || 0;
  if (existingProjectsCount === 0) {
    const existingTeams = db.prepare(`SELECT * FROM teams ORDER BY created_at ASC`).all();
    for (const t of existingTeams) {
      if (t.project_path) {
        const projId = `proj-${String(t.id).replace(/^team-/, '')}`;
        const folderBase = path.basename(t.project_path) || t.name;
        const projName = `${folderBase} Project`;
        const now = t.created_at || new Date().toISOString();
        db.prepare(
          `INSERT OR IGNORE INTO projects (id, name, project_path, team_id, use_worktrees, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(projId, projName, t.project_path, t.id, t.use_worktrees ?? 1, now, now);

        db.prepare(`UPDATE tasks SET project_id = ? WHERE team_id = ? AND (project_id IS NULL OR project_id = '')`).run(projId, t.id);
        db.prepare(`UPDATE questions SET project_id = ? WHERE team_id = ? AND (project_id IS NULL OR project_id = '')`).run(projId, t.id);
        db.prepare(`UPDATE messages SET project_id = ? WHERE team_id = ? AND (project_id IS NULL OR project_id = '')`).run(projId, t.id);
        db.prepare(`UPDATE activity_logs SET project_id = ? WHERE team_id = ? AND (project_id IS NULL OR project_id = '')`).run(projId, t.id);
      }
    }
  }
} catch (projMigErr) {
  console.error('[PROJECT MIGRATION WARNING]', projMigErr.message);
}

export const SUPPORTED_PROVIDERS = ['agy', 'claude', 'codex', 'ollama', 'nvidia'];

export const DEFAULT_CLI_MODELS = {
  agy: 'gemini-4-argon-high',
  claude: 'claude-opus-5-5',
  codex: 'o4-mini',
  ollama: 'llama3.1:8b',
  nvidia: 'meta/llama-3.1-70b-instruct',
};

export const PROVIDER_MODEL_CATALOG = {
  agy: [
    'gemini-4-argon-high',
    'gemini-4-argon-medium',
    'gemini-4-argon-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'claude-opus-5-5-high',
    'claude-opus-5-5-medium',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-medium',
    'gpt-oss-120b-medium',
  ],
  claude: ['claude-opus-5-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'],
  codex: ['o4-mini', 'o3', 'gpt-4.1'],
  ollama: ['llama3.1:8b', 'qwen2.5-coder:14b', 'deepseek-r1:14b'],
  nvidia: [
    'meta/llama-3.1-70b-instruct',
    'meta/llama-3.3-70b-instruct',
    'deepseek-ai/deepseek-r1',
    'qwen/qwen2.5-coder-32b-instruct',
  ],
};

export function defaultModelForCli(cli) {
  return DEFAULT_CLI_MODELS[cli] || 'default-model';
}

const DEFAULT_APP_CONFIG = {
  providers: {
    agy: {
      enabled: true,
      default_model: DEFAULT_CLI_MODELS.agy,
      models: PROVIDER_MODEL_CATALOG.agy,
    },
    claude: {
      enabled: true,
      default_model: DEFAULT_CLI_MODELS.claude,
      models: PROVIDER_MODEL_CATALOG.claude,
    },
    codex: {
      enabled: true,
      default_model: DEFAULT_CLI_MODELS.codex,
      models: PROVIDER_MODEL_CATALOG.codex,
    },
    ollama: {
      enabled: false,
      default_model: DEFAULT_CLI_MODELS.ollama,
      endpoint: 'http://127.0.0.1:11434',
      models: PROVIDER_MODEL_CATALOG.ollama,
    },
    nvidia: {
      enabled: false,
      default_model: DEFAULT_CLI_MODELS.nvidia,
      endpoint: 'https://integrate.api.nvidia.com/v1',
      api_key: '',
      models: PROVIDER_MODEL_CATALOG.nvidia,
    },
  },
  failover: {
    enabled: true,
    auto_reroute: true,
    priority: ['agy', 'claude', 'codex', 'nvidia', 'ollama'],
  },
  ui: {
    theme: 'dark',
    font_family: 'system',
    font_size: 14,
    left_width: 260,
    right_width: 520,
    swap_panels: false,
  },
};

function normalizeStoredConfig(raw = {}) {
  const cfg = structuredClone(DEFAULT_APP_CONFIG);
  for (const id of SUPPORTED_PROVIDERS) {
    const incomingProv = raw.providers?.[id] || {};
    let defModel = incomingProv.default_model || cfg.providers[id].default_model;
    if (id === 'agy' && defModel === 'gemini-4-argon') defModel = 'gemini-4-argon-high';
    if (id === 'codex' && defModel === 'codex-o3') defModel = 'o4-mini';
    cfg.providers[id] = {
      ...cfg.providers[id],
      ...incomingProv,
      default_model: defModel,
      enabled:
        incomingProv.enabled !== undefined
          ? Boolean(incomingProv.enabled)
          : cfg.providers[id].enabled,
    };
  }
  const incFailover = raw.failover || {};
  const rawPrio = Array.isArray(incFailover.priority)
    ? incFailover.priority
    : Array.isArray(incFailover.priority_order)
    ? incFailover.priority_order
    : cfg.failover.priority;
  const cleanPrio = rawPrio.filter((id) => SUPPORTED_PROVIDERS.includes(id));
  cfg.failover = {
    enabled: incFailover.enabled !== undefined ? Boolean(incFailover.enabled) : true,
    auto_reroute:
      incFailover.auto_reroute !== undefined
        ? Boolean(incFailover.auto_reroute)
        : incFailover.auto_reroute_seat !== undefined
        ? Boolean(incFailover.auto_reroute_seat)
        : true,
    priority: [...new Set([...cleanPrio, ...SUPPORTED_PROVIDERS])],
  };
  cfg.ui = {
    ...cfg.ui,
    ...(raw.ui || {}),
  };
  return cfg;
}

export function getAppConfig({ includeSecrets = false } = {}) {
  let stored = {};
  try {
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'main'`).get();
    if (row?.value_json) {
      stored = JSON.parse(row.value_json);
    }
  } catch {}
  const cfg = normalizeStoredConfig(stored);
  const rawKey = String(cfg.providers.nvidia.api_key || '').trim();
  cfg.providers.nvidia.api_key_set = Boolean(rawKey);
  if (!includeSecrets) {
    delete cfg.providers.nvidia.api_key;
  } else {
    cfg.providers.nvidia.api_key = rawKey;
  }
  return cfg;
}

export function saveAppConfig(incoming = {}) {
  const current = getAppConfig({ includeSecrets: true });
  const merged = normalizeStoredConfig({
    providers: {
      agy: { ...current.providers.agy, ...(incoming.providers?.agy || {}) },
      claude: { ...current.providers.claude, ...(incoming.providers?.claude || {}) },
      codex: { ...current.providers.codex, ...(incoming.providers?.codex || {}) },
      ollama: { ...current.providers.ollama, ...(incoming.providers?.ollama || {}) },
      nvidia: { ...current.providers.nvidia, ...(incoming.providers?.nvidia || {}) },
    },
    failover: { ...current.failover, ...(incoming.failover || {}) },
    ui: { ...current.ui, ...(incoming.ui || {}) },
  });

  // Preserve stored NVIDIA api_key unless the client explicitly sent a new api_key string
  const incomingNvidiaKey = incoming.providers?.nvidia?.api_key;
  if (incomingNvidiaKey === undefined) {
    merged.providers.nvidia.api_key = current.providers.nvidia.api_key || '';
  } else {
    merged.providers.nvidia.api_key = String(incomingNvidiaKey).trim();
  }

  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at)
     VALUES ('main', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(merged), nowIso());

  return getAppConfig({ includeSecrets: false });
}

// Backfill empty or legacy models and normalize any legacy non-English default labels on existing rows
try {
  db.exec(`UPDATE seats SET model = 'gemini-4-argon-high' WHERE cli = 'agy' AND (model IS NULL OR model = '' OR model = 'gemini-4-argon')`);
  db.exec(`UPDATE seats SET model = 'claude-opus-5-5' WHERE cli = 'claude' AND (model IS NULL OR model = '')`);
  db.exec(`UPDATE seats SET model = 'o4-mini' WHERE cli = 'codex' AND (model IS NULL OR model = '' OR model = 'codex-o3')`);
  db.exec(`UPDATE seats SET current_action = 'Ready (Idle)' WHERE current_action IN ('Hazır (Idle)', 'Tamamlandı / Beklemede', 'Oturum sıfırlandı (Hazır)', 'Proje bağlandı (Hazır)', 'Proje dizini güncellendi (Hazır)')`);
  db.exec(`UPDATE seats SET current_action = '✅ Task completed and reported' WHERE current_action LIKE '%Görevi tamamladı%'`);
  db.exec(`UPDATE teams SET name = 'Core Engineering Squad (Default)', description = 'Full-stack software engineering, architecture, UI, and QA squad' WHERE name LIKE '%Core Mühendislik%'`);
  db.exec(`UPDATE projects SET name = REPLACE(name, ' Projesi', ' Project') WHERE name LIKE '% Projesi'`);
  db.exec(`UPDATE seats SET name = 'Team Manager (Engineering Manager)', role = 'Task Analysis, Delegation, Blocker Resolution & Product Owner Coordination' WHERE is_lead = 1 AND name LIKE '%Takım Yöneticisi%'`);
  db.exec(`UPDATE seats SET name = 'System Architect & Researcher', role = 'Codebase Analysis, Architecture Design & Service Contracts' WHERE name LIKE '%Sistem Mimarı%'`);
  db.exec(`UPDATE seats SET name = 'Backend & Algorithm Specialist', role = 'API Development, Business Logic, Database & Performance' WHERE name LIKE '%Backend%'`);
  db.exec(`UPDATE seats SET name = 'Frontend & UI Specialist', role = 'UI Components, State Management & User Experience' WHERE name LIKE '%Frontend%'`);
  db.exec(`UPDATE seats SET name = 'QA & Code Reviewer', role = 'Code Review, Edge-Case Analysis & Automated Testing' WHERE name LIKE '%QA%'`);
} catch {}

export function uid(prefix = 'id') {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function getTeams() {
  const teams = db.prepare(`SELECT * FROM teams ORDER BY created_at DESC`).all();
  const allProjects = db.prepare(`SELECT * FROM projects ORDER BY created_at DESC`).all();
  return teams.map((t) => {
    const seats = getTeamSeats(t.id);
    const tasks = getTeamTasks(t.id);
    const questions = getTeamQuestions(t.id);
    const assignedProjects = allProjects
      .filter((p) => p.team_id === t.id)
      .map((p) => ({
        ...p,
        use_worktrees: Boolean(p.use_worktrees),
      }));
    return {
      ...t,
      use_worktrees: Boolean(t.use_worktrees),
      seats,
      tasks,
      questions,
      assigned_projects: assignedProjects,
      stats: {
        running_seats: seats.filter((s) => s.status === 'RUNNING').length,
        waiting_seats: seats.filter(
          (s) => s.status === 'WAITING_MANAGER' || s.status === 'WAITING_USER'
        ).length,
        active_tasks: tasks.filter(
          (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
        ).length,
        escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
      },
    };
  });
}

export function getProjects() {
  const projects = db.prepare(`SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC`).all();
  return projects.map((p) => {
    const team = p.team_id ? getTeamById(p.team_id) : null;
    const seats = team ? team.seats : [];
    const tasks = p.team_id ? getTeamTasks(p.team_id) : [];
    const questions = p.team_id ? getTeamQuestions(p.team_id) : [];
    return {
      ...p,
      use_worktrees: Boolean(p.use_worktrees),
      team: team
        ? {
            id: team.id,
            name: team.name,
            description: team.description || '',
            lead_seat_id: team.lead_seat_id,
            seat_count: seats.length,
          }
        : null,
      seats,
      stats: {
        running_seats: seats.filter((s) => s.status === 'RUNNING').length,
        waiting_seats: seats.filter(
          (s) => s.status === 'WAITING_MANAGER' || s.status === 'WAITING_USER'
        ).length,
        active_tasks: tasks.filter(
          (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
        ).length,
        escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
      },
    };
  });
}

export function getProjectById(projectId) {
  const p = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId);
  if (!p) return null;
  const team = p.team_id ? getTeamById(p.team_id) : null;
  return {
    ...p,
    use_worktrees: Boolean(p.use_worktrees),
    team,
  };
}

export function getTeamById(teamId) {
  const team = db.prepare(`SELECT * FROM teams WHERE id = ?`).get(teamId);
  if (!team) return null;
  return {
    ...team,
    use_worktrees: Boolean(team.use_worktrees),
    seats: getTeamSeats(teamId),
  };
}

export function getTeamSeats(teamId) {
  return db
    .prepare(`SELECT * FROM seats WHERE team_id = ? ORDER BY is_lead DESC, name ASC`)
    .all(teamId)
    .map((s) => ({
      ...s,
      is_lead: Boolean(s.is_lead),
      has_session: Boolean(s.has_session),
    }));
}

export function getSeatById(seatId) {
  const s = db.prepare(`SELECT * FROM seats WHERE id = ?`).get(seatId);
  if (!s) return null;
  return {
    ...s,
    is_lead: Boolean(s.is_lead),
    has_session: Boolean(s.has_session),
  };
}

export function updateSeatState(seatId, { status, current_action, has_session, session_id, model }) {
  const seat = getSeatById(seatId);
  if (!seat) return null;
  const nextStatus = status ?? seat.status;
  const nextAction = current_action ?? seat.current_action;
  const nextSession = has_session !== undefined ? (has_session ? 1 : 0) : (seat.has_session ? 1 : 0);
  const nextSessionId = session_id !== undefined ? session_id : (seat.session_id || '');
  const nextModel = model !== undefined ? model : (seat.model || '');
  db.prepare(
    `UPDATE seats SET status = ?, current_action = ?, has_session = ?, session_id = ?, model = ?, updated_at = ? WHERE id = ?`
  ).run(nextStatus, nextAction, nextSession, nextSessionId, nextModel, nowIso(), seatId);
  return getSeatById(seatId);
}

export function getTeamTasks(teamId) {
  return db.prepare(`SELECT * FROM tasks WHERE team_id = ? ORDER BY created_at DESC`).all(teamId);
}

export function getTaskById(taskId) {
  return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
}

export function getTeamQuestions(teamId) {
  return db
    .prepare(`SELECT * FROM questions WHERE team_id = ? ORDER BY created_at DESC`)
    .all(teamId)
    .map((q) => ({
      ...q,
      escalated_to_user: Boolean(q.escalated_to_user),
      options: JSON.parse(q.options_json || '[]'),
    }));
}

export function getQuestionById(questionId) {
  const q = db.prepare(`SELECT * FROM questions WHERE id = ?`).get(questionId);
  if (!q) return null;
  return {
    ...q,
    escalated_to_user: Boolean(q.escalated_to_user),
    options: JSON.parse(q.options_json || '[]'),
  };
}

export function getTeamMessages(teamId, limit = 150) {
  return db
    .prepare(`SELECT * FROM messages WHERE team_id = ? ORDER BY created_at ASC LIMIT ?`)
    .all(teamId, limit)
    .map((m) => ({
      ...m,
      metadata: JSON.parse(m.metadata_json || '{}'),
    }));
}

export function getTeamActivityLogs(teamId, seatId = null, limit = 250) {
  if (seatId) {
    return db
      .prepare(
        `SELECT * FROM activity_logs WHERE team_id = ? AND seat_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(teamId, seatId, limit)
      .reverse();
  }
  return db
    .prepare(`SELECT * FROM activity_logs WHERE team_id = ? ORDER BY id DESC LIMIT ?`)
    .all(teamId, limit)
    .reverse();
}

export function insertMessage({
  team_id,
  sender_type,
  sender_seat_id = '',
  recipient_type,
  recipient_seat_id = '',
  message_type,
  content,
  metadata = {},
}) {
  const id = uid('msg');
  const created_at = nowIso();
  db.prepare(
    `INSERT INTO messages (id, team_id, sender_type, sender_seat_id, recipient_type, recipient_seat_id, message_type, content, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    team_id,
    sender_type,
    sender_seat_id,
    recipient_type,
    recipient_seat_id,
    message_type,
    content,
    JSON.stringify(metadata),
    created_at
  );
  return {
    id,
    team_id,
    sender_type,
    sender_seat_id,
    recipient_type,
    recipient_seat_id,
    message_type,
    content,
    metadata,
    created_at,
  };
}

export function insertActivityLog({
  team_id,
  seat_id,
  task_id = '',
  event_type,
  summary,
  raw_text = '',
}) {
  const created_at = nowIso();
  const res = db
    .prepare(
      `INSERT INTO activity_logs (team_id, seat_id, task_id, event_type, summary, raw_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(team_id, seat_id, task_id, event_type, summary, raw_text, created_at);
  return {
    id: Number(res.lastInsertRowid),
    team_id,
    seat_id,
    task_id,
    event_type,
    summary,
    raw_text,
    created_at,
  };
}
