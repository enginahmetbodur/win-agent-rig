// Versioned, run-once data migrations.
//
// The idempotent CREATE TABLE / ALTER TABLE baseline in db.mjs runs on every start. Everything here
// runs exactly once per database: `schema_version` holds a single row with the last applied version.
// To add a migration, append `{ v: <next>, up(db) { ... } }` to MIGRATIONS. Guard column adds with
// `hasColumn` so a database that already has the column (from an older baseline) still migrates.

import { SHARED_TEAM_PROTOCOL } from './default-teams.mjs';

/** The protocol line of the current wording that starts with `prefix` ('' when absent). */
function protocolLine(prefix) {
  return SHARED_TEAM_PROTOCOL.split('\n').find((l) => l.startsWith(prefix)) || '';
}

// [old text, current text] pairs for migration v7.
const PROTOCOL_TEXT_UPDATES = [
  [
    '- Subagents do not spawn further agents and do not commit. You stay accountable: read and verify what they return before you use it.',
    [protocolLine('- Nesting stops at depth'), protocolLine('- Subagents do not commit.')]
      .filter(Boolean)
      .join('\n'),
  ],
  [
    '- Delegate only as your role prompt allows. Give',
    (protocolLine('- Delegate only as your role prompt allows').match(/^.*? Give/) || [''])[0],
  ],
];

export function hasColumn(db, table, column) {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((c) => c.name === column);
}

export const MIGRATIONS = [
  {
    // v1: translate the legacy Turkish default labels once. Patterns are Turkish-only, so English
    // names such as "Backend Lead" are never rewritten.
    v: 1,
    up(db) {
      db.exec(`UPDATE seats SET current_action = 'Ready (Idle)' WHERE current_action IN ('Hazır (Idle)', 'Tamamlandı / Beklemede', 'Oturum sıfırlandı (Hazır)', 'Proje bağlandı (Hazır)', 'Proje dizini güncellendi (Hazır)')`);
      db.exec(`UPDATE seats SET current_action = '✅ Task completed and reported' WHERE current_action LIKE '%Görevi tamamladı%'`);
      db.exec(`UPDATE teams SET name = 'Core Engineering Squad (Default)', description = 'Full-stack software engineering, architecture, UI, and QA squad' WHERE name LIKE '%Core Mühendislik%'`);
      db.exec(`UPDATE projects SET name = REPLACE(name, ' Projesi', ' Project') WHERE name LIKE '% Projesi'`);
      db.exec(`UPDATE seats SET name = 'Team Manager (Engineering Manager)', role = 'Task Analysis, Delegation, Blocker Resolution & Product Owner Coordination' WHERE is_lead = 1 AND name LIKE '%Takım Yöneticisi%'`);
      db.exec(`UPDATE seats SET name = 'System Architect & Researcher', role = 'Codebase Analysis, Architecture Design & Service Contracts' WHERE name LIKE '%Sistem Mimarı%'`);
    },
  },
  {
    // v2: assign legacy rows that have no project_id to the first project of their team.
    v: 2,
    up(db) {
      const projects = db
        .prepare(`SELECT id, team_id FROM projects WHERE team_id != '' ORDER BY created_at ASC`)
        .all();
      const firstProjByTeam = new Map();
      for (const p of projects) {
        if (!firstProjByTeam.has(p.team_id)) firstProjByTeam.set(p.team_id, p.id);
      }
      for (const table of ['tasks', 'questions', 'messages', 'activity_logs']) {
        const stmt = db.prepare(
          `UPDATE ${table} SET project_id = ? WHERE team_id = ? AND (project_id IS NULL OR project_id = '')`
        );
        for (const [teamId, projectId] of firstProjByTeam) stmt.run(projectId, teamId);
      }
    },
  },
  {
    // v3: team concurrency token, per-team permission mode ('' = inherit the app setting) and the
    // paused flag (enforced from wave 4 on).
    v: 3,
    up(db) {
      if (!hasColumn(db, 'teams', 'version')) {
        db.exec(`ALTER TABLE teams ADD COLUMN version INTEGER NOT NULL DEFAULT 1`);
      }
      if (!hasColumn(db, 'teams', 'permission_mode')) {
        db.exec(`ALTER TABLE teams ADD COLUMN permission_mode TEXT NOT NULL DEFAULT ''`);
      }
      if (!hasColumn(db, 'teams', 'paused')) {
        db.exec(`ALTER TABLE teams ADD COLUMN paused INTEGER NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    // v4: per-seat permission to start rig sub-agents (enforced from wave 4 on).
    v: 4,
    up(db) {
      if (!hasColumn(db, 'seats', 'can_spawn_subagents')) {
        db.exec(`ALTER TABLE seats ADD COLUMN can_spawn_subagents INTEGER NOT NULL DEFAULT 1`);
      }
    },
  },
  {
    // v5: timeline fields (B3 / R6). Nullable, no backfill: existing rows stay NULL. They are
    // stamped by the triggers that db.mjs `ensureRowTriggers` installs.
    v: 5,
    up(db) {
      for (const [table, column] of [
        ['tasks', 'started_at'],
        ['tasks', 'completed_at'],
        ['seats', 'created_at'],
      ]) {
        if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    },
  },
  {
    // v6: the owner confirmed a project that lies inside another repository (allow_nested_repo).
    // Projects saved before keep 0: they get no worktrees and their worker seats report the error.
    v: 6,
    up(db) {
      const hasProjects = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'`).get();
      if (hasProjects && !hasColumn(db, 'projects', 'allow_nested_repo')) {
        db.exec(`ALTER TABLE projects ADD COLUMN allow_nested_repo INTEGER NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    // v7: databases seeded before wave 4 still hold the old subagent protocol text in their seat
    // prompts. Replace exactly the old sentences with the current wording; rows without them are
    // untouched, so running it again changes nothing.
    v: 7,
    up(db) {
      if (!hasColumn(db, 'seats', 'system_prompt')) return;
      const stmt = db.prepare(
        `UPDATE seats SET system_prompt = REPLACE(system_prompt, ?, ?) WHERE instr(system_prompt, ?) > 0`
      );
      for (const [oldText, newText] of PROTOCOL_TEXT_UPDATES) {
        if (oldText && newText && !newText.includes(oldText)) stmt.run(oldText, newText, oldText);
      }
    },
  },
  {
    // v8: questions a seat asks the user directly (ask-user) and the forwarded-question link
    // (ask-manager forward_question_id). Existing rows keep 0 / ''. Seats also get a pending FYI
    // notice, kept apart from pending_roster_notice so a roster change never overwrites it.
    v: 8,
    up(db) {
      const hasTable = (name) =>
        Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
      if (hasTable('questions')) {
        if (!hasColumn(db, 'questions', 'direct_to_user')) {
          db.exec(`ALTER TABLE questions ADD COLUMN direct_to_user INTEGER NOT NULL DEFAULT 0`);
        }
        if (!hasColumn(db, 'questions', 'origin_question_id')) {
          db.exec(`ALTER TABLE questions ADD COLUMN origin_question_id TEXT NOT NULL DEFAULT ''`);
        }
      }
      for (const table of ['seats', 'project_seat_states']) {
        if (hasTable(table) && !hasColumn(db, table, 'pending_fyi_notice')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN pending_fyi_notice TEXT NOT NULL DEFAULT ''`);
        }
      }
    },
  },
  {
    // v9: mission records. A mission starts with a user chat message to an idle team + project and
    // ends when that team + project is idle again (missions.mjs). Messages, tasks and questions
    // created meanwhile carry its id (db.mjs triggers / insertMessage); older rows keep ''.
    v: 9,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS missions (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          goal_message_id TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL DEFAULT '',
          result_message_id TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_missions_scope ON missions(team_id, project_id, status);
      `);
      for (const table of ['messages', 'tasks', 'questions']) {
        const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
        if (exists && !hasColumn(db, table, 'mission_id')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN mission_id TEXT NOT NULL DEFAULT ''`);
        }
      }
    },
  },
  {
    // v10: usage per seat turn (turn_usage) and the mission limit state. limit_hit names the limit
    // that paused the mission ('' = none); limit_extensions counts the resumes after a limit pause
    // (the allowance is configured x (1 + limit_extensions)).
    v: 10,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS turn_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          team_id TEXT NOT NULL,
          project_id TEXT NOT NULL DEFAULT '',
          mission_id TEXT NOT NULL DEFAULT '',
          seat_id TEXT NOT NULL DEFAULT '',
          cli TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          started_at TEXT NOT NULL,
          ended_at TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cached_tokens INTEGER,
          cost_usd REAL,
          attempts INTEGER NOT NULL DEFAULT 0,
          outcome TEXT NOT NULL DEFAULT 'ok'
        );
        CREATE INDEX IF NOT EXISTS idx_turn_usage_mission ON turn_usage(mission_id);
        CREATE INDEX IF NOT EXISTS idx_turn_usage_scope ON turn_usage(team_id, project_id, started_at);
      `);
      const hasMissions = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'missions'`).get();
      if (hasMissions) {
        if (!hasColumn(db, 'missions', 'limit_hit')) {
          db.exec(`ALTER TABLE missions ADD COLUMN limit_hit TEXT NOT NULL DEFAULT ''`);
        }
        if (!hasColumn(db, 'missions', 'limit_extensions')) {
          db.exec(`ALTER TABLE missions ADD COLUMN limit_extensions INTEGER NOT NULL DEFAULT 0`);
        }
      }
    },
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.v), 0);

export function getSchemaVersion(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL)`
  );
  return Number(db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get()?.v) || 0;
}

/**
 * Applies every pending migration in version order, each in its own write transaction, and
 * returns the resulting schema version. The version is re-read inside the transaction, so two
 * processes opening the same database at once cannot apply a migration twice.
 * A failing migration is rolled back and its error is thrown; earlier migrations stay applied.
 */
export function runMigrations(db, migrations = MIGRATIONS) {
  let current = getSchemaVersion(db);
  const pending = [...migrations].filter((m) => m.v > current).sort((a, b) => a.v - b.v);
  for (const m of pending) {
    db.exec('BEGIN IMMEDIATE');
    try {
      current = Number(db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get()?.v) || 0;
      if (m.v > current) {
        m.up(db);
        db.exec(`DELETE FROM schema_version`);
        db.prepare(`INSERT INTO schema_version (version, applied_at) VALUES (?, ?)`).run(
          m.v,
          new Date().toISOString()
        );
        current = m.v;
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw new Error(`Migration v${m.v} failed: ${err.message}`, { cause: err });
    }
  }
  return current;
}
