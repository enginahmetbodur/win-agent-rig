// F1-W1: pure Teams Studio selection (E2 — the selected team never jumps to another team).
import test from 'node:test';
import assert from 'node:assert/strict';

const { resolveStudioSelection } = await import('../src/public/js/teams-studio.js');

const seat = (id, extra = {}) => ({ id, name: id, role: '', cli: 'claude', model: 'm', ...extra });
const teamA = { id: 'A', name: 'A', seats: [seat('a-lead', { is_lead: true }), seat('a-1'), seat('a-2')] };
const teamB = {
  id: 'B',
  name: 'B',
  seats: [seat('b-eph', { is_ephemeral: true }), seat('b-lead', { is_lead: true }), seat('b-1'), seat('b-2')],
};
const teams = [teamA, teamB];

test('team B selected with a seat of team A gives (B, first non-lead persistent seat of B)', () => {
  assert.deepEqual(resolveStudioSelection(teams, 'B', 'a-1'), { teamId: 'B', seatId: 'b-1' });
});

test('a valid team and a seat of that team are kept', () => {
  assert.deepEqual(resolveStudioSelection(teams, 'B', 'b-2'), { teamId: 'B', seatId: 'b-2' });
  assert.deepEqual(resolveStudioSelection(teams, 'A', 'a-lead'), { teamId: 'A', seatId: 'a-lead' });
});

test('no seat selected picks the first non-lead persistent seat (ephemeral seats are skipped)', () => {
  assert.deepEqual(resolveStudioSelection(teams, 'B', null), { teamId: 'B', seatId: 'b-1' });
  assert.deepEqual(resolveStudioSelection(teams, 'B', 'b-eph'), { teamId: 'B', seatId: 'b-1' });
});

test('an unknown team falls back to the first team, never to the team owning the seat', () => {
  assert.deepEqual(resolveStudioSelection(teams, 'gone', 'b-2'), { teamId: 'A', seatId: 'a-1' });
});

test('a lead-only team selects its lead; no teams gives nulls', () => {
  const solo = { id: 'S', seats: [seat('s-lead', { is_lead: true })] };
  assert.deepEqual(resolveStudioSelection([solo], 'S', null), { teamId: 'S', seatId: 's-lead' });
  assert.deepEqual(resolveStudioSelection([], 'A', 'a-1'), { teamId: null, seatId: null });
  assert.deepEqual(resolveStudioSelection(null, null, null), { teamId: null, seatId: null });
});

test('resolveStudioSelection is pure (does not touch state)', async () => {
  const { state } = await import('../src/public/js/state.js');
  state.studioSelectedTeamId = 'X';
  state.studioSelectedSeatId = 'Y';
  resolveStudioSelection(teams, 'B', 'a-1');
  assert.equal(state.studioSelectedTeamId, 'X');
  assert.equal(state.studioSelectedSeatId, 'Y');
});
