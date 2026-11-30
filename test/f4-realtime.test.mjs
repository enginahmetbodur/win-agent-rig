// F4: realtime render batching, capped upserts and WebSocket reconnect backoff (pure helpers).
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  visibleParts,
  upsertCapped,
  handleRealtimeEvent,
  holdRealtimeEvents,
  releaseRealtimeEvents,
  MESSAGE_CAP,
  ACTIVITY_LOG_CAP,
} = await import('../src/public/js/realtime.js');
const { nextReconnectDelay, RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER } = await import(
  '../src/public/js/ws.js'
);
const { state } = await import('../src/public/js/state.js');

const ALL = ['header', 'mission', 'lanes', 'graph', 'inbox', 'tasks', 'matrix', 'inspector', 'chat'];
const sorted = (set) => [...set].sort();

// ---- visibleParts ---------------------------------------------------------------

test('visibleParts: workspace tab in lanes mode renders mission and lanes, not graph', () => {
  const out = visibleParts(ALL, { centerTab: 'graph', workspaceMode: 'lanes', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['chat', 'header', 'inbox', 'lanes', 'mission']);
});

test('visibleParts: workspace tab in graph mode renders mission and graph, not lanes', () => {
  const out = visibleParts(ALL, { centerTab: 'graph', workspaceMode: 'graph', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['chat', 'graph', 'header', 'inbox', 'mission']);
});

test('visibleParts: matrix tab renders matrix and the always-on parts only', () => {
  const out = visibleParts(ALL, { centerTab: 'matrix', workspaceMode: 'graph', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['chat', 'header', 'inbox', 'matrix']);
});

test('visibleParts: tasks tab renders tasks and the always-on parts only', () => {
  const out = visibleParts(ALL, { centerTab: 'tasks', workspaceMode: 'lanes', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['chat', 'header', 'inbox', 'tasks']);
});

test('visibleParts: teams tab renders no center view', () => {
  const out = visibleParts(ALL, { centerTab: 'teams', workspaceMode: 'lanes', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['chat', 'header', 'inbox']);
});

test('visibleParts: inspector renders only while open, on any tab', () => {
  for (const centerTab of ['graph', 'teams', 'matrix', 'tasks']) {
    assert.ok(visibleParts(['inspector'], { centerTab, workspaceMode: 'graph', inspectorOpen: true }).has('inspector'));
    assert.equal(
      visibleParts(['inspector'], { centerTab, workspaceMode: 'graph', inspectorOpen: false }).has('inspector'),
      false
    );
  }
});

test('visibleParts: unknown part names are dropped', () => {
  const out = visibleParts(['header', 'bogus'], { centerTab: 'graph', workspaceMode: 'graph', inspectorOpen: false });
  assert.deepEqual(sorted(out), ['header']);
});

// ---- upsertCapped ---------------------------------------------------------------

test('upsertCapped: replaces an entry with the same id in place', () => {
  const list = [{ id: 1, v: 'a' }, { id: 2, v: 'b' }];
  const out = upsertCapped(list, { id: 1, v: 'z' }, 10);
  assert.equal(out, list, 'same array reference');
  assert.deepEqual(list, [{ id: 1, v: 'z' }, { id: 2, v: 'b' }]);
});

test('upsertCapped: appends a new id at the end', () => {
  const list = [{ id: 1 }];
  upsertCapped(list, { id: 2 }, 10);
  assert.deepEqual(list.map((x) => x.id), [1, 2]);
});

test('upsertCapped: an item without id is appended', () => {
  const list = [{ id: 1 }];
  upsertCapped(list, { v: 'no id' }, 10);
  assert.equal(list.length, 2);
});

test('upsertCapped: trims the oldest entries from the front when over the cap', () => {
  const list = [];
  for (let i = 1; i <= 7; i += 1) upsertCapped(list, { id: i }, 5);
  assert.deepEqual(list.map((x) => x.id), [3, 4, 5, 6, 7]);
});

test('upsertCapped: caps are 500 messages and 1000 activity logs', () => {
  assert.equal(MESSAGE_CAP, 500);
  assert.equal(ACTIVITY_LOG_CAP, 1000);
});

// ---- nextReconnectDelay ---------------------------------------------------------

test('nextReconnectDelay: stays within ±20 % of the 1 s → 15 s exponential curve', () => {
  assert.equal(RECONNECT_BASE_MS, 1000);
  assert.equal(RECONNECT_MAX_MS, 15000);
  assert.equal(RECONNECT_JITTER, 0.2);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const nominal = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt);
    for (const r of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const d = nextReconnectDelay(attempt, () => r);
      assert.ok(d >= Math.floor(nominal * 0.8), `attempt ${attempt} r ${r}: ${d} >= ${nominal * 0.8}`);
      assert.ok(d <= Math.ceil(nominal * 1.2), `attempt ${attempt} r ${r}: ${d} <= ${nominal * 1.2}`);
    }
  }
  // The jittered value never exceeds cap + 20 %.
  assert.ok(nextReconnectDelay(50, () => 0.999999) <= 18000);
});

test('nextReconnectDelay: grows with the attempt number until the cap', () => {
  const mid = () => 0.5; // zero jitter
  assert.equal(nextReconnectDelay(0, mid), 1000);
  assert.equal(nextReconnectDelay(1, mid), 2000);
  assert.equal(nextReconnectDelay(2, mid), 4000);
  assert.equal(nextReconnectDelay(3, mid), 8000);
  assert.equal(nextReconnectDelay(4, mid), 15000);
  assert.equal(nextReconnectDelay(20, mid), 15000);
});

test('nextReconnectDelay: invalid attempts are treated as the first attempt', () => {
  assert.equal(nextReconnectDelay(-3, () => 0.5), 1000);
  assert.equal(nextReconnectDelay(Number.NaN, () => 0.5), 1000);
});

// ---- handleRealtimeEvent --------------------------------------------------------

function withStubState(fn) {
  const keys = ['teamData', 'activeTeamId', 'activeProjectId', 'savedProjects', 'selectedSeatId', 'centerTab'];
  const prev = Object.fromEntries(keys.map((k) => [k, state[k]]));
  try {
    state.savedProjects = [];
    state.activeTeamId = 'team-1';
    state.activeProjectId = 'proj-1';
    state.selectedSeatId = null;
    state.centerTab = 'teams';
    state.teamData = {
      team: { id: 'team-1', seats: [{ id: 's1', name: 'Lead', status: 'IDLE' }] },
      tasks: [],
      questions: [],
      messages: [],
      activity_logs: [],
    };
    fn();
  } finally {
    for (const k of keys) state[k] = prev[k];
  }
}

const msg = (id, content = 'hi') => ({
  id,
  sender_type: 'SEAT',
  sender_seat_id: 's1',
  recipient_type: 'SEAT',
  recipient_seat_id: 's2',
  message_type: 'CHAT',
  content,
});

test('handleRealtimeEvent: a duplicate NEW_MESSAGE does not create a second entry', () => {
  withStubState(() => {
    const evt = { team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('m1') };
    handleRealtimeEvent(evt);
    handleRealtimeEvent(evt);
    handleRealtimeEvent({ ...evt, payload: msg('m1', 'edited') });
    assert.equal(state.teamData.messages.length, 1);
    assert.equal(state.teamData.messages[0].content, 'edited');
  });
});

test('handleRealtimeEvent: activity logs and tasks are deduplicated by id', () => {
  withStubState(() => {
    const log = { id: 'l1', seat_id: 's1', text: 'x' };
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'ACTIVITY_LOG', payload: log });
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'ACTIVITY_LOG', payload: log });
    assert.equal(state.teamData.activity_logs.length, 1);

    const task = { id: 't1', title: 'A', status: 'QUEUED' };
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'TASK_UPDATED', payload: task });
    handleRealtimeEvent({
      team_id: 'team-1',
      project_id: 'proj-1',
      type: 'TASK_UPDATED',
      payload: { ...task, status: 'DONE' },
    });
    assert.equal(state.teamData.tasks.length, 1);
    assert.equal(state.teamData.tasks[0].status, 'DONE');
  });
});

test('handleRealtimeEvent: messages are capped at 500', () => {
  withStubState(() => {
    for (let i = 0; i < 520; i += 1) {
      handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg(`m${i}`) });
    }
    assert.equal(state.teamData.messages.length, 500);
    assert.equal(state.teamData.messages[0].id, 'm20');
  });
});

test('handleRealtimeEvent: events of another team or project leave teamData untouched', () => {
  withStubState(() => {
    handleRealtimeEvent({ team_id: 'team-2', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('x1') });
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-9', type: 'NEW_MESSAGE', payload: msg('x2') });
    handleRealtimeEvent({
      team_id: 'team-2',
      project_id: 'proj-2',
      type: 'TASK_UPDATED',
      payload: { id: 't9', title: 'Other' },
    });
    assert.equal(state.teamData.messages.length, 0);
    assert.equal(state.teamData.tasks.length, 0);
  });
});

test('holdRealtimeEvents/releaseRealtimeEvents: buffered events apply once after the snapshot', () => {
  withStubState(() => {
    holdRealtimeEvents();
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('b1') });
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('b2') });
    assert.equal(state.teamData.messages.length, 0, 'held, not applied');
    // The snapshot already contains b1; the replay must not duplicate it.
    state.teamData.messages = [msg('b1')];
    const replayed = releaseRealtimeEvents();
    assert.equal(replayed, 2);
    assert.deepEqual(state.teamData.messages.map((m) => m.id), ['b1', 'b2']);
    // Released: later events apply immediately.
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('b3') });
    assert.equal(state.teamData.messages.length, 3);
  });
});

test('holdRealtimeEvents nests: only the last release replays', () => {
  withStubState(() => {
    holdRealtimeEvents();
    holdRealtimeEvents();
    handleRealtimeEvent({ team_id: 'team-1', project_id: 'proj-1', type: 'NEW_MESSAGE', payload: msg('n1') });
    assert.equal(releaseRealtimeEvents(), 0, 'inner release keeps buffering');
    assert.equal(state.teamData.messages.length, 0);
    assert.equal(releaseRealtimeEvents(), 1);
    assert.deepEqual(state.teamData.messages.map((m) => m.id), ['n1']);
  });
});

test('upsertCapped: an older updated_at does not overwrite a newer stored entry', () => {
  const list = [{ id: 'q1', status: 'ANSWERED', updated_at: '2026-11-30T10:05:00Z' }];
  upsertCapped(list, { id: 'q1', status: 'ESCALATED_TO_USER', updated_at: '2026-11-30T10:00:00Z' }, 10);
  assert.equal(list[0].status, 'ANSWERED');
  upsertCapped(list, { id: 'q1', status: 'CLOSED', updated_at: '2026-11-30T10:06:00Z' }, 10);
  assert.equal(list[0].status, 'CLOSED');
});

test('upsertCapped: prepend puts new items first and trims from the back', () => {
  const list = [];
  for (let i = 1; i <= 4; i += 1) upsertCapped(list, { id: i }, 3, { prepend: true });
  assert.deepEqual(list.map((x) => x.id), [4, 3, 2]);
});
