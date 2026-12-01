// F7: a stop scoped to one project must not mark the team stopped while another project is viewed.
import test from 'node:test';
import assert from 'node:assert/strict';

const { haltView, applyTeamHalt } = await import('../src/public/js/team-halt.js');
const { handleRealtimeEvent } = await import('../src/public/js/realtime.js');
const { state } = await import('../src/public/js/state.js');

const fresh = (activeProjectId) => ({
  activeProjectId,
  teams: [{ id: 't1', halted: null }, { id: 't2', halted: null }],
  teamData: { team: { id: 't1', halted: null } },
});

test('F7 halt: a stop event for project A does not mark the team stopped while project B is viewed; a team-wide stop and a pause do', () => {
  // Viewing B, A is stopped: nothing shown for B, list entry remembers A.
  const st = fresh('B');
  assert.equal(applyTeamHalt(st, 't1', 'stopped', 'A'), false);
  assert.equal(haltView(st.teamData.team, 'B').state, 'running');
  assert.equal(st.teamData.team.halted, null);
  assert.deepEqual(st.teams[0].stoppedProjects, ['A']);
  assert.equal(st.teams[0].halted, null);
  // The pure view still shows it for A.
  assert.equal(haltView(st.teams[0], 'A').state, 'stopped');
  assert.equal(haltView(st.teams[0], 'B').state, 'running');
  assert.equal(haltView(st.teams[0]).state, 'running');

  // Viewing A itself: its stop shows, and a scoped resume clears it.
  const a = fresh('A');
  assert.equal(applyTeamHalt(a, 't1', 'stopped', 'A'), true);
  assert.equal(haltView(a.teamData.team, 'A').state, 'stopped');
  applyTeamHalt(a, 't1', null, 'A');
  assert.equal(haltView(a.teamData.team, 'A').state, 'running');
  assert.deepEqual(a.teams[0].stoppedProjects, []);

  // Team-wide stop (no project id) applies to the team everywhere.
  const w = fresh('B');
  assert.equal(applyTeamHalt(w, 't1', 'stopped'), true);
  assert.equal(haltView(w.teamData.team, 'B').state, 'stopped');
  assert.equal(w.teams[0].halted, 'stopped');
  assert.equal(w.teams[1].halted, null);
  // A team-wide resume clears the per-project set too.
  applyTeamHalt(w, 't1', null);
  assert.equal(w.teams[0].halted, null);
  assert.deepEqual(w.teams[0].stoppedProjects, []);

  // A pause is team-wide even when the event carries a project id.
  const p = fresh('B');
  assert.equal(applyTeamHalt(p, 't1', 'paused', 'A'), true);
  assert.equal(haltView(p.teamData.team, 'B').state, 'paused');
  assert.equal(p.teams[0].halted, 'paused');
});

test('F7 halt: TEAM_HALT_CHANGED passes the payload project id through the realtime handler', () => {
  const saved = { teams: state.teams, teamData: state.teamData, proj: state.activeProjectId, team: state.activeTeamId };
  state.teams = [{ id: 't1', halted: null }];
  state.teamData = { team: { id: 't1', halted: null, seats: [] }, tasks: [] };
  state.activeProjectId = 'B';
  state.activeTeamId = 't1';
  try {
    handleRealtimeEvent({
      type: 'TEAM_HALT_CHANGED',
      team_id: 't1',
      payload: { team_id: 't1', project_id: 'A', halted: 'stopped', held_turns: 0 },
    });
    assert.equal(state.teamData.team.halted, null);
    assert.deepEqual(state.teams[0].stoppedProjects, ['A']);
    handleRealtimeEvent({
      type: 'TEAM_HALT_CHANGED',
      team_id: 't1',
      payload: { team_id: 't1', project_id: '', halted: 'stopped', held_turns: 0 },
    });
    assert.equal(state.teamData.team.halted, 'stopped');
  } finally {
    state.teams = saved.teams;
    state.teamData = saved.teamData;
    state.activeProjectId = saved.proj;
    state.activeTeamId = saved.team;
  }
});
