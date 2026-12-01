// F6: mission card survives a user ANSWER; "Needs you" cards say who asks and how.
import test from 'node:test';
import assert from 'node:assert/strict';

const { buildMissionSummary } = await import('../src/public/js/lanes-model.js');
const { deriveLatestReply, missionEnded, deriveActivityFeed, describeQuestionRoute, inboxQuestionCardHtml, activityFeedHtml } =
  await import('../src/public/js/inbox.js');
const { DICTS, setLocale } = await import('../src/public/js/i18n.js');
setLocale('en');

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString();

const seats = [
  { id: 'lead', name: 'Manager', is_lead: true },
  { id: 'be', name: 'Backend', is_lead: false },
  { id: 'sub', name: 'Helper', is_ephemeral: true, parent_seat_id: 'be' },
];

function data(extra = {}) {
  return {
    team: { id: 't', seats },
    messages: [
      { id: 'm1', sender_type: 'USER', message_type: 'CHAT', content: 'Build the login page', created_at: at(0) },
      {
        id: 'm2',
        sender_type: 'USER',
        message_type: 'ANSWER',
        content: '👤 **User Answer (q-d5a8fb90):** Approve',
        recipient_seat_id: 'lead',
        created_at: at(10),
      },
    ],
    tasks: [
      { id: 'k1', title: 'Step one', status: 'COMPLETED', assigned_seat_id: 'be', created_at: at(2) },
      { id: 'k2', title: 'Step two', status: 'IN_PROGRESS', assigned_seat_id: 'be', created_at: at(5) },
    ],
    questions: [{ id: 'q-d5a8fb90', from_seat_id: 'be', status: 'ANSWERED', created_at: at(4) }],
    ...extra,
  };
}

test('F6 buildMissionSummary: a user ANSWER does not replace the mission title, start time or steps', () => {
  const s = buildMissionSummary(data(), T0 + 20 * 60_000);
  assert.equal(s.title, 'Build the login page');
  assert.equal(s.startedMs, T0);
  assert.equal(s.steps.length, 2);
  assert.equal(s.totalSteps, 2);
  // A missing message_type counts as CHAT.
  const legacy = data();
  delete legacy.messages[0].message_type;
  assert.equal(buildMissionSummary(legacy, T0 + 20 * 60_000).title, 'Build the login page');
});

test('F6 buildMissionSummary: markdown markers are stripped from the title', () => {
  const t = (content) =>
    buildMissionSummary(
      { team: { seats }, messages: [{ sender_type: 'USER', message_type: 'CHAT', content, created_at: at(0) }] },
      T0
    ).title;
  assert.equal(t('## **Ship** the `API`'), 'Ship the API');
  assert.equal(t('> __quoted__ text'), 'quoted text');
  assert.equal(t('\n\n  # Second line wins\nthird'), 'Second line wins');
  assert.equal(t('x'.repeat(300)).length, 120);
});

test('F6 buildMissionSummary: waitingForUser counts escalated questions', () => {
  const d = data({
    questions: [
      { id: 'a', status: 'ESCALATED_TO_USER' },
      { id: 'b', status: 'ESCALATED_TO_USER' },
      { id: 'c', status: 'ANSWERED' },
      { id: 'd', status: 'PENDING' },
    ],
  });
  assert.equal(buildMissionSummary(d, T0).waitingForUser, 2);
  assert.equal(buildMissionSummary({ team: { seats } }, T0).waitingForUser, 0);
});

test('F6 deriveLatestReply: a user ANSWER newer than the reply does not hide it; a newer user CHAT does', () => {
  const base = [
    { sender_type: 'USER', message_type: 'CHAT', content: 'go', created_at: at(0) },
    {
      sender_type: 'SEAT',
      recipient_type: 'USER',
      message_type: 'CHAT',
      sender_seat_id: 'lead',
      content: 'Done **now**',
      created_at: at(5),
    },
  ];
  const answer = { sender_type: 'USER', message_type: 'ANSWER', content: 'ok', created_at: at(8) };
  const chat = { sender_type: 'USER', message_type: 'CHAT', content: 'more', created_at: at(9) };
  const r = deriveLatestReply({ team: { seats }, messages: [...base, answer] });
  assert.equal(r?.text, 'Done now');
  assert.equal(r.actorName, 'Manager');
  assert.equal(deriveLatestReply({ team: { seats }, messages: [...base, answer, chat] }), null);
});

test("F6 deriveActivityFeed: a user ANSWER is an 'answer' entry naming the asker, prefix removed", () => {
  const feed = deriveActivityFeed(data());
  const e = feed.find((x) => x.kind === 'answer');
  assert.ok(e);
  assert.equal(e.name, 'Backend'); // asker from the question id, not the recipient (lead)
  assert.equal(e.text, 'Approve');
  assert.equal(e.seatId, 'be');
  assert.ok(!feed.some((x) => x.kind === 'user' && /User Answer/.test(x.text)));
  // Unresolvable question id: fall back to the recipient seat.
  const d = data({ questions: [] });
  const f = deriveActivityFeed(d).find((x) => x.kind === 'answer');
  assert.equal(f.name, 'Manager');
  assert.equal(f.seatId, 'lead');
  const html = activityFeedHtml([e]);
  assert.match(html, /<b>You<\/b> answered <b>Backend<\/b>: Approve/);
  assert.match(html, /data-activity-seat="be"/);
  assert.match(html, /rig-activity-item--answer/);
});

test('F6 describeQuestionRoute: sub-agent, direct, via lead, lead', () => {
  assert.deepEqual(describeQuestionRoute({ from_seat_id: 'sub', direct_to_user: 1 }, seats), {
    askerName: 'Helper',
    routeKey: 'inbox_route_subagent',
    routeName: 'Backend',
  });
  assert.deepEqual(describeQuestionRoute({ from_seat_id: 'be', direct_to_user: 1 }, seats), {
    askerName: 'Backend',
    routeKey: 'inbox_route_direct',
    routeName: '',
  });
  assert.deepEqual(describeQuestionRoute({ from_seat_id: 'be', direct_to_user: 0 }, seats), {
    askerName: 'Backend',
    routeKey: 'inbox_route_via_lead',
    routeName: 'Manager',
  });
  assert.deepEqual(describeQuestionRoute({ from_seat_id: 'lead' }, seats), {
    askerName: 'Manager',
    routeKey: '',
    routeName: '',
  });
  // Old rows / unknown seats: no crash.
  assert.equal(describeQuestionRoute({}, undefined).routeKey, '');

  const q = { id: 'q1', from_seat_id: 'sub', question_text: 'ok?', created_at: at(0) };
  const html = inboxQuestionCardHtml({ question: q, fromName: 'Helper', seats });
  assert.match(html, /rig-question-route">Sub-agent of Backend</);
  const lead = inboxQuestionCardHtml({ question: { ...q, from_seat_id: 'lead' }, fromName: 'Manager', seats });
  assert.ok(!lead.includes('rig-question-route'));
  const evil = [{ id: 'be', name: '<i>x</i>' }, { id: 'lead', name: 'L', is_lead: true }];
  const esc = inboxQuestionCardHtml({ question: { ...q, from_seat_id: 'be' }, fromName: '<i>x</i>', seats: evil });
  assert.ok(!esc.includes('<i>x</i>'));
});

test('F6 i18n: new keys exist in en and tr', () => {
  for (const key of [
    'inbox_route_subagent',
    'inbox_route_direct',
    'inbox_route_via_lead',
    'mission_waiting_user',
    'activity_answered',
  ]) {
    for (const lang of ['en', 'tr']) {
      assert.ok(DICTS[lang]?.[key], `${lang}.${key}`);
    }
  }
  assert.match(DICTS.en.activity_answered, /\{actor\}.*\{name\}.*\{text\}/);
  assert.match(DICTS.tr.activity_answered, /\{actor\}.*\{name\}.*\{text\}/);
});

// ---- mission record (phase 2) ---------------------------------------------------------

const { applyMissionUpdate, handleRealtimeEvent } = await import('../src/public/js/realtime.js');
const { state } = await import('../src/public/js/state.js');

const mis = (over = {}) => ({
  id: 'mis-1',
  team_id: 't',
  project_id: 'p',
  title: '**Ship** the login page',
  goal_message_id: 'm1',
  status: 'ACTIVE',
  started_at: at(1),
  ended_at: '',
  result_message_id: '',
  ...over,
});

function missionData(extra = {}) {
  return {
    team: { id: 't', seats },
    mission: mis(),
    messages: [
      { id: 'm1', sender_type: 'USER', message_type: 'CHAT', content: 'first goal', created_at: at(1), mission_id: 'mis-1' },
      { id: 'm9', sender_type: 'USER', message_type: 'CHAT', content: 'follow-up', created_at: at(30), mission_id: 'mis-1' },
    ],
    tasks: [
      { id: 'k1', title: 'Mine 1', status: 'COMPLETED', assigned_seat_id: 'be', created_at: at(2), mission_id: 'mis-1' },
      { id: 'k2', title: 'Mine 2', status: 'IN_PROGRESS', assigned_seat_id: 'be', created_at: at(3), mission_id: 'mis-1' },
      { id: 'k3', title: 'Other', status: 'COMPLETED', assigned_seat_id: 'be', created_at: at(4), mission_id: 'mis-0' },
    ],
    questions: [],
    ...extra,
  };
}

test('F6 mission record: title, start, status and steps come from teamData.mission; a follow-up user message does not change them', () => {
  const s = buildMissionSummary(missionData(), T0 + 40 * 60_000);
  assert.equal(s.title, 'Ship the login page');
  assert.equal(s.startedMs, T0 + 60_000);
  assert.equal(s.endedMs, null);
  assert.equal(s.status, 'ACTIVE');
  assert.equal(s.missionId, 'mis-1');
  assert.deepEqual(s.steps.map((x) => x.title), ['Mine 1', 'Mine 2']);
  assert.equal(s.elapsedMin, 39);
});

test('F6 mission record: an ended mission freezes elapsed time at ended_at', () => {
  const d = missionData({ mission: mis({ status: 'DONE', ended_at: at(16) }) });
  const early = buildMissionSummary(d, T0 + 20 * 60_000);
  const late = buildMissionSummary(d, T0 + 500 * 60_000);
  assert.equal(early.elapsedMin, 15);
  assert.equal(late.elapsedMin, 15);
  assert.equal(late.endedMs, T0 + 16 * 60_000);
  assert.equal(late.status, 'DONE');
});

test('F6 mission record: steps are only the tasks of that mission', () => {
  const s = buildMissionSummary(missionData(), T0 + 40 * 60_000);
  assert.equal(s.totalSteps, 2);
  assert.ok(!s.steps.some((x) => x.title === 'Other'));
  // waitingForUser: scoped to the mission when questions carry mission_id, else all escalated.
  const qs = [
    { id: 'a', status: 'ESCALATED_TO_USER', mission_id: 'mis-1' },
    { id: 'b', status: 'ESCALATED_TO_USER', mission_id: 'mis-0' },
  ];
  assert.equal(buildMissionSummary(missionData({ questions: qs }), T0).waitingForUser, 1);
  const plain = qs.map(({ mission_id, ...q }) => q);
  assert.equal(buildMissionSummary(missionData({ questions: plain }), T0).waitingForUser, 2);
});

test('F6 mission record: without teamData.mission the old derivation is used', () => {
  const s = buildMissionSummary(data(), T0 + 20 * 60_000);
  assert.equal(s.title, 'Build the login page');
  assert.equal(s.startedMs, T0);
  assert.equal(s.status, null);
  assert.equal(s.missionId, '');
  assert.equal(s.endedMs, null);
  assert.equal(buildMissionSummary({ ...data(), mission: null }, T0).title, 'Build the login page');
});

test("F6 deriveLatestReply (mission): reply of the mission stays visible after a follow-up; result_message_id wins; other missions' replies are ignored", () => {
  const reply = (id, text, min, mission_id) => ({
    id,
    sender_type: 'SEAT',
    recipient_type: 'USER',
    message_type: 'CHAT',
    sender_seat_id: 'lead',
    content: text,
    created_at: at(min),
    mission_id,
  });
  const d = missionData();
  d.messages.push(reply('r1', 'first answer', 5, 'mis-1'), reply('r2', 'later answer', 8, 'mis-1'));
  // follow-up chat (m9, minute 30) is newer than both replies but does not hide them
  assert.equal(deriveLatestReply(d).text, 'later answer');
  assert.equal(missionEnded(d), false);
  d.mission = mis({ status: 'DONE', ended_at: at(31), result_message_id: 'r1' });
  const r = deriveLatestReply(d);
  assert.equal(r.text, 'first answer');
  assert.equal(missionEnded(d), true);
  // a reply of another mission is ignored
  d.messages.push(reply('r3', 'old mission', 50, 'mis-0'));
  assert.equal(deriveLatestReply(d).text, 'first answer');
  const only = { team: { seats }, mission: mis(), messages: [reply('r3', 'old mission', 5, 'mis-0')] };
  assert.equal(deriveLatestReply(only), null);
});

test('F6 realtime: MISSION_UPDATED replaces teamData.mission and upserts missions', () => {
  const td = { team: { id: 't', seats }, mission: mis(), missions: [mis()] };
  applyMissionUpdate(td, mis({ status: 'DONE', ended_at: at(9) }));
  assert.equal(td.mission.status, 'DONE');
  assert.equal(td.missions.length, 1);
  applyMissionUpdate(td, mis({ id: 'mis-2', started_at: at(20) }));
  assert.deepEqual(td.missions.map((m) => m.id), ['mis-2', 'mis-1']);
  for (let i = 3; i < 20; i++) applyMissionUpdate(td, mis({ id: `mis-${i}`, started_at: at(20 + i) }));
  assert.equal(td.missions.length, 10);

  // Through the event handler (no DOM: rendering is deferred).
  const saved = { td: state.teamData, team: state.activeTeamId, proj: state.activeProjectId };
  state.teamData = { team: { id: 't', seats }, messages: [], tasks: [], questions: [] };
  state.activeTeamId = 't';
  state.activeProjectId = 'p';
  try {
    handleRealtimeEvent({ type: 'MISSION_UPDATED', team_id: 't', project_id: 'p', payload: mis({ id: 'mis-77' }) });
    assert.equal(state.teamData.mission.id, 'mis-77');
    assert.equal(state.teamData.missions[0].id, 'mis-77');
    handleRealtimeEvent({
      type: 'NEW_MESSAGE',
      team_id: 't',
      project_id: 'p',
      payload: { id: 'mx', sender_type: 'USER', content: 'hi', mission_id: 'mis-77', created_at: at(1) },
    });
    assert.equal(state.teamData.messages[0].mission_id, 'mis-77');
  } finally {
    state.teamData = saved.td;
    state.activeTeamId = saved.team;
    state.activeProjectId = saved.proj;
  }
});

test('F6 i18n: mission record keys exist in en and tr', () => {
  for (const key of [
    'mission_last',
    'mission_status_working',
    'mission_status_done',
    'mission_status_incomplete',
    'mission_status_stopped',
    'mission_took_min',
    'mission_took_hm',
    'mission_result_label',
  ]) {
    for (const lang of ['en', 'tr']) assert.ok(DICTS[lang]?.[key], `${lang}.${key}`);
  }
});

test('F6 deriveActivityFeed: both answer prefix forms are stripped', () => {
  const forms = [
    '👤 **User Answer (q-0757f99c) → Worker:** Approve',
    '👤 **User Answer (q-0757f99c):** Approve',
    '👤️ **User Answer (q-0757f99c) → Worker:** Approve',
    'User Answer (q-0757f99c): Approve',
  ];
  for (const content of forms) {
    const d = {
      team: { seats },
      questions: [{ id: 'q-0757f99c', from_seat_id: 'be', status: 'ANSWERED' }],
      messages: [
        { id: 'a', sender_type: 'USER', message_type: 'ANSWER', content, recipient_seat_id: 'lead', created_at: at(1) },
      ],
    };
    const e = deriveActivityFeed(d).find((x) => x.kind === 'answer');
    assert.equal(e.text, 'Approve', content);
    assert.equal(e.name, 'Backend', content);
  }
});

test('F6 escalation target: a direct question targets and names the asker; a missing asker falls back to the lead', async () => {
  const { resolveEscalationTargetSeatId } = await import('../src/public/js/chat.js');
  const td = {
    team: {
      seats: [
        { id: 'lead', name: 'Manager', is_lead: true },
        { id: 'be', name: 'Worker' },
        { id: 'sub', name: 'Probe', is_ephemeral: true, parent_seat_id: 'be' },
      ],
    },
  };
  const name = (id) => td.team.seats.find((s) => s.id === id)?.name;
  const direct = { status: 'ESCALATED_TO_USER', from_seat_id: 'sub', direct_to_user: 1 };
  assert.equal(resolveEscalationTargetSeatId(td, direct), 'sub');
  assert.equal(name(resolveEscalationTargetSeatId(td, direct)), 'Probe'); // the toast name
  assert.equal(resolveEscalationTargetSeatId(td, { status: 'ESCALATED_TO_USER', from_seat_id: 'be' }), 'be');
  assert.equal(resolveEscalationTargetSeatId(td, { status: 'ESCALATED_TO_USER', from_seat_id: 'lead' }), 'lead');
  assert.equal(resolveEscalationTargetSeatId(td, { status: 'ESCALATED_TO_USER', from_seat_id: 'gone' }), 'lead');
  assert.equal(resolveEscalationTargetSeatId(td, { status: 'ESCALATED_TO_USER' }), 'lead');
});
