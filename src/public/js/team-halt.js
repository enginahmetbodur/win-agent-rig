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
 * Pure: what the mission card shows for `team.halted` (`null | 'paused' | 'stopped'`).
 * A paused or stopped team offers Resume; no team cannot toggle.
 */
export function haltView(team) {
  const halted = team && HALT_STATES.has(team.halted) ? team.halted : null;
  return {
    state: halted || 'running',
    buttonKey: halted ? 'btn_resume_team' : 'btn_pause_team',
    pillKey: halted === 'paused' ? 'mission_paused' : halted === 'stopped' ? 'mission_stopped' : null,
    canToggle: Boolean(team),
  };
}

/**
 * Writes `halted` onto the active team (`st.teamData.team`) when its id matches and onto the
 * matching `st.teams` entry. Returns true when the active team changed.
 */
export function applyTeamHalt(st, teamId, halted) {
  if (!st || !teamId) return false;
  const value = HALT_STATES.has(halted) ? halted : null;
  const entry = (st.teams || []).find((tm) => tm && tm.id === teamId);
  if (entry) entry.halted = value;
  const active = st.teamData?.team;
  if (active && active.id === teamId) {
    active.halted = value;
    return true;
  }
  return false;
}
