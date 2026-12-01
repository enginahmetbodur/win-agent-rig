// Team pause / resume: server calls and the pure view model for the mission card controls.
// DOM-free: workspace.js renders, realtime.js applies TEAM_HALT_CHANGED.
import { fetchJson } from './api.js';

const HALT_STATES = new Set(['paused', 'stopped']);

function teamUrl(teamId, action) {
  return `/api/teams/${encodeURIComponent(teamId)}/${action}`;
}

/** POST /api/teams/:id/pause → `{ ok, team_id, halted: 'paused', held_turns }`. */
export async function pauseTeam(teamId) {
  return fetchJson(teamUrl(teamId, 'pause'), { method: 'POST' });
}

/** POST /api/teams/:id/resume → `{ ok, team_id, halted: null, released_turns }`. */
export async function resumeTeam(teamId) {
  return fetchJson(teamUrl(teamId, 'resume'), { method: 'POST' });
}

/**
 * Pure: the mission card / team card guard badge for a team's effective permission mode.
 * `bypass` -> kind 'bypass'; `guarded` with at least one non-ephemeral seat that is not confined
 * (`confinement === 'none'`) -> 'partial' with those seat names; anything else -> 'none'.
 */
export function guardBadgeFor(team) {
  const mode = team?.effective_permission_mode;
  if (mode === 'bypass') return { kind: 'bypass', names: [] };
  if (mode === 'guarded') {
    const names = (Array.isArray(team?.seats) ? team.seats : [])
      .filter((s) => s && !s.is_ephemeral && s.confinement === 'none')
      .map((s) => s.name || s.id || '');
    if (names.length > 0) return { kind: 'partial', names };
  }
  return { kind: 'none', names: [] };
}

/**
 * Pure: the small tag next to a seat's CLI name. Nothing in bypass mode or when the server does not
 * report `confinement`. Returns `{ key, tone }` (i18n key, 'muted' | 'warn') or null.
 */
export function seatConfinementTag(seat, effectiveMode) {
  if (!seat || effectiveMode === 'bypass') return null;
  if (seat.confinement === 'none') return { key: 'seat_not_confined', tone: 'muted' };
  if (seat.confinement === 'unsupported') return { key: 'seat_unsupported', tone: 'warn' };
  return null;
}

/**
 * Pure: what the mission card shows for `team.halted` (`null | 'paused' | 'stopped'`).
 * A paused or stopped team offers Resume; no team cannot toggle.
 */
export function haltView(team, projectId = '') {
  let halted = team && HALT_STATES.has(team.halted) ? team.halted : null;
  // A stop given for one project (team.stoppedProjects) shows only while that project is viewed.
  if (!halted && team && projectId && Array.isArray(team.stoppedProjects) && team.stoppedProjects.includes(projectId)) {
    halted = 'stopped';
  }
  return {
    state: halted || 'running',
    buttonKey: halted ? 'btn_resume_team' : 'btn_pause_team',
    pillKey: halted === 'paused' ? 'mission_paused' : halted === 'stopped' ? 'mission_stopped' : null,
    canToggle: Boolean(team),
  };
}

/**
 * Applies a halt change. Without `projectId` (team-wide stop / resume) and for every pause, `halted`
 * is written onto the active team (`st.teamData.team`) and the matching `st.teams` entry. A stop or
 * resume scoped to a project only records that project in `stoppedProjects` of the list entry, and
 * changes the active team's shown state only when that project is the one being viewed
 * (`st.teamData.team.halted` is what /state computed for the viewed project).
 * Returns true when the active team changed.
 */
export function applyTeamHalt(st, teamId, halted, projectId = '') {
  if (!st || !teamId) return false;
  const value = HALT_STATES.has(halted) ? halted : null;
  const scoped = Boolean(projectId) && value !== 'paused';
  const entry = (st.teams || []).find((tm) => tm && tm.id === teamId);
  const active = st.teamData?.team;
  const isActive = Boolean(active && active.id === teamId);
  if (!scoped) {
    if (entry) {
      entry.halted = value;
      if (!value) entry.stoppedProjects = [];
    }
    if (isActive) {
      active.halted = value;
      if (!value) active.stoppedProjects = [];
    }
    return isActive;
  }
  const record = (tm) => {
    const set = new Set(Array.isArray(tm.stoppedProjects) ? tm.stoppedProjects : []);
    if (value === 'stopped') set.add(projectId);
    else set.delete(projectId);
    tm.stoppedProjects = [...set];
  };
  if (entry) record(entry);
  if (!isActive) return false;
  record(active);
  if (!st.activeProjectId || st.activeProjectId === projectId) {
    active.halted = value;
    return true;
  }
  return false;
}
