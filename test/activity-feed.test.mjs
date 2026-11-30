// F3a-W9: pure activity feed and cross-project inbox derivations (inbox.js).
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  deriveActivityFeed,
  deriveGlobalInbox,
  pushSessionActivity,
  getSessionActivity,
  ACTIVITY_GROUP_WINDOW_MS,
} = await import('../src/public/js/inbox.js');
const { setLocale } = await import('../src/public/js/i18n.js');
setLocale('en');

const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();

const seats = [
  { id: 'lead', name: 'Manager', is_lead: true },
  { id: 'be', name: 'Backend', is_lead: false },
  { id: 'arch', name: 'Architect', is_lead: false },
  { id: 'sub1', name: 'schema-scout', is_ephemeral: true, parent_seat_id: 'be', updated_at: at(400) },
];

const assign = (id, sec, extra = {}) => ({
  id,
  sender_type: 'SEAT',
  sender_seat_id: 'lead',
  recipient_type: 'SEAT',
  recipient_seat_id: 'be',
  message_type: 'TASK_ASSIGN',
  content: `Task ${id}`,
  created_at: at(sec),
  ...extra,
});

function fixture() {
  return {
    team: { id: 'team-1', seats },
    messages: [
      { id: 'u1', sender_type: 'USER', recipient_type: 'SEAT', recipient_seat_id: 'lead', message_type: 'CHAT', content: 'Add audit logging', created_at: at(0) },
      assign('a1', 100),
      assign('a2', 130),
      assign('a3', 155),
      {
        id: 'r1',
        sender_type: 'SEAT',
        sender_seat_id: 'arch',
        recipient_type: 'SEAT',
        recipient_seat_id: 'lead',
        message_type: 'REPORT',
        content: 'ADR-014 written',
        created_at: at(300),
      },
      // The spawn hand-off message is covered by the spawn entry, not a dispatch entry.
      assign('s1', 380, { sender_seat_id: 'be', recipient_seat_id: 'sub1', metadata: { is_ephemeral: true } }),
    ],
    questions: [
      { id: 'q1', from_seat_id: 'be', status: 'ESCALATED_TO_USER', question_text: 'Soft delete?', created_at: at(500) },
      { id: 'q2', from_seat_id: 'be', status: 'ANSWERED', question_text: 'Old one', created_at: at(50) },
    ],
    tasks: [],
  };
}

test('three lead TASK_ASSIGN messages within 60 s become one "dispatched 3 tasks" entry', () => {
  const feed = deriveActivityFeed(fixture());
  const dispatch = feed.filter((e) => e.kind === 'dispatch');
  assert.equal(dispatch.length, 1);
  assert.equal(dispatch[0].count, 3);
  assert.equal(dispatch[0].actorName, 'Manager');
  assert.equal(dispatch[0].ts, at(155), 'group carries the newest timestamp');
  assert.equal(ACTIVITY_GROUP_WINDOW_MS, 60_000);
});

test('TASK_ASSIGN messages further apart than 60 s stay separate entries', () => {
  const data = fixture();
  data.messages.push(assign('a4', 155 + 61));
  const dispatch = deriveActivityFeed(data).filter((e) => e.kind === 'dispatch');
  assert.deepEqual(
    dispatch.map((e) => e.count),
    [1, 3]
  );
});

test('a REPORT, a USER chat, an ephemeral seat and an escalated question each produce an entry of the right kind', () => {
  const feed = deriveActivityFeed(fixture());
  const byKind = (k) => feed.filter((e) => e.kind === k);

  const report = byKind('report');
  assert.equal(report.length, 1);
  assert.equal(report[0].actorName, 'Architect');
  assert.equal(report[0].text, 'ADR-014 written');
  assert.equal(report[0].refId, 'r1');

  const user = byKind('user');
  assert.equal(user.length, 1);
  assert.equal(user[0].text, 'Add audit logging');

  const spawn = byKind('spawn');
  assert.equal(spawn.length, 1);
  assert.equal(spawn[0].actorName, 'Backend', 'parent seat is the actor');
  assert.equal(spawn[0].text, 'schema-scout');
  assert.equal(spawn[0].refId, 'sub1');
  assert.equal(spawn[0].ts, at(380), 'spawn time comes from the hand-off message when present');

  const esc = byKind('escalation');
  assert.equal(esc.length, 1, 'only pending escalations appear');
  assert.equal(esc[0].refId, 'q1');
  assert.equal(esc[0].actorName, 'Backend');

  for (const e of feed) {
    assert.deepEqual(
      ['actorName', 'kind', 'refId', 'text', 'ts'].every((k) => k in e),
      true,
      `entry ${e.kind} has the contract shape`
    );
  }
});

test('feed is ordered newest first', () => {
  const feed = deriveActivityFeed(fixture());
  assert.deepEqual(
    feed.map((e) => e.kind),
    ['escalation', 'spawn', 'report', 'dispatch', 'user']
  );
  for (let i = 1; i < feed.length; i++) {
    assert.ok(Date.parse(feed[i - 1].ts) >= Date.parse(feed[i].ts));
  }
});

test('limit is respected and defaults to 50', () => {
  const data = fixture();
  for (let i = 0; i < 80; i++) {
    data.messages.push({
      id: `r-extra-${i}`,
      sender_type: 'SEAT',
      sender_seat_id: 'arch',
      message_type: 'REPORT',
      content: `report ${i}`,
      created_at: at(1000 + i),
    });
  }
  assert.equal(deriveActivityFeed(data).length, 50);
  const two = deriveActivityFeed(data, { limit: 2 });
  assert.equal(two.length, 2);
  assert.equal(two[0].text, 'report 79');
});

test('deriveActivityFeed tolerates missing data', () => {
  assert.deepEqual(deriveActivityFeed(null), []);
  assert.deepEqual(deriveActivityFeed({ team: { seats: [] } }), []);
});

test('deriveGlobalInbox returns only ESCALATED_TO_USER questions across all projects', () => {
  const projects = [
    {
      id: 'p1',
      name: 'Alpha',
      team_id: 'team-1',
      seats,
      questions: [
        { id: 'q1', from_seat_id: 'be', status: 'ESCALATED_TO_USER', question_text: 'A?', created_at: at(10) },
        { id: 'q2', from_seat_id: 'be', status: 'PENDING_MANAGER', question_text: 'B?', created_at: at(20) },
      ],
    },
    {
      id: 'p2',
      name: 'Beta',
      team_id: 'team-2',
      questions: [
        { id: 'q3', from_seat_id: 'x', status: 'ESCALATED_TO_USER', question_text: 'C?', created_at: at(30) },
        { id: 'q4', from_seat_id: 'x', status: 'ANSWERED', question_text: 'D?', created_at: at(40) },
      ],
    },
    { id: 'p3', name: 'Gamma', team_id: '', questions: undefined },
  ];
  const teams = [
    { id: 'team-1', name: 'Core', seats },
    { id: 'team-2', name: 'Ops', seats: [{ id: 'x', name: 'Ops Lead' }] },
  ];

  const inbox = deriveGlobalInbox(projects, teams);
  assert.deepEqual(
    inbox.map((i) => i.question.id),
    ['q3', 'q1'],
    'only escalated, newest first'
  );
  assert.equal(inbox[0].projectName, 'Beta');
  assert.equal(inbox[0].teamName, 'Ops');
  assert.equal(inbox[0].fromName, 'Ops Lead');
  assert.equal(inbox[1].projectId, 'p1');
  assert.equal(inbox[1].fromName, 'Backend');
  assert.deepEqual(deriveGlobalInbox(undefined, undefined), []);
});

test('pushSessionActivity keeps in-memory entries newest first', () => {
  pushSessionActivity({ kind: 'project_saved', actorName: 'New Project #1', refId: 'p1', ts: at(1) });
  pushSessionActivity({ kind: 'team_assigned', actorName: 'Core', text: 'New Project #1', refId: 'p1', ts: at(2) });
  const list = getSessionActivity();
  assert.deepEqual(
    list.slice(0, 2).map((e) => e.kind),
    ['team_assigned', 'project_saved']
  );
  assert.equal(list[0].text, 'New Project #1');
  const noTs = pushSessionActivity({ kind: 'project_saved', actorName: 'X' });
  assert.ok(Number.isFinite(Date.parse(noTs.ts)), 'ts defaults to now');
});

test('activityFeedHtml escapes untrusted actor names and content, and uses the kind class', async () => {
  const { activityFeedHtml } = await import('../src/public/js/inbox.js');
  const html = activityFeedHtml([
    { kind: 'report', ts: at(0), actorName: '<img src=x onerror=alert(1)>', text: '<script>alert(2)</script>', refId: 'r' },
    { kind: 'spawn', ts: at(0), actorName: 'Backend', text: '"><b>x', refId: 's' },
    { kind: 'dispatch', ts: at(0), actorName: 'Manager', text: '', refId: 'd', count: 3 },
  ]);
  assert.doesNotMatch(html, /<img|<script|"><b>x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /rig-activity-item--report/);
  assert.match(html, /rig-activity-item--spawn/);
  assert.match(html, /dispatched 3 tasks/);
  assert.match(activityFeedHtml([]), /rig-activity-empty/);
});

test('inboxQuestionCardHtml keeps ansInput-{id}, renders options and escapes content', async () => {
  const { inboxQuestionCardHtml } = await import('../src/public/js/inbox.js');
  const html = inboxQuestionCardHtml({
    question: {
      id: 'q-1',
      status: 'ESCALATED_TO_USER',
      question_text: 'Log <script>x</script> deletes?',
      context_text: 'WorkOrder.cs:48',
      options_json: '["Yes, log deletes","<i>No</i>"]',
      created_at: at(0),
    },
    fromName: '<b>Backend</b>',
    projectName: 'Alpha',
  }, 'ansInput-', true);
  assert.match(html, /id="ansInput-q-1"/);
  assert.match(html, /data-action="option" data-opt="Yes, log deletes"/);
  assert.match(html, /rig-question-btn rig-question-btn--primary" data-action="option"/, 'first option is primary');
  assert.match(html, /data-action="reply"/);
  assert.doesNotMatch(html, /<script>|<i>No<\/i>|<b>Backend<\/b>/);
  assert.match(html, /rig-question-context/);
  assert.match(html, /rig-question-project">Alpha</);
});

test('task and question status pills show translated labels, raw enum as fallback', async () => {
  const { taskStatusMeta, questionStatusMeta } = await import('../src/public/js/tasks-view.js');
  const { DICTS } = await import('../src/public/js/i18n.js');
  const done = taskStatusMeta('COMPLETED');
  assert.match(done.cls, /rig-pill-success/);
  assert.equal(done.label, DICTS.en.task_status_COMPLETED ?? 'COMPLETED');
  assert.equal(taskStatusMeta('WEIRD').label, 'WEIRD', 'unknown status never shows a key name');
  const esc = questionStatusMeta('ESCALATED_TO_USER');
  assert.match(esc.cls, /rig-pill-warn/);
  assert.notEqual(esc.label, 'question_status_ESCALATED_TO_USER');
});

test('report excerpts strip markdown syntax but keep identifiers intact', () => {
  const data = fixture();
  data.messages.push({
    id: 'r-md',
    sender_type: 'SEAT',
    sender_seat_id: 'arch',
    message_type: 'REPORT',
    content: '## **Done:** updated `work_order.cs` and task_id handling\n> note',
    created_at: at(2000),
  });
  const [latest] = deriveActivityFeed(data, { limit: 1 });
  assert.equal(latest.refId, 'r-md');
  assert.equal(latest.text, 'Done: updated work_order.cs and task_id handling note');
});
