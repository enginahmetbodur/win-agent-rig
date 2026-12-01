// F5: the team's answer to the user is visible without opening the inspector:
// seat-to-user chat replies in the Activity feed and the latest reply on the mission card (inbox.js).
import test from 'node:test';
import assert from 'node:assert/strict';

const { deriveActivityFeed, activityFeedHtml, deriveLatestReply } = await import('../src/public/js/inbox.js');
const { setLocale } = await import('../src/public/js/i18n.js');
setLocale('en');

const T0 = Date.parse('2026-12-01T09:00:00.000Z');
const at = (sec) => new Date(T0 + sec * 1000).toISOString();

const seats = [
  { id: 'lead', name: 'Manager', is_lead: true },
  { id: 'be', name: 'Backend', is_lead: false },
];

const userMsg = (id, sec, extra = {}) => ({
  id,
  sender_type: 'USER',
  recipient_type: 'SEAT',
  recipient_seat_id: 'lead',
  message_type: 'CHAT',
  content: `user ${id}`,
  created_at: at(sec),
  ...extra,
});

const seatToUser = (id, sec, extra = {}) => ({
  id,
  sender_type: 'SEAT',
  sender_seat_id: 'lead',
  recipient_type: 'USER',
  message_type: 'CHAT',
  content: `reply ${id}`,
  created_at: at(sec),
  ...extra,
});

const data = (messages) => ({ team: { id: 'team-1', seats }, messages, questions: [], tasks: [] });

test("F5 deriveActivityFeed: a seat's chat reply to the user is a 'reply' entry with the seat name and seatId", () => {
  const feed = deriveActivityFeed(data([userMsg('u1', 0), seatToUser('c1', 30, { content: '**Done.** See `notes.md`' })]));
  const reply = feed.filter((e) => e.kind === 'reply');
  assert.equal(reply.length, 1);
  assert.equal(reply[0].actorName, 'Manager');
  assert.equal(reply[0].seatId, 'lead');
  assert.equal(reply[0].refId, 'c1');
  assert.equal(reply[0].ts, at(30));
  assert.equal(reply[0].text, 'Done. See notes.md');
  assert.deepEqual(
    feed.map((e) => e.kind),
    ['reply', 'user'],
    'newest first'
  );
});

test("F5 deriveActivityFeed: a REPORT to the user stays a 'report' entry", () => {
  const feed = deriveActivityFeed(data([seatToUser('r1', 10, { message_type: 'REPORT', content: 'All done' })]));
  assert.deepEqual(
    feed.map((e) => e.kind),
    ['report']
  );
  assert.equal(feed[0].actorName, 'Manager');
});

test('F5 deriveActivityFeed: an ESCALATION message to the user is not a reply (the question entry covers it)', () => {
  const feed = deriveActivityFeed(data([seatToUser('e1', 10, { message_type: 'ESCALATION', content: 'Asks you' })]));
  assert.equal(feed.filter((e) => e.kind === 'reply').length, 0);
});

test('F5 deriveActivityFeed: user entries carry the recipient seatId', () => {
  const feed = deriveActivityFeed(
    data([userMsg('u1', 0), userMsg('u2', 5, { recipient_seat_id: 'be' }), userMsg('u3', 9, { recipient_seat_id: null })])
  );
  assert.deepEqual(
    feed.map((e) => [e.kind, e.seatId]),
    [
      ['user', ''],
      ['user', 'be'],
      ['user', 'lead'],
    ]
  );
});

test('F5 activityFeedHtml: reply and user entries are buttons with data-activity-seat, text is escaped', () => {
  const html = activityFeedHtml([
    { kind: 'reply', ts: at(0), actorName: '<img src=x onerror=alert(1)>', text: '<script>x</script>', refId: 'c', seatId: 'lead"><i>' },
    { kind: 'user', ts: at(0), actorName: '', text: 'hello', refId: 'u', seatId: 'be' },
    { kind: 'report', ts: at(0), actorName: 'Backend', text: 'done', refId: 'r' },
    { kind: 'user', ts: at(0), actorName: '', text: 'no target', refId: 'u2', seatId: '' },
  ]);
  assert.doesNotMatch(html, /<img|<script|"><i>/);
  assert.match(html, /<b>&lt;img src=x onerror=alert\(1\)&gt;<\/b> replied: &lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /rig-activity-item--reply/);
  assert.match(html, /<button type="button" class="rig-activity-body rig-activity-open" data-activity-seat="lead&quot;&gt;&lt;i&gt;">/);
  assert.match(html, /data-activity-seat="be"/);
  assert.equal((html.match(/<button /g) || []).length, 2, 'only entries with a seatId are buttons');
  assert.equal((html.match(/<div class="rig-activity-body">/g) || []).length, 2, 'the others render as before');
  assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>)[\s\S])*<div/, 'no <div> inside a button');
});

test('F5 deriveLatestReply: newest seat-to-user chat message', () => {
  const r = deriveLatestReply(
    data([
      userMsg('u1', 0),
      seatToUser('c2', 60, { sender_seat_id: 'be', content: 'second' }),
      seatToUser('c1', 30, { content: 'first' }),
    ])
  );
  assert.deepEqual(r, { seatId: 'be', actorName: 'Backend', text: 'second', ts: at(60) });
});

test('F5 deriveLatestReply: null while a newer user message is unanswered', () => {
  assert.equal(deriveLatestReply(data([seatToUser('c1', 30), userMsg('u2', 40)])), null);
  assert.equal(deriveLatestReply(data([userMsg('u1', 0)])), null);
  assert.equal(deriveLatestReply(null), null);
  assert.equal(deriveLatestReply({ team: { seats } }), null);
});

test('F5 deriveLatestReply: reports are ignored', () => {
  const r = deriveLatestReply(
    data([seatToUser('c1', 10, { content: 'chat' }), seatToUser('r1', 50, { message_type: 'REPORT', content: 'report' })])
  );
  assert.equal(r.text, 'chat');
  assert.equal(deriveLatestReply(data([seatToUser('r1', 50, { message_type: 'REPORT' })])), null);
});

test('F5 deriveLatestReply: blank lines are collapsed', () => {
  const r = deriveLatestReply(
    data([seatToUser('c1', 10, { content: 'one  \n\n\n  two\r\n \t\r\nthree   \n\n' })])
  );
  assert.equal(r.text, 'one\ntwo\nthree');
});

test('F5 deriveLatestReply: markdown markers are stripped and long text is cut', () => {
  const r = deriveLatestReply(
    data([seatToUser('c1', 10, { content: '## Plan\n> **Step**   one  uses `npm`\n__two__\tthree' })])
  );
  assert.equal(r.text, 'Plan\nStep one uses npm\ntwo three', 'line breaks survive, runs inside a line collapse');

  const long = deriveLatestReply(data([seatToUser('c2', 10, { content: 'x'.repeat(900) })]));
  assert.equal(long.text.length, 600);
  assert.ok(long.text.endsWith('…'));
});
