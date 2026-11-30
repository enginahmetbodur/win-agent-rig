// Teams service (F1-W1): DOM-free, versioned team / seat writes for Teams Studio and the
// quick-create entry points. Every write sends the team's `expected_version`; a 409 throws
// StaleVersionError with the server's current team. Successful writes replace the team in
// `state.teams`, so the next call always reads a fresh version.
import { getRigToken } from './api.js';
import { state, PROVIDER_IDS, escapeHtml } from './state.js';
import { t } from './i18n.js';

export class ValidationError extends Error {
  constructor(code) {
    super(code);
    this.name = 'ValidationError';
    this.code = code;
  }
}

export class TeamApiError extends Error {
  constructor(message, { status = 0, code = '', body = null } = {}) {
    super(message);
    this.name = 'TeamApiError';
    this.status = status;
    this.code = code;
    this.serverMessage = message;
    this.body = body;
  }
}

export class StaleVersionError extends TeamApiError {
  constructor(message, { serverTeam = null, currentVersion = null, body = null } = {}) {
    super(message, { status: 409, code: 'version_conflict', body });
    this.name = 'StaleVersionError';
    this.serverTeam = serverTeam;
    this.currentVersion = currentVersion;
  }
}

const SEAT_PATCH_KEYS = ['name', 'role', 'cli', 'model', 'system_prompt', 'is_lead', 'can_spawn_subagents'];
const MODEL_FETCH_PROVIDERS = new Set(['ollama', 'nvidia']);

/** fetchJson keeps only `error`; team writes need status, code and the 409 body. */
async function request(url, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = typeof document !== 'undefined' ? getRigToken() : '';
  if (token) headers['X-Rig-Token'] = token;
  const res = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) {
    throw new StaleVersionError(data.error || 'Version conflict', {
      serverTeam: data.team || null,
      currentVersion: data.current_version ?? data.team?.version ?? null,
      body: data,
    });
  }
  if (!res.ok || data?.ok === false) {
    throw new TeamApiError(data?.error || t('request_failed'), {
      status: res.status,
      code: data?.code || '',
      body: data,
    });
  }
  return data;
}

// Exported for tests: the body a write sends (`expected_version` only for a known version).
export function withVersion(body, version) {
  return Number.isInteger(version) && version >= 0 ? { ...body, expected_version: version } : body;
}

function findTeam(teamId) {
  return (state.teams || []).find((tm) => tm.id === teamId) || null;
}

const persistentSeats = (team) => (team?.seats || []).filter((s) => !s.is_ephemeral);

/** Replaces (or appends) a server team in state.teams. Returns the team. */
export function applyServerTeam(team) {
  if (!team?.id) return team;
  const list = Array.isArray(state.teams) ? state.teams : [];
  const idx = list.findIndex((tm) => tm.id === team.id);
  state.teams = idx === -1 ? [...list, team] : list.map((tm, i) => (i === idx ? team : tm));
  // The state route's team carries project-scoped seats (git / worktree fields): copy team-level
  // fields only and leave its seats to the next state load (onChanged).
  if (state.teamData?.team?.id === team.id) {
    const meta = {};
    for (const key of ['version', 'name', 'description', 'permission_mode', 'effective_permission_mode', 'halted']) {
      if (team[key] !== undefined) meta[key] = team[key];
    }
    state.teamData = { ...state.teamData, team: { ...state.teamData.team, ...meta } };
  }
  return team;
}

/** Current version of a team in state (read at call time, never cached). */
export function teamVersion(teamId) {
  const v = findTeam(teamId)?.version;
  return Number.isInteger(v) ? v : undefined;
}

/** Translated message for a service error: `err_<code>`, else the server text, else generic. */
export function errorMessage(err) {
  const code = err?.code;
  if (code) {
    const key = `err_${code}`;
    const msg = t(key);
    if (msg && msg !== key) return msg;
  }
  return err?.serverMessage || err?.message || t('request_failed');
}

/** The 4-seat starter roster (lead first; codex / claude fall back to the first enabled CLI). */
export function buildTemplateSeats(isEnabled, getDefaultModel) {
  const primaryCli = PROVIDER_IDS.find((id) => isEnabled(id)) || 'agy';
  const codexOrPrimary = isEnabled('codex') ? 'codex' : primaryCli;
  const claudeOrPrimary = isEnabled('claude') ? 'claude' : primaryCli;
  return [
    {
      name: 'Team Manager (Lead)',
      role: 'Task Analysis, Delegation, Blocker Resolution & Coordination',
      cli: primaryCli,
      model: getDefaultModel(primaryCli),
      is_lead: true,
      can_spawn_subagents: true,
    },
    {
      name: 'System Architect',
      role: 'Codebase Analysis, Architecture Design & Contracts',
      cli: primaryCli,
      model: getDefaultModel(primaryCli),
      is_lead: false,
      can_spawn_subagents: true,
    },
    {
      name: 'Backend Specialist',
      role: 'API Development, Business Logic, Database & Performance',
      cli: codexOrPrimary,
      model: getDefaultModel(codexOrPrimary),
      is_lead: false,
      can_spawn_subagents: true,
    },
    {
      name: 'Frontend Specialist',
      role: 'UI Components, State Management & User Experience',
      cli: claudeOrPrimary,
      model: getDefaultModel(claudeOrPrimary),
      is_lead: false,
      can_spawn_subagents: true,
    },
  ];
}

/** Draft for "+ Add agent" (non-lead, first enabled CLI). */
export function buildNewSeatDraft(isEnabled, getDefaultModel) {
  const cli = PROVIDER_IDS.find((id) => isEnabled(id)) || 'agy';
  return {
    name: 'New Specialist Agent',
    role: 'Software Engineer',
    cli,
    model: getDefaultModel(cli),
    is_lead: false,
    can_spawn_subagents: true,
  };
}

async function configDefaults() {
  const cfg = await import('./config.js');
  return { isEnabled: cfg.isProviderEnabled, getDefaultModel: cfg.getDefaultModel };
}

/**
 * Creates a team from the 4-seat template. `isEnabled` / `getDefaultModel` default to config.js
 * (injectable for tests). Returns the created team (already applied to state.teams).
 */
export async function createTeamFromTemplate({ name, description, isEnabled, getDefaultModel } = {}) {
  const defaults = !isEnabled || !getDefaultModel ? await configDefaults() : {};
  const enabled = isEnabled || defaults.isEnabled;
  const defModel = getDefaultModel || defaults.getDefaultModel;
  const teamName =
    String(name || '').trim() || t('team_default_name', { n: (state.teams || []).length + 1 });
  const res = await request('/api/teams', {
    method: 'POST',
    body: {
      name: teamName,
      description: description ?? t('team_default_desc'),
      seats: buildTemplateSeats(enabled, defModel),
    },
  });
  return applyServerTeam(res.team);
}

/** Client-side clone (no server route): POST a new team with the team id and seat ids stripped. */
export async function cloneTeam(teamId, { name } = {}) {
  const src = findTeam(teamId);
  if (!src) throw new ValidationError('team_not_found');
  const seats = persistentSeats(src).map((s) => ({
    name: s.name,
    role: s.role,
    cli: s.cli,
    model: s.model,
    is_lead: Boolean(s.is_lead),
    system_prompt: s.system_prompt || '',
    ...(s.can_spawn_subagents !== undefined ? { can_spawn_subagents: s.can_spawn_subagents } : {}),
  }));
  const res = await request('/api/teams', {
    method: 'POST',
    body: {
      name: String(name || '').trim() || t('team_clone_name', { name: src.name }),
      description: src.description || '',
      ...(src.permission_mode ? { permission_mode: src.permission_mode } : {}),
      seats,
    },
  });
  return applyServerTeam(res.team);
}

/** PATCH /api/teams/:id (name / description / permission_mode). Returns the updated team. */
export async function saveTeamMeta(teamId, { name, description, permission_mode } = {}, version) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) throw new ValidationError('team_name_required');
  const body = { name: trimmed };
  if (description !== undefined) body.description = String(description ?? '');
  if (permission_mode !== undefined) body.permission_mode = permission_mode;
  const res = await request(`/api/teams/${encodeURIComponent(teamId)}`, {
    method: 'PATCH',
    body: withVersion(body, version),
  });
  return applyServerTeam(res.team);
}

/** PATCH one seat. Only SEAT_PATCH_KEYS are sent; an empty role is sent as ''. Returns { team, seat }. */
export async function patchSeat(teamId, seatId, patch = {}, version) {
  const body = {};
  for (const key of SEAT_PATCH_KEYS) {
    if (patch[key] === undefined) continue;
    body[key] = key === 'name' || key === 'role' ? String(patch[key] ?? '').trim() : patch[key];
  }
  if ('name' in body && !body.name) throw new ValidationError('seat_name_required');
  const res = await request(
    `/api/teams/${encodeURIComponent(teamId)}/seats/${encodeURIComponent(seatId)}`,
    { method: 'PATCH', body: withVersion(body, version) }
  );
  const team = applyServerTeam(res.team);
  return { team, seat: res.seat || (team?.seats || []).find((s) => s.id === seatId) || null };
}

/** Makes a seat the lead; the server demotes the others. */
export function setLead(teamId, seatId, version) {
  return patchSeat(teamId, seatId, { is_lead: true }, version);
}

/** POST a new seat. Returns { team, seat }. */
export async function addSeat(teamId, seatDraft = {}, version) {
  const name = String(seatDraft.name ?? '').trim();
  if (!name) throw new ValidationError('seat_name_required');
  const res = await request(`/api/teams/${encodeURIComponent(teamId)}/seats`, {
    method: 'POST',
    body: withVersion({ seat: { ...seatDraft, name } }, version),
  });
  return { team: applyServerTeam(res.team), seat: res.seat || null };
}

/** DELETE a seat. Refuses the lead (`seat_is_lead`) and the last persistent seat (`seat_last`). */
export async function removeSeat(teamId, seatId, version, team = findTeam(teamId)) {
  const seats = persistentSeats(team);
  const target = seats.find((s) => s.id === seatId);
  if (target?.is_lead) throw new ValidationError('seat_is_lead');
  if (seats.length <= 1) throw new ValidationError('seat_last');
  const qs = Number.isInteger(version) && version >= 0 ? `?expected_version=${version}` : '';
  const res = await request(
    `/api/teams/${encodeURIComponent(teamId)}/seats/${encodeURIComponent(seatId)}${qs}`,
    { method: 'DELETE' }
  );
  return applyServerTeam(res.team);
}

/** DELETE a team (no confirm here; the caller asks). Clears selections that pointed at it. */
export async function deleteTeam(team) {
  if (!team?.id) return false;
  await request(`/api/teams/${encodeURIComponent(team.id)}`, { method: 'DELETE' });
  state.teams = (state.teams || []).filter((tm) => tm.id !== team.id);
  if (state.activeTeamId === team.id) state.activeTeamId = null;
  if (state.studioSelectedTeamId === team.id) {
    state.studioSelectedTeamId = null;
    state.studioSelectedSeatId = null;
  }
  return true;
}

/** GET /api/teams into state.teams (used by the Studio "Reload" after a 409). */
export async function reloadTeams() {
  const res = await request('/api/teams');
  if (Array.isArray(res.teams)) state.teams = res.teams;
  return state.teams;
}

/** Cached provider model ids; ollama / nvidia are probed once via /api/config/test-provider. */
export async function fetchProviderModels(cli) {
  const cached = state.providerModels?.[cli];
  if (Array.isArray(cached) && cached.length > 0) return cached;
  if (!MODEL_FETCH_PROVIDERS.has(cli)) return [];
  try {
    const res = await request('/api/config/test-provider', { method: 'POST', body: { provider: cli } });
    const models = (res.models || [])
      .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || m?.model))
      .filter(Boolean);
    if (models.length > 0) {
      if (!state.providerModels) state.providerModels = {};
      state.providerModels[cli] = models;
    }
    return models;
  } catch {
    return [];
  }
}

/** The one model <option> builder (E9). Selected = `selected` if listed, else the default, else the first. */
export function renderModelOptionsHtml(cli, selected = '', models = [], defaultModel = '') {
  const list = Array.isArray(models) ? models : [];
  const effective =
    selected && list.includes(selected)
      ? selected
      : defaultModel && list.includes(defaultModel)
      ? defaultModel
      : list[0] || '';
  const opts = list
    .map((m) => `<option value="${escapeHtml(m)}"${m === effective ? ' selected' : ''}>${escapeHtml(m)}</option>`)
    .join('');
  return `${opts}<option value="__custom__">${escapeHtml(t('model_custom_option'))}</option>`;
}
