// Team and seat persistence (B2 / E5-E6).
//
// Every write follows the same order: validate -> BEGIN IMMEDIATE -> writes plus
// `teams.version = version + 1` -> COMMIT -> only then side effects (stop removed seats, remove their
// worktrees without --force, roster notification, workspace prep). A throw before COMMIT rolls the
// transaction back, so nothing changes.
//
// Errors are `Error` objects with a `code` property and an HTTP-free message:
//   invalid_id, team_name_required, seats_required, multiple_leads, invalid_model,
//   invalid_permission_mode, duplicate_seat_id, seat_id_taken, team_not_found, seat_not_found,
//   lead_required, version_conflict (also carries `current_version` and `team`).
//
// Keep this module's top level free of evaluated imported values: other server modules may import
// it inside an import cycle (orchestrator.mjs -> ... -> team-store.mjs -> orchestrator.mjs).
import path from 'node:path';
import {
  db,
  uid,
  nowIso,
  SUPPORTED_PROVIDERS,
  PROVIDER_MODEL_CATALOG,
  PERMISSION_MODES,
  defaultModelForCli,
  getTeamById,
  getSeatById,
  ensureProjectSeatStates,
  effectivePermissionMode,
  isSafeRealSeatModel,
  AGY_MODEL_ALIASES,
  closeEphemeralSeat,
} from './db.mjs';
import { assertSafeId, assertSafeModel } from './security.mjs';
import { stopSeatProcess, notifyTeamRosterChanged } from './orchestrator.mjs';
import { assertNotUncPath, cleanupSeatWorktreeAsync } from './workspace.mjs';
import { revokeSeatTokens } from './seat-tokens.mjs';

export { effectivePermissionMode, AGY_MODEL_ALIASES };

const SEAT_DEFAULT_NAME = 'Specialist Agent';
const SEAT_DEFAULT_ROLE = 'Software Engineer';

// ---- workspace prep hook ----------------------------------------------------------------------

let prepScheduler = null;

/**
 * Registers the function that schedules workspace prep for a team's project after a committed
 * write: `fn(teamId, project)` with `project = {id, project_path, use_worktrees, ...}`.
 * index.mjs `createAppServer` must call this before seeding default teams. `null` disables prep.
 */
export function setTeamPrepScheduler(fn) {
  prepScheduler = typeof fn === 'function' ? fn : null;
}

// ---- helpers ----------------------------------------------------------------------------------

function storeError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function safeId(value, label) {
  try {
    return assertSafeId(value, label);
  } catch (err) {
    throw storeError('invalid_id', err.message);
  }
}

function normalizeCli(cli) {
  return SUPPORTED_PROVIDERS.includes(cli) ? cli : 'agy';
}

function normalizePermissionMode(value) {
  const mode = value === null ? '' : String(value);
  if (mode !== '' && !PERMISSION_MODES.includes(mode)) {
    throw storeError('invalid_permission_mode', `Unknown permission mode "${mode}"`);
  }
  return mode;
}

/**
 * Validates a seat model for its CLI and returns the trimmed model.
 * agy: the model must be in PROVIDER_MODEL_CATALOG.agy or AGY_MODEL_ALIASES.
 * Every other CLI: the model must pass `assertSafeModel` and be a real (non-placeholder) name.
 */
export function validateSeatModel(cli, model) {
  const m = String(model ?? '').trim();
  if (cli === 'agy') {
    if (PROVIDER_MODEL_CATALOG.agy.includes(m) || Object.hasOwn(AGY_MODEL_ALIASES, m)) return m;
    throw storeError('invalid_model', `Model "${m}" is not available for agy`);
  }
  let safe;
  try {
    safe = assertSafeModel(m);
  } catch (err) {
    throw storeError('invalid_model', err.message);
  }
  if (!isSafeRealSeatModel(safe)) {
    throw storeError('invalid_model', `Model "${m}" is not a usable model name for ${cli}`);
  }
  return safe;
}

function toFlag(value, fallback) {
  if (value === undefined || value === null) return fallback ? 1 : 0;
  return value ? 1 : 0;
}

// undefined -> skip the check; anything else is compared as a number (a non-number never matches).
function checkVersion(teamRow, expectedVersion) {
  if (expectedVersion === undefined) return;
  const expected = expectedVersion === null || expectedVersion === '' ? NaN : Number(expectedVersion);
  const current = teamRow ? Number(teamRow.version) || 1 : 0;
  if (expected !== current) {
    throw storeError('version_conflict', `Team was changed elsewhere (current version ${current})`, {
      current_version: current,
      team: teamRow ? getTeamById(teamRow.id) : null,
    });
  }
}

function runInTransaction(work) {
  db.exec('BEGIN IMMEDIATE');
  let result;
  try {
    result = work();
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
  return result;
}

function loadTeamRow(teamId) {
  return db.prepare(`SELECT * FROM teams WHERE id = ?`).get(teamId) || null;
}

function requireTeamRow(teamId) {
  const row = loadTeamRow(teamId);
  if (!row) throw storeError('team_not_found', `Team ${teamId} not found`);
  return row;
}

function loadPersistentSeat(teamId, seatId) {
  return (
    db
      .prepare(`SELECT * FROM seats WHERE id = ? AND team_id = ? AND COALESCE(is_ephemeral, 0) = 0`)
      .get(seatId, teamId) || null
  );
}

function bumpVersion(teamId) {
  db.prepare(`UPDATE teams SET version = COALESCE(version, 1) + 1 WHERE id = ?`).run(teamId);
}

function assignedProjects(teamId) {
  return db
    .prepare(`SELECT id, project_path, use_worktrees FROM projects WHERE team_id = ?`)
    .all(teamId);
}

// Inside the transaction: the seat's worktree paths, collected before its rows are deleted.
function collectSeatWorktrees(seat, projectPath, projects) {
  const out = [];
  if (seat.worktree_path) out.push({ projectPath, worktreePath: seat.worktree_path });
  const stmt = db.prepare(
    `SELECT worktree_path FROM project_seat_states WHERE project_id = ? AND seat_id = ?`
  );
  for (const p of projects) {
    const pss = stmt.get(p.id, seat.id);
    if (pss?.worktree_path) out.push({ projectPath: p.project_path, worktreePath: pss.worktree_path });
  }
  return out;
}

function deleteSeatRows(teamId, seatId) {
  db.prepare(`DELETE FROM project_seat_states WHERE seat_id = ?`).run(seatId);
  db.prepare(`DELETE FROM seats WHERE id = ? AND team_id = ?`).run(seatId, teamId);
}

function rosterEntry(s) {
  return { id: s.id, name: s.name, role: s.role, cli: s.cli, model: s.model, is_lead: Boolean(s.is_lead) };
}

// ---- after-COMMIT side effects (each one isolated: a failure never undoes the committed write) --

/**
 * Stops removed seats (synchronously) and removes their worktrees on the async git runner, so a
 * large removal never blocks the event loop. A dirty worktree is kept rather than force-removed
 * (E5). Returns a promise (never rejects) of the kept ones as `[{ seat_id, worktree_path, reason }]`.
 */
function stopAndCleanRemovedSeats(removed) {
  for (const { seat } of removed) {
    try {
      stopSeatProcess(seat.id);
    } catch (err) {
      console.error('[TEAM STORE] stop seat failed', seat.id, err?.message || err);
    }
    revokeSeatTokens({ seatId: seat.id });
    stopEphemeralDescendants(seat.id);
  }
  return cleanupRemovedWorktrees(removed);
}

async function cleanupRemovedWorktrees(removed) {
  const kept = [];
  for (const { seat, worktrees } of removed) {
    for (const w of worktrees) {
      try {
        const result = await cleanupSeatWorktreeAsync(w.projectPath, w.worktreePath, { force: false });
        if (isKeptWorktree(result) && !kept.some((k) => k.worktree_path === w.worktreePath)) {
          kept.push({ seat_id: seat.id, worktree_path: w.worktreePath, reason: result.reason });
        }
      } catch (err) {
        console.error('[TEAM STORE] worktree cleanup failed', w.worktreePath, err?.message || err);
      }
    }
  }
  return kept;
}

/**
 * L2: the ephemeral sub-agents spawned (directly or transitively) by a removed seat are stopped,
 * their tokens revoked and their rows closed; they must not keep acting on the bus.
 */
function stopEphemeralDescendants(seatId) {
  const childStmt = db.prepare(
    `SELECT id FROM seats WHERE parent_seat_id = ? AND COALESCE(is_ephemeral, 0) = 1`
  );
  const seen = new Set();
  const pending = [seatId];
  while (pending.length > 0) {
    const parentId = pending.pop();
    for (const { id } of childStmt.all(parentId)) {
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(id);
      try {
        stopSeatProcess(id);
      } catch (err) {
        console.error('[TEAM STORE] stop sub-agent failed', id, err?.message || err);
      }
      revokeSeatTokens({ seatId: id });
      closeEphemeralSeat(id, '', 'Closed: parent seat removed');
    }
  }
}

/**
 * True when a non-force cleanup left a real worktree in place. 'invalid_path' means the path is
 * not a seat worktree at all (e.g. a lead seat that works in the project directory): nothing kept.
 */
export function isKeptWorktree(result) {
  return Boolean(result) && result.removed === false && result.reason !== 'invalid_path';
}

/**
 * Attaches `keptWorktrees` (a promise of the kept list) to a store result without changing its
 * JSON shape; a route awaits it before answering.
 */
function withKeptWorktrees(result, kept) {
  if (result && typeof result === 'object') {
    Object.defineProperty(result, 'keptWorktrees', { value: kept, enumerable: false });
  }
  return result;
}

function notifyRoster(teamId, addedSeats, removedSeats) {
  if (addedSeats.length === 0 && removedSeats.length === 0) return;
  try {
    notifyTeamRosterChanged({ teamId, addedSeats, removedSeats });
  } catch (err) {
    console.error('[TEAM STORE] roster notify failed', teamId, err?.message || err);
  }
}

function schedulePrep(teamId, projects) {
  if (!prepScheduler) return;
  for (const p of projects) {
    try {
      prepScheduler(teamId, { ...p, use_worktrees: Boolean(p.use_worktrees) });
    } catch (err) {
      console.error('[TEAM STORE] workspace prep scheduling failed', teamId, err?.message || err);
    }
  }
}

// ---- seat normalisation -------------------------------------------------------------------------

// `storedSeats` (id -> {cli, model}) lets an unchanged seat keep its stored model without
// re-validation: the run-time path (updateSeatState) can record a CLI-reported model name that the
// save-time rules reject, and echoing an unchanged roster back must not fail on it.
function normalizeSeatInput(s, { requireId = false, storedSeats = null } = {}) {
  if (!s || typeof s !== 'object') throw storeError('invalid_id', 'Seat must be an object');
  const hasId = s.id !== undefined && s.id !== null && String(s.id).trim() !== '';
  if (requireId && !hasId) throw storeError('invalid_id', 'Seat id is required');
  const id = hasId ? safeId(s.id, 'seat_id') : '';
  const cli = normalizeCli(s.cli);
  const rawModel = s.model === undefined || s.model === null || String(s.model).trim() === ''
    ? defaultModelForCli(cli)
    : s.model;
  const stored = id && storedSeats ? storedSeats.get(id) : null;
  const unchanged = Boolean(stored) && stored.cli === cli && stored.model === rawModel;
  return {
    id,
    name: s.name ? String(s.name) : SEAT_DEFAULT_NAME,
    role: s.role ? String(s.role) : SEAT_DEFAULT_ROLE,
    cli,
    model: unchanged ? stored.model : validateSeatModel(cli, rawModel),
    is_lead: Boolean(s.is_lead),
    system_prompt: s.system_prompt,
    can_spawn_subagents: s.can_spawn_subagents,
  };
}

// ---- saveTeam -------------------------------------------------------------------------------------

/**
 * Creates or fully replaces a team and its persistent roster (the POST /api/teams body).
 * `expectedVersion === undefined` skips the version check; for a team that does not exist yet the
 * current version is 0.
 */
export function saveTeam(payload, { expectedVersion } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  // ---- validate (no writes) ----
  const hasId = p.id !== undefined && p.id !== null && String(p.id).trim() !== '';
  const teamId = hasId ? safeId(p.id, 'team_id') : uid('team');
  const name = String(p.name ?? '').trim();
  if (!name) throw storeError('team_name_required', 'Team name is required');
  const rawSeats = Array.isArray(p.seats) ? p.seats : [];
  if (rawSeats.length === 0) throw storeError('seats_required', 'A team needs at least one seat');
  const permissionMode =
    p.permission_mode === undefined ? undefined : normalizePermissionMode(p.permission_mode);
  // M2: a UNC project path would make git / fs calls contact a remote host.
  try {
    assertNotUncPath(p.project_path);
  } catch (err) {
    throw storeError('unc_path_rejected', err.message);
  }

  const storedSeats = new Map(
    db
      .prepare(`SELECT id, cli, model FROM seats WHERE team_id = ? AND COALESCE(is_ephemeral, 0) = 0`)
      .all(teamId)
      .map((r) => [r.id, r])
  );
  const seats = rawSeats.map((s) => normalizeSeatInput(s, { storedSeats }));
  const leadCount = seats.filter((s) => s.is_lead).length;
  if (leadCount > 1) throw storeError('multiple_leads', 'A team can have only one lead seat');
  if (leadCount === 0) seats[0].is_lead = true;
  for (const s of seats) if (!s.id) s.id = uid('seat');
  const seen = new Set();
  for (const s of seats) {
    if (seen.has(s.id)) throw storeError('duplicate_seat_id', `Seat id ${s.id} is used twice`);
    seen.add(s.id);
  }

  // ---- transaction ----
  const now = nowIso();
  const outcome = runInTransaction(() => {
    const existing = loadTeamRow(teamId);
    checkVersion(existing, expectedVersion);

    const takenStmt = db.prepare(`SELECT team_id, COALESCE(is_ephemeral, 0) AS is_ephemeral FROM seats WHERE id = ?`);
    for (const s of seats) {
      const owner = takenStmt.get(s.id);
      if (owner && owner.team_id !== teamId) {
        throw storeError('seat_id_taken', `Seat id ${s.id} belongs to another team`);
      }
      // L3: an ephemeral sub-agent row with this id exists (the roster only lists persistent seats).
      if (owner && owner.is_ephemeral) {
        throw storeError('seat_id_taken', `Seat id ${s.id} is used by a sub-agent`);
      }
    }

    const projectPath = p.project_path
      ? path.resolve(p.project_path)
      : existing?.project_path || '';
    const useWorktrees =
      p.use_worktrees !== undefined ? (p.use_worktrees !== false ? 1 : 0) : existing ? (existing.use_worktrees ? 1 : 0) : 1;
    const description =
      p.description !== undefined ? String(p.description) : existing?.description || '';
    const nextMode = permissionMode !== undefined ? permissionMode : existing?.permission_mode || '';
    const leadSeatId = seats.find((s) => s.is_lead).id;

    if (existing) {
      db.prepare(
        `UPDATE teams SET name = ?, description = ?, project_path = ?, use_worktrees = ?, permission_mode = ?,
           lead_seat_id = ?, version = COALESCE(version, 1) + 1
         WHERE id = ?`
      ).run(name, description, projectPath, useWorktrees, nextMode, leadSeatId, teamId);
    } else {
      db.prepare(
        `INSERT INTO teams (id, name, description, project_path, lead_seat_id, use_worktrees, created_at, permission_mode, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`
      ).run(teamId, name, description, projectPath, leadSeatId, useWorktrees, now, nextMode);
    }

    const existingSeats = existing
      ? db.prepare(`SELECT * FROM seats WHERE team_id = ? AND COALESCE(is_ephemeral, 0) = 0`).all(teamId)
      : [];
    const existingById = new Map(existingSeats.map((s) => [s.id, s]));
    const addedSeats = [];

    for (const s of seats) {
      const prev = existingById.get(s.id);
      if (prev) {
        db.prepare(
          `UPDATE seats SET name = ?, role = ?, cli = ?, model = ?, is_lead = ?, system_prompt = ?,
             can_spawn_subagents = ?, updated_at = ?
           WHERE id = ? AND team_id = ?`
        ).run(
          s.name,
          s.role,
          s.cli,
          s.model,
          s.is_lead ? 1 : 0,
          s.system_prompt !== undefined ? String(s.system_prompt ?? '') : prev.system_prompt || '',
          toFlag(s.can_spawn_subagents, prev.can_spawn_subagents ?? 1),
          now,
          s.id,
          teamId
        );
      } else {
        db.prepare(
          `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase,
             current_action, system_prompt, can_spawn_subagents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'IDLE', 'IDLE', 'Ready (Idle)', ?, ?, ?)`
        ).run(
          s.id,
          teamId,
          s.name,
          s.role,
          s.cli,
          s.model,
          s.is_lead ? 1 : 0,
          projectPath,
          String(s.system_prompt ?? ''),
          toFlag(s.can_spawn_subagents, true),
          now
        );
        if (existing) addedSeats.push(rosterEntry(s));
      }
    }

    // Only persistent seats the user removed from this team are deleted.
    const projects = assignedProjects(teamId);
    const removed = [];
    for (const old of existingSeats) {
      if (seen.has(old.id)) continue;
      removed.push({ seat: old, worktrees: collectSeatWorktrees(old, projectPath, projects) });
      deleteSeatRows(teamId, old.id);
    }

    for (const proj of projects) ensureProjectSeatStates(proj.id, teamId, proj.project_path);
    return { addedSeats, removed, projects, existed: Boolean(existing) };
  });

  // ---- after COMMIT ----
  const kept = stopAndCleanRemovedSeats(outcome.removed);
  if (outcome.existed) {
    notifyRoster(teamId, outcome.addedSeats, outcome.removed.map((r) => r.seat));
  }
  schedulePrep(teamId, outcome.projects);
  return withKeptWorktrees(getTeamById(teamId), kept);
}

// ---- patchTeamMeta --------------------------------------------------------------------------------

/** Changes name / description / permission_mode only. Never touches seats. */
export function patchTeamMeta(teamId, { name, description, permission_mode } = {}, { expectedVersion } = {}) {
  const id = safeId(teamId, 'team_id');
  let nextName;
  if (name !== undefined) {
    nextName = String(name ?? '').trim();
    if (!nextName) throw storeError('team_name_required', 'Team name is required');
  }
  const nextMode = permission_mode === undefined ? undefined : normalizePermissionMode(permission_mode);

  runInTransaction(() => {
    const row = requireTeamRow(id);
    checkVersion(row, expectedVersion);
    db.prepare(
      `UPDATE teams SET name = ?, description = ?, permission_mode = ?, version = COALESCE(version, 1) + 1 WHERE id = ?`
    ).run(
      nextName !== undefined ? nextName : row.name,
      description !== undefined ? String(description ?? '') : row.description || '',
      nextMode !== undefined ? nextMode : row.permission_mode || '',
      id
    );
  });
  return getTeamById(id);
}

// ---- addSeat --------------------------------------------------------------------------------------

/** Adds one persistent seat. `is_lead: true` demotes the current lead; a team without a lead gets this seat as lead. */
export function addSeat(teamId, seat, { expectedVersion } = {}) {
  const id = safeId(teamId, 'team_id');
  const s = normalizeSeatInput(seat);
  if (!s.id) s.id = uid('seat');
  const now = nowIso();

  const outcome = runInTransaction(() => {
    const row = requireTeamRow(id);
    checkVersion(row, expectedVersion);
    if (db.prepare(`SELECT 1 FROM seats WHERE id = ?`).get(s.id)) {
      throw storeError('seat_id_taken', `Seat id ${s.id} already exists`);
    }
    const hasLead = Boolean(
      db.prepare(`SELECT 1 FROM seats WHERE team_id = ? AND is_lead = 1 AND COALESCE(is_ephemeral, 0) = 0`).get(id)
    );
    const isLead = s.is_lead || !hasLead;
    if (isLead) {
      db.prepare(`UPDATE seats SET is_lead = 0, updated_at = ? WHERE team_id = ? AND is_lead = 1`).run(now, id);
    }
    db.prepare(
      `INSERT INTO seats (id, team_id, name, role, cli, model, is_lead, worktree_path, has_session, status, phase,
         current_action, system_prompt, can_spawn_subagents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'IDLE', 'IDLE', 'Ready (Idle)', ?, ?, ?)`
    ).run(
      s.id,
      id,
      s.name,
      s.role,
      s.cli,
      s.model,
      isLead ? 1 : 0,
      row.project_path || '',
      String(s.system_prompt ?? ''),
      toFlag(s.can_spawn_subagents, true),
      now
    );
    db.prepare(
      `UPDATE teams SET lead_seat_id = CASE WHEN ? = 1 THEN ? ELSE lead_seat_id END, version = COALESCE(version, 1) + 1 WHERE id = ?`
    ).run(isLead ? 1 : 0, s.id, id);
    const projects = assignedProjects(id);
    for (const proj of projects) ensureProjectSeatStates(proj.id, id, proj.project_path);
    return { projects, entry: rosterEntry({ ...s, is_lead: isLead }) };
  });

  notifyRoster(id, [outcome.entry], []);
  schedulePrep(id, outcome.projects);
  return { team: getTeamById(id), seat: getSeatById(s.id) };
}

// ---- patchSeat ------------------------------------------------------------------------------------

const PATCHABLE_SEAT_FIELDS = ['name', 'role', 'cli', 'model', 'system_prompt', 'is_lead', 'can_spawn_subagents'];

/**
 * Changes any of name, role, cli, model, system_prompt, is_lead, can_spawn_subagents.
 * `is_lead: true` demotes the old lead; `is_lead: false` on the lead -> lead_required.
 * A cli change resets the seat's sessions; without a model in the patch the new cli's default is used.
 */
export function patchSeat(teamId, seatId, patch, { expectedVersion } = {}) {
  const id = safeId(teamId, 'team_id');
  const sid = safeId(seatId, 'seat_id');
  const body = patch && typeof patch === 'object' ? patch : {};
  const fields = Object.fromEntries(PATCHABLE_SEAT_FIELDS.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  const now = nowIso();

  const outcome = runInTransaction(() => {
    const row = requireTeamRow(id);
    const prev = loadPersistentSeat(id, sid);
    if (!prev) throw storeError('seat_not_found', `Seat ${sid} not found in team ${id}`);
    checkVersion(row, expectedVersion);

    const cli = fields.cli !== undefined ? normalizeCli(fields.cli) : prev.cli;
    const cliChanged = cli !== prev.cli;
    let model = prev.model;
    if (fields.model !== undefined && String(fields.model ?? '').trim() !== '') {
      model = validateSeatModel(cli, fields.model);
    } else if (cliChanged || fields.model !== undefined) {
      model = defaultModelForCli(cli);
    }

    let isLead = Boolean(prev.is_lead);
    if (fields.is_lead !== undefined) {
      if (!fields.is_lead && prev.is_lead) {
        throw storeError('lead_required', 'The lead seat cannot be demoted; promote another seat instead');
      }
      isLead = Boolean(fields.is_lead);
    }
    if (isLead && !prev.is_lead) {
      db.prepare(`UPDATE seats SET is_lead = 0, updated_at = ? WHERE team_id = ? AND is_lead = 1`).run(now, id);
      db.prepare(`UPDATE teams SET lead_seat_id = ? WHERE id = ?`).run(sid, id);
    }

    db.prepare(
      `UPDATE seats SET name = ?, role = ?, cli = ?, model = ?, system_prompt = ?, is_lead = ?, can_spawn_subagents = ?,
         updated_at = ? WHERE id = ? AND team_id = ?`
    ).run(
      fields.name !== undefined ? String(fields.name || SEAT_DEFAULT_NAME) : prev.name,
      fields.role !== undefined ? String(fields.role || SEAT_DEFAULT_ROLE) : prev.role,
      cli,
      model,
      fields.system_prompt !== undefined ? String(fields.system_prompt ?? '') : prev.system_prompt || '',
      isLead ? 1 : 0,
      toFlag(fields.can_spawn_subagents, prev.can_spawn_subagents ?? 1),
      now,
      sid,
      id
    );
    if (cliChanged) {
      db.prepare(`UPDATE seats SET has_session = 0, session_id = '' WHERE id = ?`).run(sid);
      db.prepare(`UPDATE project_seat_states SET has_session = 0, session_id = '', updated_at = ? WHERE seat_id = ?`).run(now, sid);
    }
    bumpVersion(id);
    return { cliChanged, projects: cliChanged ? assignedProjects(id) : [] };
  });

  // A cli change rewrites the seat's per-cli workspace files (mcp config, instructions).
  schedulePrep(id, outcome.projects);
  return { team: getTeamById(id), seat: getSeatById(sid) };
}

// ---- deleteSeat -----------------------------------------------------------------------------------

/** Deletes one persistent seat. The lead cannot be deleted (lead_required). */
export function deleteSeat(teamId, seatId, { expectedVersion } = {}) {
  const id = safeId(teamId, 'team_id');
  const sid = safeId(seatId, 'seat_id');

  const outcome = runInTransaction(() => {
    const row = requireTeamRow(id);
    const seat = loadPersistentSeat(id, sid);
    if (!seat) throw storeError('seat_not_found', `Seat ${sid} not found in team ${id}`);
    checkVersion(row, expectedVersion);
    if (seat.is_lead) {
      throw storeError('lead_required', 'The lead seat cannot be deleted; promote another seat first');
    }
    const worktrees = collectSeatWorktrees(seat, row.project_path, assignedProjects(id));
    deleteSeatRows(id, sid);
    bumpVersion(id);
    return { removed: [{ seat, worktrees }] };
  });

  const kept = stopAndCleanRemovedSeats(outcome.removed);
  notifyRoster(id, [], outcome.removed.map((r) => r.seat));
  return withKeptWorktrees(getTeamById(id), kept);
}
