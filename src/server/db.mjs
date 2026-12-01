import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encryptSecret, decryptSecret } from './security.mjs';
import { runMigrations, hasColumn } from './migrations.mjs';
import { backupBeforeUpgrade } from './db-backup.mjs';
import { readLiveLock } from './instance-lock.mjs';
import { resolveDbPath, legacyDbPath, migrateLegacyDbIfNeeded } from './db-location.mjs';
import {
  PERMISSION_MODES,
  DEFAULT_PERMISSION_MODE,
  seatConfinement,
} from './permission-modes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');

// Safety net: a test run must never open the real database.
if (process.env.NODE_TEST_CONTEXT && !process.env.RIG_DB_PATH) {
  throw new Error('Tests must set RIG_DB_PATH to a temp file (refusing to open the real database).');
}

// Resolved database path. Exported so the main entry takes the instance lock for exactly this file.
export const DB_PATH = resolveDbPath({ appRoot: APP_ROOT });
const DATA_DIR = path.dirname(DB_PATH);
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
// One-time copy from <app root>/data (default location only). Throws, stopping start-up, on failure.
if (!process.env.RIG_DB_PATH) {
  migrateLegacyDbIfNeeded({ newPath: DB_PATH, legacyPath: legacyDbPath(APP_ROOT) });
}

// `null`, or `{ pid }` when another live process holds the instance lock for this database.
// In that case startup crash recovery is skipped, because that process owns the RUNNING rows.
const liveLock = readLiveLock(DB_PATH);
export const dbOwnedByOtherInstance =
  liveLock && liveLock.pid !== process.pid ? { pid: liveLock.pid } : null;

export const db = new DatabaseSync(DB_PATH);

// Enable WAL mode & busy timeout for high concurrency between daemon and CLI/MCP helpers
db.exec(`PRAGMA journal_mode = WAL;`);
db.exec(`PRAGMA foreign_keys = ON;`);
db.exec(`PRAGMA busy_timeout = 5000;`);

// Schema upgrades are one-way: copy an existing, older database to backups/ before anything below
// touches it. A failed backup throws here and stops start-up (RIG_SKIP_MIGRATION_BACKUP=1 skips it).
backupBeforeUpgrade(db, DB_PATH);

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
    phase TEXT DEFAULT 'IDLE',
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
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN phase TEXT DEFAULT 'IDLE'`);
} catch {}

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
        phase TEXT DEFAULT 'IDLE',
        current_action TEXT DEFAULT 'Ready (Idle)',
        system_prompt TEXT DEFAULT '',
        updated_at TEXT NOT NULL,
        session_id TEXT DEFAULT '',
        FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE
      );
      INSERT INTO seats_new (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase, current_action, system_prompt, updated_at, session_id)
      SELECT id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, 'IDLE', current_action, system_prompt, updated_at, COALESCE(session_id, '')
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

  CREATE TABLE IF NOT EXISTS project_seat_states (
    project_id TEXT NOT NULL,
    seat_id TEXT NOT NULL,
    worktree_path TEXT NOT NULL DEFAULT '',
    has_session INTEGER DEFAULT 0,
    session_id TEXT DEFAULT '',
    status TEXT DEFAULT 'IDLE',
    phase TEXT DEFAULT 'IDLE',
    current_action TEXT DEFAULT 'Ready (Idle)',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, seat_id),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (seat_id) REFERENCES seats(id) ON DELETE CASCADE
  );
`);

try {
  db.exec(`ALTER TABLE teams ADD COLUMN description TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE tasks ADD COLUMN project_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE tasks ADD COLUMN hop_count INTEGER DEFAULT 0`);
} catch {}
try {
  db.exec(`ALTER TABLE tasks ADD COLUMN review_of_task_id TEXT DEFAULT ''`);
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
try {
  db.exec(`ALTER TABLE seats ADD COLUMN parent_seat_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN is_ephemeral INTEGER DEFAULT 0`);
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN depth INTEGER DEFAULT 0`);
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN ephemeral_project_id TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN closed_at TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE seats ADD COLUMN pending_roster_notice TEXT DEFAULT ''`);
} catch {}
try {
  db.exec(`ALTER TABLE project_seat_states ADD COLUMN pending_roster_notice TEXT DEFAULT ''`);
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
      }
    }
  }
} catch (projMigErr) {
  console.error('[PROJECT MIGRATION WARNING]', projMigErr.message);
}

// Run-once data migrations (Turkish label translation, project_id backfill, ...). They run after
// the baseline above, which guarantees every table and column they touch exists.
try {
  runMigrations(db);
} catch (migErr) {
  console.error('[DB MIGRATION WARNING]', migErr.message);
}

// Row-level rules that hold for every writer (bus-commands, orchestrator, team-store, routes), so
// they live in the database rather than at each UPDATE / INSERT site. Re-ensured on every start
// (a table rebuild drops its triggers); skipped when migration v5 has not added the columns.
//  - tasks.started_at: the first time a task is IN_PROGRESS (insert or status change); never moved.
//  - tasks.completed_at: the first time a task is COMPLETED or CANCELLED; never moved.
//  - seats.created_at: on insert, unless the INSERT sets it.
//  - deleting a team deletes its activity_logs (that table has no foreign key).
// Stamps use the row's own updated_at (the writer's nowIso()), else the SQLite clock in ISO form.
function ensureRowTriggers() {
  const stamp = `COALESCE(NULLIF(NEW.updated_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
  const started = `NEW.status = 'IN_PROGRESS' AND NEW.started_at IS NULL`;
  const completed = `NEW.status IN ('COMPLETED', 'CANCELLED') AND NEW.completed_at IS NULL`;
  const setStarted = `BEGIN UPDATE tasks SET started_at = ${stamp} WHERE id = NEW.id; END`;
  const setCompleted = `BEGIN UPDATE tasks SET completed_at = ${stamp} WHERE id = NEW.id; END`;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_teams_delete_activity_logs AFTER DELETE ON teams
      BEGIN DELETE FROM activity_logs WHERE team_id = OLD.id; END;
  `);
  if (hasColumn(db, 'tasks', 'started_at') && hasColumn(db, 'tasks', 'completed_at')) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_tasks_started_insert AFTER INSERT ON tasks WHEN ${started} ${setStarted};
      CREATE TRIGGER IF NOT EXISTS trg_tasks_started_update AFTER UPDATE OF status ON tasks WHEN ${started} ${setStarted};
      CREATE TRIGGER IF NOT EXISTS trg_tasks_completed_insert AFTER INSERT ON tasks WHEN ${completed} ${setCompleted};
      CREATE TRIGGER IF NOT EXISTS trg_tasks_completed_update AFTER UPDATE OF status ON tasks WHEN ${completed} ${setCompleted};
    `);
  }
  if (hasColumn(db, 'seats', 'created_at')) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_seats_created_insert AFTER INSERT ON seats WHEN NEW.created_at IS NULL
        BEGIN UPDATE seats SET created_at = ${stamp} WHERE id = NEW.id; END;
    `);
  }
  // Mission membership (v9): a task or question inserted while its team + project has an ACTIVE
  // mission gets that mission's id, whichever writer inserted it. insertMessage does the same in JS.
  const hasMissions = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'missions'`).get());
  if (hasMissions) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_teams_delete_missions AFTER DELETE ON teams
        BEGIN DELETE FROM missions WHERE team_id = OLD.id; END;
    `);
    for (const table of ['tasks', 'questions']) {
      if (!hasColumn(db, table, 'mission_id')) continue;
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_${table}_mission_insert AFTER INSERT ON ${table} WHEN COALESCE(NEW.mission_id, '') = ''
          BEGIN UPDATE ${table} SET mission_id = COALESCE((SELECT m.id FROM missions m
            WHERE m.team_id = NEW.team_id AND m.project_id = COALESCE(NEW.project_id, '') AND m.status = 'ACTIVE'
            ORDER BY m.started_at DESC LIMIT 1), '') WHERE id = NEW.id; END;
      `);
    }
  }
}
// Usage rows (v10) go with their team or project, like missions and tasks.
function ensureUsageTriggers() {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_usage'`).get()) return;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_teams_delete_turn_usage AFTER DELETE ON teams
      BEGIN DELETE FROM turn_usage WHERE team_id = OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS trg_projects_delete_turn_usage AFTER DELETE ON projects
      BEGIN DELETE FROM turn_usage WHERE project_id = OLD.id; END;
  `);
}
try {
  ensureUsageTriggers();
} catch (trgErr) {
  console.error('[DB TRIGGER WARNING]', trgErr.message);
}
try {
  ensureRowTriggers();
} catch (trgErr) {
  console.error('[DB TRIGGER WARNING]', trgErr.message);
}

// Seed missing project_seat_states rows from seats for existing projects
try {
  const projs = db.prepare(`SELECT id, team_id FROM projects WHERE team_id != ''`).all();
  const insertPss = db.prepare(
    `INSERT OR IGNORE INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const p of projs) {
    const teamSeats = db.prepare(`SELECT * FROM seats WHERE team_id = ?`).all(p.team_id);
    for (const s of teamSeats) {
      insertPss.run(
        p.id,
        s.id,
        s.worktree_path || '',
        s.has_session ? 1 : 0,
        s.session_id || '',
        s.status === 'RUNNING' ? 'IDLE' : s.status || 'IDLE',
        s.status === 'RUNNING' ? 'IDLE' : s.phase || 'IDLE',
        s.status === 'RUNNING' ? 'Recovered after restart' : s.current_action || 'Ready (Idle)',
        s.updated_at || new Date().toISOString()
      );
    }
  }
} catch {}

// Startup crash recovery: no child processes survive server restart.
// Skipped when another live instance owns this database (its RUNNING rows are real).
if (!dbOwnedByOtherInstance) {
  try {
    const closedTs = new Date().toISOString();
    db.prepare(
      `UPDATE seats SET status = 'CLOSED', phase = 'REPORT', current_action = 'Closed after restart', closed_at = COALESCE(NULLIF(closed_at, ''), ?) WHERE COALESCE(is_ephemeral, 0) = 1 AND status = 'RUNNING'`
    ).run(closedTs);
    db.exec(
      `UPDATE project_seat_states SET status = 'CLOSED', phase = 'REPORT', current_action = 'Closed after restart'
       WHERE status = 'RUNNING' AND seat_id IN (SELECT id FROM seats WHERE COALESCE(is_ephemeral, 0) = 1);`
    );
    db.exec(`UPDATE seats SET status = 'IDLE', phase = 'IDLE', current_action = 'Recovered after restart' WHERE status = 'RUNNING';`);
    db.exec(`UPDATE project_seat_states SET status = 'IDLE', phase = 'IDLE', current_action = 'Recovered after restart' WHERE status = 'RUNNING';`);
  } catch {}
}

// Repair synthetic/placeholder seat models recorded by prior CLI error streams
try {
  const badModelSeats = db
    .prepare(
      `SELECT id, cli, model FROM seats
       WHERE model IS NULL
          OR TRIM(model) = ''
          OR LOWER(TRIM(model)) IN ('<synthetic>', 'synthetic', 'unknown', 'none', 'null', 'undefined')`
    )
    .all();
  const fixSeatModel = db.prepare(`UPDATE seats SET model = ? WHERE id = ?`);
  for (const bs of badModelSeats) {
    const fallback =
      bs.cli === 'agy'
        ? 'gemini-4-argon-high'
        : bs.cli === 'claude'
          ? 'claude-opus-5-5'
          : bs.cli === 'codex'
            ? 'gpt-6.2-sol'
            : 'default-model';
    fixSeatModel.run(fallback, bs.id);
  }
} catch {}

// Performance indexes
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_seats_team_id ON seats(team_id);
  CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(team_id, project_id, status);
  CREATE INDEX IF NOT EXISTS idx_questions_scope ON questions(team_id, project_id, status);
  CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages(team_id, project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_activity_logs_scope ON activity_logs(team_id, project_id, seat_id, id);
  CREATE INDEX IF NOT EXISTS idx_activity_logs_team_project_created ON activity_logs(team_id, project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_project_seat_states_proj ON project_seat_states(project_id);
`);

export const SUPPORTED_PROVIDERS = ['agy', 'claude', 'codex', 'ollama', 'nvidia'];

export const DEFAULT_CLI_MODELS = {
  agy: 'gemini-4-neon-high',
  claude: 'claude-opus-5-5',
  codex: 'gpt-6.2-sol',
  ollama: 'llama3.1:8b',
  nvidia: 'meta/llama-3.1-70b-instruct',
};

export const PROVIDER_MODEL_CATALOG = {
  agy: [
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-argon',
    'gemini-4-argon-high',
    'gemini-4-argon-medium',
    'gemini-4-argon-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'claude-opus-5-5-high',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-low',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-low',
    'gpt-oss-120b-medium',
  ],
  claude: [
    'claude-fable-5-2',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'opus',
    'sonnet',
    'haiku',
    'opusplan',
    'claude-sonnet-4-5',
    'claude-haiku-4-5',
  ],
  codex: [
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'o4-mini',
    'o3',
  ],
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

// Agent permission modes (B2 / G1). '' on a team means "inherit the app-wide setting".
export { PERMISSION_MODES, seatConfinement };
// Agent child-environment policies (app config `security.child_env`); the first is the default.
export const CHILD_ENV_POLICIES = ['inherit', 'minimal'];

// Short agy names that the CLI layer maps onto catalog entries (cli-process.mjs resolveCliModelArg).
export const AGY_MODEL_ALIASES = Object.freeze({
  'gemini-4-carbon': 'gemini-4-carbon-high',
  'gemini-4-neon': 'gemini-4-neon-high',
  'gemini-4-hydrogen': 'gemini-4-hydrogen-high',
  'gemini-4-argon': 'gemini-4-argon-high',
  'gemini-3.8-flash': 'gemini-3.8-flash-high',
  'claude-opus-5-5': 'claude-opus-5-5-high',
  'claude-sonnet-5-5': 'claude-sonnet-5-5-high',
});

/**
 * Resolves the mode a team's agents run in: the team's own mode, else the app-wide
 * `security.permission_mode`, else 'bypass'. Pure; `appConfig` may be omitted or partial.
 */
export function effectivePermissionMode(team, appConfig) {
  const own = String(team?.permission_mode || '');
  if (PERMISSION_MODES.includes(own)) return own;
  const app = String(appConfig?.security?.permission_mode || '');
  return PERMISSION_MODES.includes(app) ? app : 'bypass';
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
    allow_http_failover: false,
    turn_timeout_ms: 600000,
    max_task_hops: 8,
    // Stops a turn that produces no output for this long; 0 = off (else 30000-3600000).
    idle_timeout_ms: 0,
    priority: ['agy', 'claude', 'codex', 'nvidia', 'ollama'],
  },
  limits: {
    // Cap on agent CLI processes running at once (1-64).
    max_concurrent_processes: 16,
    // Mission limits (a mission that reaches one is paused; resume raises the allowance by one
    // configured step). 0 = off.
    max_turns_per_mission: 80,
    max_mission_minutes: 180,
    max_mission_cost_usd: 0,
  },
  security: {
    // A NEW configuration starts guarded; a stored value (bypass included) is never changed.
    permission_mode: DEFAULT_PERMISSION_MODE,
    // Agent child environment: 'inherit' (server env minus secrets) or 'minimal' (allow-list).
    child_env: 'inherit',
    extra_env_passthrough: [],
    // Absolute folders that confined claude agents (guarded / workspace) may use besides the project.
    extra_allowed_dirs: [],
  },
  ui: {
    theme: 'light',
    theme_v: 2,
    locale: 'en',
    font_family: 'inter',
    font_size: 14,
    right_width: 520,
  },
};

const ENV_PASSTHROUGH_NAME_RE = /^[A-Za-z_][A-Za-z0-9_()]*$/;
// ui keys from the old layout that are no longer stored or returned.
const DROPPED_UI_KEYS = ['left_width', 'swap_panels'];

function normalizeEnvPassthrough(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const name of list) {
    if (typeof name !== 'string' || !ENV_PASSTHROUGH_NAME_RE.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

// Comparable form of a provider endpoint: scheme and host lowercased, trailing slashes dropped.
function normalizeEndpoint(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

export const MAX_EXTRA_ALLOWED_DIRS = 20;
const MAX_EXTRA_DIR_LENGTH = 400;
const WIN_ABS_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/;

function extraDirKey(dir) {
  const slashed = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function isAbsoluteDir(dir) {
  return process.platform === 'win32' ? WIN_ABS_RE.test(dir) : path.isAbsolute(dir);
}

function invalidExtraDirs(message) {
  const err = new Error(message);
  err.code = 'invalid_extra_allowed_dirs';
  err.statusCode = 400;
  return err;
}

/**
 * Strict check for `security.extra_allowed_dirs` on save: an array of at most 20 absolute folder
 * paths (each at most 400 chars, no duplicates). Returns the trimmed list; throws an error with
 * `statusCode` 400 and a clear message otherwise.
 */
export function validateExtraAllowedDirs(list) {
  if (!Array.isArray(list)) {
    throw invalidExtraDirs('security.extra_allowed_dirs must be an array of folder paths');
  }
  if (list.length > MAX_EXTRA_ALLOWED_DIRS) {
    throw invalidExtraDirs(`security.extra_allowed_dirs may hold at most ${MAX_EXTRA_ALLOWED_DIRS} folders`);
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) {
      throw invalidExtraDirs('Each extra folder must be a non-empty path string');
    }
    const dir = item.trim();
    if (dir.length > MAX_EXTRA_DIR_LENGTH) {
      throw invalidExtraDirs(`An extra folder path may be at most ${MAX_EXTRA_DIR_LENGTH} characters`);
    }
    if (dir.includes('\0') || !isAbsoluteDir(dir)) {
      throw invalidExtraDirs(`Extra folder "${dir.slice(0, 80)}" must be an absolute path`);
    }
    const key = extraDirKey(dir);
    if (seen.has(key)) {
      throw invalidExtraDirs(`Extra folder "${dir.slice(0, 80)}" is listed more than once`);
    }
    seen.add(key);
    out.push(dir);
  }
  return out;
}

// Lenient read of a stored list: drops anything that would not pass validation, never throws.
function normalizeExtraAllowedDirs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= MAX_EXTRA_ALLOWED_DIRS) break;
    if (typeof item !== 'string') continue;
    const dir = item.trim();
    if (!dir || dir.length > MAX_EXTRA_DIR_LENGTH || dir.includes('\0') || !isAbsoluteDir(dir)) continue;
    const key = extraDirKey(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const MAX_TURNS_LIMIT = 10000;
const MAX_MINUTES_LIMIT = 525600;
const MAX_COST_LIMIT = 100000;

function invalidLimit(message) {
  const err = new Error(message);
  err.code = 'invalid_limits';
  err.statusCode = 400;
  return err;
}

/**
 * Strict check of the mission limits on save. Only the keys present are checked; returns the
 * cleaned values of those keys. max_turns_per_mission: integer 0-10000; max_mission_minutes:
 * integer 0-525600; max_mission_cost_usd: number 0-100000. 0 = off. Throws a 400-coded error.
 */
export function validateLimits(incoming) {
  if (incoming === undefined) return {};
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw invalidLimit('limits must be an object');
  }
  const out = {};
  const intKey = (key, max) => {
    if (incoming[key] === undefined) return;
    const v = incoming[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
      throw invalidLimit(`limits.${key} must be a whole number from 0 to ${max} (0 = off)`);
    }
    out[key] = v;
  };
  intKey('max_turns_per_mission', MAX_TURNS_LIMIT);
  intKey('max_mission_minutes', MAX_MINUTES_LIMIT);
  if (incoming.max_mission_cost_usd !== undefined) {
    const v = incoming.max_mission_cost_usd;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_COST_LIMIT) {
      throw invalidLimit(`limits.max_mission_cost_usd must be a number from 0 to ${MAX_COST_LIMIT} (0 = off)`);
    }
    out.max_mission_cost_usd = v;
  }
  return out;
}

// 0 (off) or 30000-3600000. Missing, invalid or <= 0 means off; anything else is clamped into range.
function normalizeIdleTimeout(val) {
  const n = Number(val);
  if (val === null || val === '' || !Number.isFinite(n) || n <= 0) return 0;
  return clampInt(n, 30000, 3600000, 0);
}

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
    allow_http_failover: Boolean(incFailover.allow_http_failover),
    turn_timeout_ms: clampInt(incFailover.turn_timeout_ms, 10000, 3600000, 600000),
    max_task_hops: clampInt(incFailover.max_task_hops, 1, 50, 8),
    idle_timeout_ms: normalizeIdleTimeout(incFailover.idle_timeout_ms),
    priority: [...new Set([...cleanPrio, ...SUPPORTED_PROVIDERS])],
  };
  const incLimits = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  cfg.limits = {
    max_concurrent_processes: clampInt(
      incLimits.max_concurrent_processes,
      1,
      64,
      DEFAULT_APP_CONFIG.limits.max_concurrent_processes
    ),
    // Lenient read of stored values; saveAppConfig validates strictly (validateLimits).
    max_turns_per_mission: clampInt(
      incLimits.max_turns_per_mission,
      0,
      MAX_TURNS_LIMIT,
      DEFAULT_APP_CONFIG.limits.max_turns_per_mission
    ),
    max_mission_minutes: clampInt(
      incLimits.max_mission_minutes,
      0,
      MAX_MINUTES_LIMIT,
      DEFAULT_APP_CONFIG.limits.max_mission_minutes
    ),
    max_mission_cost_usd: (() => {
      const n = Number(incLimits.max_mission_cost_usd);
      return Number.isFinite(n) && n >= 0 && n <= MAX_COST_LIMIT
        ? n
        : DEFAULT_APP_CONFIG.limits.max_mission_cost_usd;
    })(),
  };
  const incSecurity = raw.security && typeof raw.security === 'object' ? raw.security : {};
  cfg.security = {
    permission_mode: PERMISSION_MODES.includes(incSecurity.permission_mode)
      ? incSecurity.permission_mode
      : DEFAULT_APP_CONFIG.security.permission_mode,
    child_env: CHILD_ENV_POLICIES.includes(incSecurity.child_env)
      ? incSecurity.child_env
      : DEFAULT_APP_CONFIG.security.child_env,
    extra_env_passthrough: normalizeEnvPassthrough(incSecurity.extra_env_passthrough),
    extra_allowed_dirs: normalizeExtraAllowedDirs(incSecurity.extra_allowed_dirs),
  };
  const storedUi = raw.ui && typeof raw.ui === 'object' ? raw.ui : null;
  cfg.ui = {
    ...cfg.ui,
    ...(storedUi || {}),
  };
  for (const key of DROPPED_UI_KEYS) delete cfg.ui[key];
  cfg.ui.locale = cfg.ui.locale === 'tr' ? 'tr' : 'en';
  cfg.ui.theme = cfg.ui.theme === 'dark' ? 'dark' : 'light';
  // theme_v marks a ui block the client has already migrated to the light-first theme. A stored ui
  // block without it is returned without it, so the client runs its one-time migration.
  if (storedUi && storedUi.theme_v !== 2) delete cfg.ui.theme_v;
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
  const decryptedKey = decryptSecret(cfg.providers.nvidia.api_key);
  const envKey = String(process.env.NVIDIA_API_KEY || '').trim();
  const rawKey = decryptedKey || envKey;
  cfg.providers.nvidia.api_key_set = Boolean(rawKey);
  if (!includeSecrets) {
    delete cfg.providers.nvidia.api_key;
  } else {
    cfg.providers.nvidia.api_key = rawKey;
  }
  return cfg;
}

// An invalid incoming permission_mode is ignored (the current value stays) so a bad request can
// never silently widen the mode to the 'bypass' default. Passthrough names are filtered by
// normalizeStoredConfig.
function mergeSecurity(current = {}, incoming) {
  const inc = incoming && typeof incoming === 'object' ? incoming : {};
  const merged = { ...current };
  if (PERMISSION_MODES.includes(inc.permission_mode)) merged.permission_mode = inc.permission_mode;
  if (CHILD_ENV_POLICIES.includes(inc.child_env)) merged.child_env = inc.child_env;
  if (inc.extra_env_passthrough !== undefined) merged.extra_env_passthrough = inc.extra_env_passthrough;
  // Strict on save (throws a 400-coded error); normalizeStoredConfig stays lenient for stored data.
  if (inc.extra_allowed_dirs !== undefined) {
    merged.extra_allowed_dirs = validateExtraAllowedDirs(inc.extra_allowed_dirs);
  }
  return merged;
}

export function saveAppConfig(incoming = {}) {
  const current = getAppConfig({ includeSecrets: true });
  let storedNvidiaKey = '';
  try {
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'main'`).get();
    if (row?.value_json) {
      storedNvidiaKey = decryptSecret(JSON.parse(row.value_json)?.providers?.nvidia?.api_key || '');
    }
  } catch {}

  const merged = normalizeStoredConfig({
    providers: {
      agy: { ...current.providers.agy, ...(incoming.providers?.agy || {}) },
      claude: { ...current.providers.claude, ...(incoming.providers?.claude || {}) },
      codex: { ...current.providers.codex, ...(incoming.providers?.codex || {}) },
      ollama: { ...current.providers.ollama, ...(incoming.providers?.ollama || {}) },
      nvidia: { ...current.providers.nvidia, ...(incoming.providers?.nvidia || {}) },
    },
    failover: { ...current.failover, ...(incoming.failover || {}) },
    limits: { ...current.limits, ...(incoming.limits || {}), ...validateLimits(incoming.limits) },
    security: mergeSecurity(current.security, incoming.security),
    ui: { ...current.ui, ...(incoming.ui || {}) },
  });

  // Preserve ONLY the DB-stored NVIDIA api_key unless the client explicitly sent a new api_key string
  // (Never persist process.env.NVIDIA_API_KEY into SQLite during unrelated saves).
  // G5: a key belongs to its endpoint. When the endpoint changes and no new key is sent, the stored
  // key is cleared so it is never sent to the new host.
  const incomingNvidiaKey = incoming.providers?.nvidia?.api_key;
  const endpointChanged =
    normalizeEndpoint(merged.providers.nvidia.endpoint) !==
    normalizeEndpoint(current.providers.nvidia.endpoint);
  const plainKey =
    incomingNvidiaKey === undefined
      ? endpointChanged
        ? ''
        : storedNvidiaKey
      : String(incomingNvidiaKey).trim();
  merged.providers.nvidia.api_key = plainKey ? encryptSecret(plainKey) : '';

  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at)
     VALUES ('main', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(merged), nowIso());

  return getAppConfig({ includeSecrets: false });
}

// Backfill empty or legacy models on existing rows (idempotent; legacy label translation lives in
// migrations.mjs v1 and runs once).
try {
  db.exec(`UPDATE seats SET model = 'gemini-4-argon-high' WHERE cli = 'agy' AND (model IS NULL OR model = '' OR model = 'gemini-4-argon')`);
  db.exec(`UPDATE seats SET model = 'claude-opus-5-5' WHERE cli = 'claude' AND (model IS NULL OR model = '')`);
  db.exec(`UPDATE seats SET model = 'o4-mini' WHERE cli = 'codex' AND (model IS NULL OR model = '' OR model = 'codex-o3')`);
} catch {}

export function uid(prefix = 'id') {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

function mapSeatRow(s, projectState = null) {
  const base = {
    ...s,
    phase: s.phase || 'IDLE',
    is_lead: Boolean(s.is_lead),
    has_session: Boolean(s.has_session),
    parent_seat_id: s.parent_seat_id || '',
    is_ephemeral: Boolean(s.is_ephemeral),
    depth: Number(s.depth) || 0,
    ephemeral_project_id: s.ephemeral_project_id || '',
    closed_at: s.closed_at || '',
    pending_roster_notice: s.pending_roster_notice || '',
    can_spawn_subagents:
      s.can_spawn_subagents === undefined || s.can_spawn_subagents === null
        ? true
        : Boolean(s.can_spawn_subagents),
  };
  if (!projectState) return base;
  return {
    ...base,
    // An explicitly stored '' (worktree unavailable) must not fall back to the base seat's path.
    worktree_path: projectState.worktree_path ?? base.worktree_path,
    has_session: Boolean(projectState.has_session),
    session_id: projectState.session_id || '',
    status: projectState.status || 'IDLE',
    phase: projectState.phase || 'IDLE',
    current_action: projectState.current_action || 'Ready (Idle)',
    pending_roster_notice: projectState.pending_roster_notice || '',
    updated_at: projectState.updated_at || base.updated_at,
  };
}

export function ensureProjectSeatStates(projectId, teamId, defaultWorktreePath = '') {
  if (!projectId || !teamId) return;
  const seats = db
    .prepare(`SELECT * FROM seats WHERE team_id = ? AND COALESCE(is_ephemeral, 0) = 0`)
    .all(teamId);
  const now = nowIso();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, updated_at)
     VALUES (?, ?, ?, 0, '', 'IDLE', 'IDLE', 'Ready (Idle)', ?)`
  );
  for (const s of seats) {
    stmt.run(projectId, s.id, defaultWorktreePath || s.worktree_path || '', now);
  }
}

// Only the normalized `security` block of the stored config (no secret decryption), for hot reads.
function readSecurityConfig() {
  let stored = {};
  try {
    const row = db.prepare(`SELECT value_json FROM app_config WHERE key = 'main'`).get();
    if (row?.value_json) stored = JSON.parse(row.value_json);
  } catch {}
  const mode = stored?.security?.permission_mode;
  // Same rule as normalizeStoredConfig: a missing or invalid value is the default of a new config.
  return {
    security: { permission_mode: PERMISSION_MODES.includes(mode) ? mode : DEFAULT_PERMISSION_MODE },
  };
}

// Every seat carries how far its CLI can be confined in the team's effective mode.
function withSeatConfinement(seats, mode) {
  return seats.map((s) => ({ ...s, confinement: seatConfinement(s.cli, mode) }));
}

// Team row fields added in B2 (migration v3), typed for the API. `effective_permission_mode` is
// computed from the team's own mode and the app-wide `security.permission_mode`.
function mapTeamRowFields(t, appConfig) {
  return {
    version: Number(t.version) || 1,
    permission_mode: PERMISSION_MODES.includes(t.permission_mode) ? t.permission_mode : '',
    paused: Boolean(t.paused),
    effective_permission_mode: effectivePermissionMode(t, appConfig),
  };
}

// The LIST calls (getTeams, getProjects) carry only open tasks and open questions; the full recent
// history comes from getTeamTasks / getTeamQuestions (state route). Same sets as the client's
// OPEN_TASK / OPEN_QUESTION and the orchestrator's cancel sweep.
const OPEN_TASK_STATUSES_SQL = `('PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER')`;
const OPEN_QUESTION_STATUSES_SQL = `('PENDING_MANAGER', 'ESCALATED_TO_USER')`;

function mapQuestionRow(q) {
  return {
    ...q,
    escalated_to_user: Boolean(q.escalated_to_user),
    direct_to_user: Boolean(q.direct_to_user),
    origin_question_id: String(q.origin_question_id || ''),
    options: JSON.parse(q.options_json || '[]'),
  };
}

function groupBy(rows, keyOf) {
  const out = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

const scopeKey = (teamId, projectId) => `${teamId}\u0000${projectId || ''}`;

// One query per table for every team / project at once (no per-row queries). SQL keeps the order.
function loadOpenTasksAndQuestions() {
  const tasks = db
    .prepare(`SELECT * FROM tasks WHERE status IN ${OPEN_TASK_STATUSES_SQL} ORDER BY created_at DESC`)
    .all();
  const questions = db
    .prepare(
      `SELECT * FROM questions WHERE status IN ${OPEN_QUESTION_STATUSES_SQL} ORDER BY created_at DESC`
    )
    .all()
    .map(mapQuestionRow);
  return { tasks, questions };
}

function listStats(seats, tasks, questions) {
  return {
    running_seats: seats.filter((s) => s.status === 'RUNNING').length,
    waiting_seats: seats.filter(
      (s) => s.status === 'WAITING_MANAGER' || s.status === 'WAITING_USER'
    ).length,
    active_tasks: tasks.filter(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    ).length,
    escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
  };
}

/** Every team with its persistent seats, open tasks, open questions and assigned projects. */
export function getTeams() {
  const teams = db.prepare(`SELECT * FROM teams ORDER BY created_at DESC`).all();
  const allProjects = db.prepare(`SELECT * FROM projects ORDER BY created_at DESC`).all();
  const appConfig = readSecurityConfig();
  const seatsByTeam = groupBy(
    db
      .prepare(
        `SELECT * FROM seats WHERE COALESCE(is_ephemeral, 0) = 0 ORDER BY team_id, is_lead DESC, name ASC`
      )
      .all(),
    (s) => s.team_id
  );
  const open = loadOpenTasksAndQuestions();
  const tasksByTeam = groupBy(open.tasks, (tk) => tk.team_id);
  const questionsByTeam = groupBy(open.questions, (q) => q.team_id);
  return teams.map((t) => {
    const teamFields = mapTeamRowFields(t, appConfig);
    const seats = withSeatConfinement(
      (seatsByTeam.get(t.id) || []).map((s) => mapSeatRow(s)),
      teamFields.effective_permission_mode
    );
    const tasks = tasksByTeam.get(t.id) || [];
    const questions = questionsByTeam.get(t.id) || [];
    const assignedProjects = allProjects
      .filter((p) => p.team_id === t.id)
      .map((p) => ({
        ...p,
        use_worktrees: Boolean(p.use_worktrees),
      }));
    return {
      ...t,
      ...teamFields,
      use_worktrees: Boolean(t.use_worktrees),
      seats,
      tasks,
      questions,
      assigned_projects: assignedProjects,
      stats: listStats(seats, tasks, questions),
    };
  });
}

/**
 * Every saved project with its team summary, the team's seats as seen in that project (persistent
 * seats plus the project's ephemeral seats, merged with project_seat_states), and the project's
 * open tasks and open questions.
 */
export function getProjects() {
  const projects = db
    .prepare(`SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC`)
    .all();
  const teamsById = new Map(
    db
      .prepare(`SELECT id, name, description, lead_seat_id FROM teams`)
      .all()
      .map((t) => [t.id, t])
  );
  // Same order as getTeamSeats(teamId, projectId); ephemeral seats of every project are filtered
  // per project below.
  const seatsByTeam = groupBy(
    db
      .prepare(
        `SELECT * FROM seats
         WHERE COALESCE(is_ephemeral, 0) = 0 OR COALESCE(ephemeral_project_id, '') != ''
         ORDER BY team_id, COALESCE(is_ephemeral, 0) ASC, COALESCE(depth, 0) ASC, is_lead DESC, name ASC`
      )
      .all(),
    (s) => s.team_id
  );
  const pssByKey = new Map(
    db
      .prepare(`SELECT * FROM project_seat_states`)
      .all()
      .map((r) => [scopeKey(r.project_id, r.seat_id), r])
  );
  const open = loadOpenTasksAndQuestions();
  const tasksByScope = groupBy(open.tasks, (tk) => scopeKey(tk.team_id, tk.project_id));
  const questionsByScope = groupBy(open.questions, (q) => scopeKey(q.team_id, q.project_id));

  return projects.map((p) => {
    const team = p.team_id ? teamsById.get(p.team_id) || null : null;
    const seats = team
      ? (seatsByTeam.get(team.id) || [])
          .filter((s) => !s.is_ephemeral || s.ephemeral_project_id === p.id)
          .map((s) => mapSeatRow(s, pssByKey.get(scopeKey(p.id, s.id)) || null))
      : [];
    const tasks = team ? tasksByScope.get(scopeKey(team.id, p.id)) || [] : [];
    const questions = team ? questionsByScope.get(scopeKey(team.id, p.id)) || [] : [];
    return {
      ...p,
      use_worktrees: Boolean(p.use_worktrees),
      allow_nested_repo: Boolean(p.allow_nested_repo),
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
      tasks,
      questions,
      stats: listStats(seats, tasks, questions),
    };
  });
}

export function getProjectById(projectId) {
  const p = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId);
  if (!p) return null;
  const team = p.team_id ? getTeamById(p.team_id, p.id) : null;
  return {
    ...p,
    use_worktrees: Boolean(p.use_worktrees),
    allow_nested_repo: Boolean(p.allow_nested_repo),
    team,
  };
}

export function getTeamById(teamId, projectId = '') {
  const team = db.prepare(`SELECT * FROM teams WHERE id = ?`).get(teamId);
  if (!team) return null;
  const project = projectId
    ? db.prepare(`SELECT project_path, use_worktrees FROM projects WHERE id = ?`).get(projectId)
    : null;
  const teamFields = mapTeamRowFields(team, readSecurityConfig());
  return {
    ...team,
    ...teamFields,
    project_path: project?.project_path || team.project_path,
    use_worktrees: project ? Boolean(project.use_worktrees) : Boolean(team.use_worktrees),
    seats: withSeatConfinement(getTeamSeats(teamId, projectId), teamFields.effective_permission_mode),
  };
}

export function getTeamSeats(teamId, projectId = '', { includeEphemeral = true } = {}) {
  let rawSeats;
  if (!includeEphemeral) {
    rawSeats = db
      .prepare(
        `SELECT * FROM seats WHERE team_id = ? AND COALESCE(is_ephemeral, 0) = 0 ORDER BY is_lead DESC, name ASC`
      )
      .all(teamId);
  } else if (projectId) {
    rawSeats = db
      .prepare(
        `SELECT * FROM seats
         WHERE team_id = ? AND (COALESCE(is_ephemeral, 0) = 0 OR ephemeral_project_id = ?)
         ORDER BY COALESCE(is_ephemeral, 0) ASC, COALESCE(depth, 0) ASC, is_lead DESC, name ASC`
      )
      .all(teamId, projectId);
  } else {
    rawSeats = db
      .prepare(
        `SELECT * FROM seats
         WHERE team_id = ? AND (COALESCE(is_ephemeral, 0) = 0 OR COALESCE(ephemeral_project_id, '') = '')
         ORDER BY COALESCE(is_ephemeral, 0) ASC, COALESCE(depth, 0) ASC, is_lead DESC, name ASC`
      )
      .all(teamId);
  }

  if (!projectId) {
    return rawSeats.map((s) => mapSeatRow(s));
  }

  const pssRows = db
    .prepare(`SELECT * FROM project_seat_states WHERE project_id = ?`)
    .all(projectId);
  const pssBySeat = new Map(pssRows.map((r) => [r.seat_id, r]));
  return rawSeats.map((s) => mapSeatRow(s, pssBySeat.get(s.id) || null));
}

export function setSeatPendingRosterNotice(seatId, noticeText, projectId = '') {
  const now = nowIso();
  if (projectId) {
    db.prepare(
      `UPDATE project_seat_states SET pending_roster_notice = ?, updated_at = ? WHERE project_id = ? AND seat_id = ?`
    ).run(String(noticeText || ''), now, projectId, seatId);
    return;
  }
  db.prepare(`UPDATE seats SET pending_roster_notice = ?, updated_at = ? WHERE id = ?`).run(
    String(noticeText || ''),
    now,
    seatId
  );
}

export function consumeSeatPendingRosterNotice(seatId, projectId = '') {
  if (!seatId) return '';
  if (projectId) {
    const row = db
      .prepare(`SELECT pending_roster_notice FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
      .get(projectId, seatId);
    const notice = String(row?.pending_roster_notice || '').trim();
    if (notice) {
      db.prepare(
        `UPDATE project_seat_states SET pending_roster_notice = '' WHERE project_id = ? AND seat_id = ?`
      ).run(projectId, seatId);
    }
    return notice;
  }
  const row = db.prepare(`SELECT pending_roster_notice FROM seats WHERE id = ?`).get(seatId);
  const notice = String(row?.pending_roster_notice || '').trim();
  if (notice) {
    db.prepare(`UPDATE seats SET pending_roster_notice = '' WHERE id = ?`).run(seatId);
  }
  return notice;
}

/**
 * Appends one FYI line for a seat's next turn (per project seat state when projectId is set).
 * Never enqueues a turn; consumeSeatPendingFyiNotice hands the lines over exactly once.
 */
export const MAX_PENDING_FYI_LINES = 20;

/** The newest MAX_PENDING_FYI_LINES non-empty lines of `text`, joined by newlines. */
function capFyiLines(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-MAX_PENDING_FYI_LINES).join('\n');
}

/**
 * Appends FYI text (one or more lines) to the seat's pending notice, keeps only the newest
 * MAX_PENDING_FYI_LINES lines. A project-scoped notice for a seat without a project_seat_states row
 * creates that row first (as ensureProjectSeatStates does), because consumeSeatPendingFyiNotice
 * reads exactly that row; a seat that does not exist stores nothing.
 */
function writeSeatPendingFyiNotice(seatId, projectId, build) {
  const now = nowIso();
  if (projectId) {
    let row = db
      .prepare(`SELECT pending_fyi_notice FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
      .get(projectId, seatId);
    if (!row) {
      // (ephemeral sub-agents get their row at creation; a roster seat may not have one yet)
      const seat = db.prepare(`SELECT worktree_path FROM seats WHERE id = ?`).get(seatId);
      if (!seat) return;
      try {
        db.prepare(
          `INSERT OR IGNORE INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, updated_at)
           VALUES (?, ?, ?, 0, '', 'IDLE', 'IDLE', 'Ready (Idle)', ?)`
        ).run(projectId, seatId, seat.worktree_path || '', now);
      } catch {
        return; // the project itself does not exist (foreign key): nothing to attach the notice to
      }
      row = { pending_fyi_notice: '' };
    }
    db.prepare(`UPDATE project_seat_states SET pending_fyi_notice = ?, updated_at = ? WHERE project_id = ? AND seat_id = ?`).run(
      capFyiLines(build(String(row.pending_fyi_notice || ''))),
      now,
      projectId,
      seatId
    );
    return;
  }
  const row = db.prepare(`SELECT pending_fyi_notice FROM seats WHERE id = ?`).get(seatId);
  if (!row) return;
  db.prepare(`UPDATE seats SET pending_fyi_notice = ?, updated_at = ? WHERE id = ?`).run(
    capFyiLines(build(String(row.pending_fyi_notice || ''))),
    now,
    seatId
  );
}

export function appendSeatPendingFyiNotice(seatId, line, projectId = '') {
  const text = String(line || '').trim();
  if (!seatId || !text) return;
  writeSeatPendingFyiNotice(seatId, projectId, (current) => (current.trim() ? `${current}\n${text}` : text));
}

/** Puts notice text consumed by a turn that never succeeded back in front of the pending notice. */
export function restoreSeatPendingFyiNotice(seatId, text, projectId = '') {
  const restored = String(text || '').trim();
  if (!seatId || !restored) return;
  writeSeatPendingFyiNotice(seatId, projectId, (current) => (current.trim() ? `${restored}\n${current}` : restored));
}

export function consumeSeatPendingFyiNotice(seatId, projectId = '') {
  if (!seatId) return '';
  const table = projectId ? 'project_seat_states' : 'seats';
  const where = projectId ? 'project_id = ? AND seat_id = ?' : 'id = ?';
  const args = projectId ? [projectId, seatId] : [seatId];
  const row = db.prepare(`SELECT pending_fyi_notice FROM ${table} WHERE ${where}`).get(...args);
  const notice = String(row?.pending_fyi_notice || '').trim();
  if (notice) db.prepare(`UPDATE ${table} SET pending_fyi_notice = '' WHERE ${where}`).run(...args);
  return notice;
}

export function createEphemeralSubagentSeat({
  teamId,
  projectId = '',
  parentSeat,
  name,
  role,
  cli,
  model,
  systemPrompt = '',
}) {
  const subId = uid('sub');
  const now = nowIso();
  const parentDepth = parentSeat.is_lead ? 1 : Math.max(1, Number(parentSeat.depth) || 1);
  const nextDepth = parentDepth + 1;
  const worktreePath = parentSeat.worktree_path || '';
  // The sub-agent inherits the parent's permission to spawn (mapped boolean or raw 0/1; missing = 1).
  const canSpawn =
    parentSeat.can_spawn_subagents === undefined || parentSeat.can_spawn_subagents === null
      ? 1
      : parentSeat.can_spawn_subagents
        ? 1
        : 0;

  db.prepare(
    `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase, current_action, system_prompt, updated_at, parent_seat_id, is_ephemeral, depth, ephemeral_project_id, closed_at, pending_roster_notice, can_spawn_subagents)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, 'IDLE', 'TASK', 'Spawned by parent agent', ?, ?, ?, 1, ?, ?, '', '', ?)`
  ).run(
    subId,
    teamId,
    name || 'Sub-Agent',
    role || 'Focused Task Sub-Agent',
    cli,
    model || defaultModelForCli(cli),
    worktreePath,
    systemPrompt || '',
    now,
    parentSeat.id,
    nextDepth,
    projectId || '',
    canSpawn
  );

  if (projectId) {
    db.prepare(
      `INSERT OR IGNORE INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, pending_roster_notice, updated_at)
       VALUES (?, ?, ?, 0, '', 'IDLE', 'TASK', 'Spawned by parent agent', '', ?)`
    ).run(projectId, subId, worktreePath, now);
  }

  return getSeatById(subId, projectId);
}

export function closeEphemeralSeat(seatId, projectId = '', summaryAction = 'Completed (closed)') {
  const now = nowIso();
  db.prepare(
    `UPDATE seats SET status = 'CLOSED', phase = 'REPORT', current_action = ?, closed_at = ?, updated_at = ? WHERE id = ?`
  ).run(summaryAction, now, now, seatId);

  if (projectId) {
    db.prepare(
      `UPDATE project_seat_states SET status = 'CLOSED', phase = 'REPORT', current_action = ?, updated_at = ? WHERE project_id = ? AND seat_id = ?`
    ).run(summaryAction, now, projectId, seatId);
  }
  return getSeatById(seatId, projectId);
}

export function getSeatById(seatId, projectId = '') {
  const s = db.prepare(`SELECT * FROM seats WHERE id = ?`).get(seatId);
  if (!s) return null;
  if (!projectId) return mapSeatRow(s);
  const pss = db
    .prepare(`SELECT * FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
    .get(projectId, seatId);
  return mapSeatRow(s, pss || null);
}

const IGNORED_SEAT_MODELS = new Set([
  '<synthetic>',
  'synthetic',
  'unknown',
  'none',
  'null',
  'undefined',
]);

// Same rule as cli-process.mjs `isValidRealModel` (kept here so team-store.mjs does not import the
// process layer).
export function isSafeRealSeatModel(model) {
  if (!model || typeof model !== 'string') return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  if (IGNORED_SEAT_MODELS.has(trimmed.toLowerCase())) return false;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return false;
  return true;
}

export function updateSeatState(
  seatId,
  { status, phase, current_action, has_session, session_id, model, worktree_path, project_id = '' }
) {
  const baseSeat = db.prepare(`SELECT * FROM seats WHERE id = ?`).get(seatId);
  if (!baseSeat) return null;
  const now = nowIso();

  if (model !== undefined && model !== baseSeat.model && isSafeRealSeatModel(model)) {
    db.prepare(`UPDATE seats SET model = ?, updated_at = ? WHERE id = ?`).run(
      model.trim(),
      now,
      seatId
    );
  }

  if (project_id) {
    const existingPss = db
      .prepare(`SELECT * FROM project_seat_states WHERE project_id = ? AND seat_id = ?`)
      .get(project_id, seatId);

    const prevStatus = existingPss?.status ?? baseSeat.status ?? 'IDLE';
    const prevPhase = existingPss?.phase ?? baseSeat.phase ?? 'IDLE';
    const prevAction = existingPss?.current_action ?? baseSeat.current_action ?? 'Ready (Idle)';
    const prevHasSession = existingPss ? Boolean(existingPss.has_session) : Boolean(baseSeat.has_session);
    const prevSessionId = existingPss?.session_id ?? baseSeat.session_id ?? '';
    const prevWorktree = existingPss
      ? existingPss.worktree_path ?? ''
      : baseSeat.worktree_path || '';

    const nextStatus = status ?? prevStatus;
    const nextPhase = phase ?? prevPhase;
    const nextAction = current_action ?? prevAction;
    const nextSession = has_session !== undefined ? (has_session ? 1 : 0) : (prevHasSession ? 1 : 0);
    const nextSessionId = session_id !== undefined ? session_id : prevSessionId;
    const nextWorktree = worktree_path !== undefined ? worktree_path : prevWorktree;

    db.prepare(
      `INSERT INTO project_seat_states (project_id, seat_id, worktree_path, has_session, session_id, status, phase, current_action, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, seat_id) DO UPDATE SET
         worktree_path = excluded.worktree_path,
         has_session = excluded.has_session,
         session_id = excluded.session_id,
         status = excluded.status,
         phase = excluded.phase,
         current_action = excluded.current_action,
         updated_at = excluded.updated_at`
    ).run(
      project_id,
      seatId,
      nextWorktree,
      nextSession,
      nextSessionId,
      nextStatus,
      nextPhase,
      nextAction,
      now
    );

    return getSeatById(seatId, project_id);
  }

  const nextStatus = status ?? baseSeat.status;
  const nextPhase = phase ?? baseSeat.phase ?? 'IDLE';
  const nextAction = current_action ?? baseSeat.current_action;
  const nextSession =
    has_session !== undefined ? (has_session ? 1 : 0) : baseSeat.has_session ? 1 : 0;
  const nextSessionId = session_id !== undefined ? session_id : baseSeat.session_id || '';
  const nextModel =
    model !== undefined && isSafeRealSeatModel(model) ? model.trim() : baseSeat.model || '';
  const nextWorktree = worktree_path !== undefined ? worktree_path : baseSeat.worktree_path || '';
  db.prepare(
    `UPDATE seats SET status = ?, phase = ?, current_action = ?, has_session = ?, session_id = ?, model = ?, worktree_path = ?, updated_at = ? WHERE id = ?`
  ).run(
    nextStatus,
    nextPhase,
    nextAction,
    nextSession,
    nextSessionId,
    nextModel,
    nextWorktree,
    now,
    seatId
  );
  return getSeatById(seatId);
}

export function getTeamTasks(teamId, projectId = '') {
  if (projectId) {
    return db
      .prepare(`SELECT * FROM tasks WHERE team_id = ? AND project_id = ? ORDER BY created_at DESC`)
      .all(teamId, projectId);
  }
  return db.prepare(`SELECT * FROM tasks WHERE team_id = ? ORDER BY created_at DESC`).all(teamId);
}

export function getTaskById(taskId) {
  return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
}

export function getTeamQuestions(teamId, projectId = '') {
  const rows = projectId
    ? db
        .prepare(
          `SELECT * FROM questions WHERE team_id = ? AND project_id = ? ORDER BY created_at DESC`
        )
        .all(teamId, projectId)
    : db
        .prepare(`SELECT * FROM questions WHERE team_id = ? ORDER BY created_at DESC`)
        .all(teamId);

  return rows.map(mapQuestionRow);
}

export function getQuestionById(questionId) {
  const q = db.prepare(`SELECT * FROM questions WHERE id = ?`).get(questionId);
  return q ? mapQuestionRow(q) : null;
}

export function getTeamMessages(teamId, limit = 150, projectId = '') {
  const rows = projectId
    ? db
        .prepare(
          `SELECT * FROM messages WHERE team_id = ? AND project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(teamId, projectId, limit)
    : db
        .prepare(
          `SELECT * FROM messages WHERE team_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
        )
        .all(teamId, limit);

  return rows.reverse().map((m) => ({
    ...m,
    metadata: JSON.parse(m.metadata_json || '{}'),
  }));
}

export function getTeamActivityLogs(teamId, seatId = null, limit = 250, projectId = '') {
  if (seatId && projectId) {
    return db
      .prepare(
        `SELECT * FROM activity_logs WHERE team_id = ? AND project_id = ? AND seat_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(teamId, projectId, seatId, limit)
      .reverse();
  }
  if (seatId) {
    return db
      .prepare(
        `SELECT * FROM activity_logs WHERE team_id = ? AND seat_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(teamId, seatId, limit)
      .reverse();
  }
  if (projectId) {
    return db
      .prepare(
        `SELECT * FROM activity_logs WHERE team_id = ? AND project_id = ? ORDER BY id DESC LIMIT ?`
      )
      .all(teamId, projectId, limit)
      .reverse();
  }
  return db
    .prepare(`SELECT * FROM activity_logs WHERE team_id = ? ORDER BY id DESC LIMIT ?`)
    .all(teamId, limit)
    .reverse();
}

/** Id of the ACTIVE mission of a team + project ('' when none). Indexed lookup. */
export function activeMissionId(teamId, projectId = '') {
  return (
    db
      .prepare(
        `SELECT id FROM missions WHERE team_id = ? AND project_id = ? AND status = 'ACTIVE' ORDER BY started_at DESC LIMIT 1`
      )
      .get(String(teamId || ''), String(projectId || ''))?.id || ''
  );
}

export function insertMessage({
  team_id,
  project_id = '',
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
  const mission_id = activeMissionId(team_id, project_id || '');
  db.prepare(
    `INSERT INTO messages (id, team_id, project_id, sender_type, sender_seat_id, recipient_type, recipient_seat_id, message_type, content, metadata_json, created_at, mission_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    team_id,
    project_id || '',
    sender_type,
    sender_seat_id,
    recipient_type,
    recipient_seat_id,
    message_type,
    content,
    JSON.stringify(metadata),
    created_at,
    mission_id
  );
  return {
    id,
    team_id,
    project_id: project_id || '',
    mission_id,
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
  project_id = '',
  seat_id,
  task_id = '',
  event_type,
  summary,
  raw_text = '',
}) {
  const created_at = nowIso();
  const res = db
    .prepare(
      `INSERT INTO activity_logs (team_id, project_id, seat_id, task_id, event_type, summary, raw_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(team_id, project_id || '', seat_id, task_id, event_type, summary, raw_text, created_at);
  return {
    id: Number(res.lastInsertRowid),
    team_id,
    project_id: project_id || '',
    seat_id,
    task_id,
    event_type,
    summary,
    raw_text,
    created_at,
  };
}

export function pruneActivityLogs(maxPerTeam = 2000) {
  try {
    const teams = db.prepare(`SELECT DISTINCT team_id FROM activity_logs`).all();
    const delStmt = db.prepare(
      `DELETE FROM activity_logs
       WHERE team_id = ?
         AND id NOT IN (
           SELECT id FROM activity_logs WHERE team_id = ? ORDER BY id DESC LIMIT ?
         )`
    );
    for (const row of teams) {
      delStmt.run(row.team_id, row.team_id, maxPerTeam);
    }
  } catch {}
}

/**
 * Persists the team's paused flag (`teams.paused`, migration v3). Returns true when a team row
 * was updated, false for an unknown team. Does not touch `teams.version`: pausing is runtime
 * state, not an edit of the team definition.
 */
export function setTeamPaused(teamId, paused) {
  const res = db
    .prepare(`UPDATE teams SET paused = ? WHERE id = ?`)
    .run(paused ? 1 : 0, String(teamId || ''));
  return Number(res.changes) > 0;
}

/** Ids of every team whose stored paused flag is set (read at startup to restore halt state). */
export function loadPausedTeamIds() {
  return db
    .prepare(`SELECT id FROM teams WHERE COALESCE(paused, 0) = 1 ORDER BY created_at ASC`)
    .all()
    .map((r) => r.id);
}

export function checkpointWal() {
  try {
    db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
  } catch {}
}
