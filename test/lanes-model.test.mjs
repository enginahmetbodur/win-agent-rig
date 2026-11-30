import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLaneModel,
  buildMissionSummary,
  chooseTickStep,
} from '../src/public/js/lanes-model.js';

const MIN = 60_000;
const BASE = Date.parse('2026-11-30T10:00:00.000Z');
const iso = (offsetMs) => new Date(BASE + offsetMs).toISOString();

function seat(id, extra = {}) {
  return {
    id,
    name: id,
    cli: 'claude',
    status: 'IDLE',
    is_lead: 0,
    is_ephemeral: 0,
    parent_seat_id: '',
    closed_at: '',
    current_action: '',
    updated_at: iso(0),
    ...extra,
  };
}

function teamData({ seats = [], tasks = [], questions = [], messages = [], activity_logs = [] } = {}) {
  return { team: { id: 'team-1', name: 'Team', seats }, tasks, questions, messages, activity_logs };
}

function userMsg(offsetMs, content = 'Build the audit log') {
  return { sender_type: 'USER', sender_seat_id: '', message_type: 'CHAT', content, created_at: iso(offsetMs) };
}

function assignMsg(offsetMs, from = 'lead', to = 'dev') {
  return {
    sender_type: 'SEAT',
    sender_seat_id: from,
    recipient_seat_id: to,
    message_type: 'TASK_ASSIGN',
    created_at: iso(offsetMs),
  };
}

function rowOf(model, seatId) {
  return model.rows.find((r) => r.seatId === seatId);
}

function assertBarGeometry(model) {
  for (const row of model.rows) {
    for (const bar of row.bars) {
      assert.ok(bar.leftPct >= 0, `${bar.kind} left ${bar.leftPct} >= 0`);
      assert.ok(bar.widthPct > 0, `${bar.kind} width ${bar.widthPct} > 0`);
      assert.ok(bar.leftPct <= 100, `${bar.kind} left ${bar.leftPct} <= 100`);
      assert.ok(bar.widthPct <= 100, `${bar.kind} width ${bar.widthPct} <= 100`);
      assert.ok(bar.leftPct + bar.widthPct <= 100 + 1e-9, `${bar.kind} right edge <= 100`);
    }
    if (row.connector) {
      assert.ok(row.connector.leftPct >= 0 && row.connector.leftPct + row.connector.widthPct <= 100 + 1e-9);
    }
  }
  for (const tick of model.ticks) {
    assert.ok(tick.leftPct >= 0 && tick.leftPct <= 100, `tick ${tick.leftPct} in 0-100`);
  }
}

test('empty team gives no rows and a 10-minute minimum span', () => {
  const now = BASE + 30 * MIN;
  const model = buildLaneModel(teamData(), { nowMs: now });
  assert.deepEqual(model.rows, []);
  assert.ok(model.t1 - model.t0 >= 10 * MIN);
  assert.equal(model.t1 - model.t0, 10 * MIN);

  const none = buildLaneModel(null, { nowMs: now });
  assert.deepEqual(none.rows, []);
  assert.equal(none.t1 - none.t0, 10 * MIN);
});

test('lead with a USER message and three TASK_ASSIGN within 60 s gives one plan bar and one 3x dispatch bar', () => {
  const now = BASE + 20 * MIN;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1, status: 'IDLE' }), seat('dev')],
    messages: [
      userMsg(0),
      assignMsg(2 * MIN),
      assignMsg(2 * MIN + 20_000),
      assignMsg(2 * MIN + 50_000),
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  const lead = rowOf(model, 'lead');
  assert.ok(lead.isLead);
  assert.equal(model.rows[0].seatId, 'lead', 'lead row comes first');

  const plans = lead.bars.filter((b) => b.kind === 'plan');
  const dispatches = lead.bars.filter((b) => b.kind === 'dispatch');
  assert.equal(plans.length, 1);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].label, '3×');
  assert.equal(plans[0].startMs, BASE);
  assert.equal(plans[0].endMs, BASE + 2 * MIN);
  assert.ok(dispatches[0].widthPct >= 3, 'dispatch has a 3% minimum width');
  assert.equal(model.t0, BASE - MIN, 't0 is one minute before the mission start');
  assertBarGeometry(model);
});

test('dispatch messages more than 60 s apart form separate bars', () => {
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev')],
    messages: [userMsg(0), assignMsg(1 * MIN), assignMsg(5 * MIN)],
  });
  const model = buildLaneModel(data, { nowMs: BASE + 20 * MIN });
  const dispatches = rowOf(model, 'lead').bars.filter((b) => b.kind === 'dispatch');
  assert.deepEqual(dispatches.map((b) => b.label), ['1×', '1×']);
});

test('an IN_PROGRESS task gives a task bar ending at nowMs and keeps the span live', () => {
  const now = BASE + 25 * MIN;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev', { status: 'RUNNING' })],
    messages: [userMsg(0), assignMsg(1 * MIN)],
    tasks: [
      {
        id: 'task-1',
        title: 'Interceptor',
        status: 'IN_PROGRESS',
        assigned_seat_id: 'dev',
        created_at: iso(1 * MIN),
        updated_at: iso(3 * MIN),
      },
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  const bar = rowOf(model, 'dev').bars.find((b) => b.kind === 'task');
  assert.ok(bar);
  assert.equal(bar.endMs, now);
  assert.equal(bar.startMs, BASE + 1 * MIN);
  assert.equal(bar.label, 'Interceptor');
  assert.equal(bar.refId, 'task-1');
  assert.equal(model.t1, now, 't1 is now while work is open');
  assert.ok(rowOf(model, 'lead').connector, 'lead connector is drawn while tasks are open');
  assertBarGeometry(model);
});

test('started_at / completed_at win over created_at / updated_at when present', () => {
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev')],
    messages: [userMsg(0)],
    tasks: [
      {
        id: 'task-1',
        title: 'Schema',
        status: 'COMPLETED',
        assigned_seat_id: 'dev',
        created_at: iso(1 * MIN),
        started_at: iso(2 * MIN),
        updated_at: iso(9 * MIN),
        completed_at: iso(8 * MIN),
      },
    ],
  });
  const model = buildLaneModel(data, { nowMs: BASE + 30 * MIN });
  const bar = rowOf(model, 'dev').bars.find((b) => b.kind === 'task');
  assert.equal(bar.startMs, BASE + 2 * MIN);
  assert.equal(bar.endMs, BASE + 8 * MIN);
});

test('a COMPLETED task gives a bar ending at updated_at and a closed span ends one minute after the last event', () => {
  const now = BASE + 60 * MIN;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev')],
    messages: [userMsg(0)],
    tasks: [
      {
        id: 'task-1',
        title: 'Schema ADR',
        status: 'COMPLETED',
        assigned_seat_id: 'dev',
        created_at: iso(2 * MIN),
        updated_at: iso(14 * MIN),
      },
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  const bar = rowOf(model, 'dev').bars.find((b) => b.kind === 'task');
  assert.equal(bar.endMs, BASE + 14 * MIN);
  assert.equal(model.t1, BASE + 15 * MIN);
  assert.equal(rowOf(model, 'lead').connector, null, 'no connector once every task is closed');
  assertBarGeometry(model);
});

test('a PENDING task becomes a review bar pinned to the right edge', () => {
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('qa')],
    messages: [userMsg(0)],
    tasks: [
      { id: 'task-q', title: 'Review & tests', status: 'PENDING', assigned_seat_id: 'qa', created_at: iso(1 * MIN), updated_at: iso(1 * MIN) },
    ],
  });
  const model = buildLaneModel(data, { nowMs: BASE + 20 * MIN });
  const bar = rowOf(model, 'qa').bars[0];
  assert.equal(bar.kind, 'review');
  assert.equal(bar.widthPct, 8);
  assert.equal(bar.leftPct, 92);
});

test('an open ESCALATED_TO_USER question gives a strong question bar and flags the row waiting', () => {
  const now = BASE + 20 * MIN;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev', { status: 'WAITING_USER' }), seat('qa')],
    messages: [userMsg(0)],
    questions: [
      { id: 'q-1', from_seat_id: 'dev', to_seat_id: '', status: 'ESCALATED_TO_USER', created_at: iso(10 * MIN), answered_at: '' },
      { id: 'q-2', from_seat_id: 'qa', to_seat_id: 'lead', status: 'ANSWERED', created_at: iso(2 * MIN), answered_at: iso(4 * MIN) },
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  const dev = rowOf(model, 'dev');
  const q = dev.bars.find((b) => b.kind === 'question');
  assert.ok(q);
  assert.equal(q.strong, true);
  assert.equal(q.endMs, now);
  assert.equal(dev.isWaiting, true);
  assert.equal(dev.tone, 'waiting');

  const qa = rowOf(model, 'qa');
  const answered = qa.bars.find((b) => b.kind === 'question');
  assert.equal(answered.strong, false);
  assert.equal(answered.endMs, BASE + 4 * MIN);
  assert.equal(qa.isWaiting, false);
  assertBarGeometry(model);
});

test('a closed ephemeral seat is not a row; an open one sits right after its parent', () => {
  const now = BASE + 20 * MIN;
  const data = teamData({
    seats: [
      seat('lead', { is_lead: 1 }),
      seat('dev'),
      seat('qa'),
      seat('scout', { is_ephemeral: 1, parent_seat_id: 'dev', status: 'RUNNING', current_action: 'Scan DbSets' }),
      seat('gone', { is_ephemeral: 1, parent_seat_id: 'dev', status: 'CLOSED', closed_at: iso(5 * MIN) }),
      seat('gone2', { is_ephemeral: 1, parent_seat_id: 'dev', status: 'CLOSED', closed_at: '' }),
    ],
    messages: [userMsg(0)],
    activity_logs: [
      { seat_id: 'scout', event_type: 'TOOL', created_at: iso(9 * MIN) },
      { seat_id: 'scout', event_type: 'THOUGHT', created_at: iso(7 * MIN) },
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  const ids = model.rows.map((r) => r.seatId);
  assert.deepEqual(ids, ['lead', 'dev', 'scout', 'qa']);
  const scout = rowOf(model, 'scout');
  assert.equal(scout.isSubagent, true);
  assert.equal(scout.bars.length, 1);
  assert.equal(scout.bars[0].kind, 'subagent');
  assert.equal(scout.bars[0].label, 'Scan DbSets');
  assert.equal(scout.bars[0].startMs, BASE + 7 * MIN, 'earliest activity log is the spawn time');
  assert.equal(scout.bars[0].endMs, now);
  assertBarGeometry(model);
});

test('reports, old tasks outside the window and unordered messages', () => {
  const now = BASE + 20 * MIN;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('dev')],
    // DESC order on purpose: the latest USER message must still be found.
    messages: [
      { sender_type: 'SEAT', sender_seat_id: 'dev', message_type: 'REPORT', created_at: iso(19 * MIN) },
      userMsg(5 * MIN, 'Second mission\nmore detail'),
      userMsg(-120 * MIN, 'First mission'),
    ],
    tasks: [
      { id: 'old', title: 'Old', status: 'COMPLETED', assigned_seat_id: 'dev', created_at: iso(-119 * MIN), updated_at: iso(-100 * MIN) },
    ],
  });
  const model = buildLaneModel(data, { nowMs: now });
  assert.equal(model.t0, BASE + 4 * MIN, 'mission start is the latest USER message');
  const dev = rowOf(model, 'dev');
  assert.equal(dev.bars.filter((b) => b.kind === 'task').length, 0, 'tasks that ended before t0 are dropped');
  const report = dev.bars.find((b) => b.kind === 'report');
  assert.ok(report);
  assert.ok(report.widthPct >= 4);
  assertBarGeometry(model);
});

test('every leftPct / widthPct stays within 0-100 on a busy mission', () => {
  const now = BASE + 50 * MIN;
  const tasks = [];
  for (let i = 0; i < 12; i++) {
    tasks.push({
      id: `t${i}`,
      title: `Task ${i}`,
      status: ['COMPLETED', 'IN_PROGRESS', 'PENDING', 'BLOCKED_MANAGER', 'CANCELLED'][i % 5],
      assigned_seat_id: i % 2 ? 'dev' : 'qa',
      created_at: iso((i * 4 - 3) * MIN),
      updated_at: iso((i * 4 + 70) * MIN),
    });
  }
  const data = teamData({
    seats: [seat('lead', { is_lead: 1, status: 'RUNNING' }), seat('dev'), seat('qa')],
    messages: [userMsg(0), assignMsg(1 * MIN), assignMsg(49 * MIN + 59_000)],
    tasks,
    questions: [{ id: 'q', from_seat_id: 'dev', status: 'PENDING_MANAGER', created_at: iso(49 * MIN + 59_000), answered_at: '' }],
  });
  const model = buildLaneModel(data, { nowMs: now });
  assert.ok(model.ticks.length >= 4 && model.ticks.length <= 8);
  assertBarGeometry(model);
  for (const row of model.rows) {
    const starts = row.bars.map((b) => b.startMs);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b), 'bars are sorted so later ones draw on top');
  }
});

test('chooseTickStep gives 5-7 ticks for 10 min, 45 min and 3 h spans', () => {
  for (const span of [10 * MIN, 45 * MIN, 180 * MIN]) {
    const step = chooseTickStep(span);
    const ticks = Math.floor(span / step) + 1;
    assert.ok(ticks >= 5 && ticks <= 7, `span ${span / MIN} min -> step ${step / MIN} min -> ${ticks} ticks`);
  }
  assert.equal(chooseTickStep(10 * MIN), 2 * MIN);
  assert.equal(chooseTickStep(45 * MIN), 10 * MIN);
  assert.equal(chooseTickStep(180 * MIN), 30 * MIN);
  const big = chooseTickStep(12 * 60 * MIN);
  assert.ok(Math.floor((12 * 60 * MIN) / big) + 1 <= 7);
});

test('buildMissionSummary: title, start, elapsed and up to four steps without percentages', () => {
  const now = BASE + 24 * MIN + 30_000;
  const data = teamData({
    seats: [seat('lead', { is_lead: 1 }), seat('arch', { name: 'Architect (claude)' }), seat('dev', { status: 'RUNNING' })],
    messages: [userMsg(-60 * MIN, 'Old'), userMsg(0, 'Audit logging\nsecond line')],
    tasks: [
      { id: 'a', title: 'Schema ADR', status: 'COMPLETED', assigned_seat_id: 'arch', created_at: iso(1 * MIN), updated_at: iso(5 * MIN) },
      { id: 'b', title: 'Interceptor', status: 'BLOCKED_MANAGER', assigned_seat_id: 'dev', created_at: iso(2 * MIN), updated_at: iso(6 * MIN) },
      { id: 'c', title: 'History tab', status: 'IN_PROGRESS', assigned_seat_id: 'dev', created_at: iso(3 * MIN), updated_at: iso(6 * MIN) },
      { id: 'd', title: 'Review', status: 'PENDING', assigned_seat_id: 'missing', created_at: iso(4 * MIN), updated_at: iso(4 * MIN) },
      { id: 'old', title: 'Old task', status: 'COMPLETED', assigned_seat_id: 'dev', created_at: iso(-59 * MIN), updated_at: iso(-50 * MIN) },
    ],
  });
  const s = buildMissionSummary(data, now);
  assert.equal(s.title, 'Audit logging');
  assert.equal(s.startedMs, BASE);
  assert.equal(s.elapsedMin, 24);
  assert.equal(s.isLive, true);
  assert.deepEqual(s.steps.map((x) => x.taskId), ['a', 'b', 'c', 'd']);
  assert.deepEqual(s.steps.map((x) => x.state), ['done', 'blocked', 'active', 'queued']);
  assert.equal(s.steps[0].ownerName, 'Architect');
  assert.equal(s.steps[3].ownerName, 'missing');
  for (const step of s.steps) assert.equal('percent' in step, false);
});

test('buildMissionSummary keeps open work visible when there are more than four tasks', () => {
  const tasks = [];
  for (let i = 0; i < 7; i++) {
    tasks.push({
      id: `t${i}`,
      title: `T${i}`,
      status: i < 5 ? 'COMPLETED' : 'IN_PROGRESS',
      assigned_seat_id: 'dev',
      created_at: iso((i + 1) * MIN),
      updated_at: iso((i + 2) * MIN),
    });
  }
  const data = teamData({ seats: [seat('dev')], messages: [userMsg(0)], tasks });
  const s = buildMissionSummary(data, BASE + 30 * MIN);
  assert.equal(s.steps.length, 4);
  assert.deepEqual(s.steps.map((x) => x.taskId), ['t3', 't4', 't5', 't6']);
  assert.equal(s.totalSteps, 7);
});

test('buildMissionSummary with no mission returns nulls and no steps', () => {
  const s = buildMissionSummary(teamData({ seats: [seat('dev')] }), BASE);
  assert.equal(s.title, '');
  assert.equal(s.startedMs, null);
  assert.equal(s.elapsedMin, 0);
  assert.deepEqual(s.steps, []);
  const none = buildMissionSummary(null, BASE);
  assert.deepEqual(none.steps, []);
});
