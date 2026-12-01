// F8: mission usage line, limit state, system notices, per-mission limits in settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { formatTokenCount, missionUsageText, missionStatusPillSpec, missionLimitNoteKey } = await import(
  '../src/public/js/workspace.js'
);
const { buildMissionSummary } = await import('../src/public/js/lanes-model.js');
const { deriveActivityFeed, deriveLatestReply, activityFeedHtml } = await import('../src/public/js/inbox.js');
const { filterMessagesForSeat } = await import('../src/public/js/chat.js');
const { normalizeConfig, normalizeLimits } = await import('../src/public/js/config.js');
const { DICTS } = await import('../src/public/js/i18n.js');

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString();
const tr = (k, v = {}) => `${k}:${Object.values(v).join(',')}`;

test('F8 usage: formatTokenCount and missionUsageText (no usage, tokens only, known cost, unknown cost)', () => {
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(950), '950');
  assert.equal(formatTokenCount(1000), '1k');
  assert.equal(formatTokenCount(12345), '12.3k');
  assert.equal(formatTokenCount(999_999), '1M');
  assert.equal(formatTokenCount(1_234_567), '1.2M');
  assert.equal(formatTokenCount(-5), '0');
  assert.equal(formatTokenCount('x'), '0');

  assert.equal(missionUsageText(null, tr), '');
  assert.equal(missionUsageText({ turns: 0, input_tokens: 5 }, tr), '');
  assert.equal(
    missionUsageText({ turns: 3, input_tokens: 800, output_tokens: 150, cost_usd: 0, cost_known: true }, tr),
    'mission_usage_turns:3 · mission_usage_tokens:950'
  );
  assert.equal(
    missionUsageText({ turns: 12, input_tokens: 10000, output_tokens: 2345, cost_usd: 0.4, cost_known: true }, tr),
    'mission_usage_turns:12 · mission_usage_tokens:12.3k · $0.40'
  );
  // Singular forms: 1 turn, 1 token.
  assert.equal(
    missionUsageText({ turns: 1, input_tokens: 1, output_tokens: 0 }, tr),
    'mission_usage_turn:1 · mission_usage_token:1'
  );
  assert.equal(
    missionUsageText({ turns: 1, input_tokens: 546 }, tr),
    'mission_usage_turn:1 · mission_usage_tokens:546'
  );
  // Real strings: '1 turn · 546 tokens', '2 turns', and Turkish has no plural change.
  const real = (lang) => (k, v = {}) => DICTS[lang][k].replace(/\{(\w+)\}/g, (_, n) => v[n]);
  assert.equal(missionUsageText({ turns: 1, input_tokens: 546 }, real('en')), '1 turn · 546 tokens');
  assert.equal(missionUsageText({ turns: 2, input_tokens: 1 }, real('en')), '2 turns · 1 token');
  assert.equal(missionUsageText({ turns: 1, input_tokens: 546 }, real('tr')), '1 tur · 546 token');
  assert.equal(
    missionUsageText({ turns: 12, input_tokens: 10000, output_tokens: 2345, cost_usd: 1.234, cost_known: false }, tr),
    'mission_usage_turns:12 · mission_usage_tokens:12.3k · ≥ $1.23'
  );
});

const baseData = (mission) => ({
  team: { id: 't', seats: [{ id: 'lead', name: 'Manager', is_lead: true }] },
  mission,
  messages: [],
  tasks: [],
  questions: [],
});
const mis = (over = {}) => ({
  id: 'mis-1',
  title: 'Goal',
  status: 'ACTIVE',
  started_at: at(0),
  ended_at: '',
  usage: { turns: 4, input_tokens: 10, output_tokens: 5, cost_usd: 0, cost_known: true },
  limit_hit: '',
  ...over,
});

test('F8 mission: limit_hit gives the limit pill and the right note key; no limit_hit gives the normal pill', () => {
  const normal = buildMissionSummary(baseData(mis()), T0 + 60_000);
  assert.equal(normal.limitHit, '');
  assert.equal(normal.usage.turns, 4);
  assert.deepEqual(missionStatusPillSpec(normal), ['mission_status_working', 'rig-pill-accent']);
  assert.equal(missionLimitNoteKey(normal), '');

  for (const [kind, key] of [
    ['turns', 'mission_limit_note_turns'],
    ['minutes', 'mission_limit_note_minutes'],
    ['cost', 'mission_limit_note_cost'],
  ]) {
    const s = buildMissionSummary(baseData(mis({ limit_hit: kind })), T0 + 60_000);
    assert.equal(s.limitHit, kind);
    assert.deepEqual(missionStatusPillSpec(s), ['mission_status_limit', 'rig-pill-warn']);
    assert.equal(missionLimitNoteKey(s), key);
  }
  // Unknown value or old server: no limit state; no mission: no pill.
  assert.equal(buildMissionSummary(baseData(mis({ limit_hit: 'bogus' })), T0).limitHit, '');
  assert.equal(buildMissionSummary({ team: { seats: [] } }, T0).usage, null);
  assert.equal(missionStatusPillSpec(buildMissionSummary({ team: { seats: [] } }, T0)), null);
  // A resumed mission (limit_hit cleared) shows the normal pill again.
  assert.equal(
    missionStatusPillSpec(buildMissionSummary(baseData(mis({ limit_hit: '' })), T0))[0],
    'mission_status_working'
  );
});

test("F8 notices: a SYSTEM notice is a 'notice' activity entry, never the mission title or the latest reply", () => {
  const sentence = 'Mission paused: it reached its limit of 80 turns. Resume to continue or stop the team.';
  const notice = {
    id: 'n1',
    sender_type: 'SYSTEM',
    recipient_type: 'USER',
    message_type: 'NOTICE',
    content: sentence,
    created_at: at(50),
  };
  const data = {
    team: { id: 't', seats: [{ id: 'lead', name: 'Manager', is_lead: true }] },
    messages: [
      { id: 'm1', sender_type: 'USER', message_type: 'CHAT', content: 'Real goal', created_at: at(0) },
      {
        id: 'r1',
        sender_type: 'SEAT',
        recipient_type: 'USER',
        message_type: 'CHAT',
        sender_seat_id: 'lead',
        content: 'seat reply',
        created_at: at(5),
      },
      notice,
    ],
    tasks: [],
    questions: [],
  };
  const feed = deriveActivityFeed(data);
  const entry = feed.find((e) => e.kind === 'notice');
  assert.ok(entry);
  assert.equal(entry.text, sentence);
  assert.ok(!feed.some((e) => e.kind === 'user' && e.text === sentence));
  assert.ok(!feed.some((e) => e.kind === 'reply' && e.text === sentence));
  const html = activityFeedHtml([entry]);
  assert.match(html, /rig-activity-item--notice/);
  assert.ok(html.includes('Mission paused: it reached its limit of 80 turns.'));
  assert.ok(!html.includes('data-activity-seat'));
  // Escaped.
  assert.ok(!activityFeedHtml([{ ...entry, text: '<img src=x>' }]).includes('<img'));

  // Not a mission title (no mission record) and not the latest reply, even when newest.
  assert.equal(buildMissionSummary(data, T0 + 60 * 60_000).title, 'Real goal');
  assert.equal(deriveLatestReply(data).text, 'seat reply');
  const onlyNotice = { team: data.team, messages: [notice] };
  assert.equal(deriveLatestReply(onlyNotice), null);
  assert.equal(buildMissionSummary(onlyNotice, T0).title, '');

  // The chat stream of any seat includes the notice.
  assert.deepEqual(filterMessagesForSeat(data.messages, 'lead').map((m) => m.id), ['r1', 'n1']);
  assert.deepEqual(filterMessagesForSeat([notice], 'other').map((m) => m.id), ['n1']);
});

test('F8 settings: the three limits have defaults, are normalised and saved; negative or non-numeric input falls back to the default', () => {
  assert.deepEqual(normalizeConfig({}).limits, {
    max_turns_per_mission: 80,
    max_mission_minutes: 180,
    max_mission_cost_usd: 0,
  });
  assert.deepEqual(
    normalizeConfig({ limits: { max_turns_per_mission: 10.9, max_mission_minutes: 0, max_mission_cost_usd: 2.456 } }).limits,
    { max_turns_per_mission: 10, max_mission_minutes: 0, max_mission_cost_usd: 2.46 }
  );
  assert.deepEqual(
    normalizeLimits({ max_turns_per_mission: -1, max_mission_minutes: 'abc', max_mission_cost_usd: NaN }),
    { max_turns_per_mission: 80, max_mission_minutes: 180, max_mission_cost_usd: 0 }
  );
  assert.equal(normalizeLimits({ max_turns_per_mission: null, max_mission_minutes: '' }).max_turns_per_mission, 80);
  assert.equal(normalizeLimits(null).max_mission_minutes, 180);
  // The settings inputs must print 0 for the off state (escapeHtml turns a numeric 0 into '').
  const src = readFileSync(new URL('../src/public/js/config.js', import.meta.url), 'utf8');
  assert.match(src, /String\(lim\.max_mission_cost_usd\)/);
  assert.match(src, /String\(lim\.max_turns_per_mission\)/);
  // The server's own field survives; the draft is what gets written on save.
  assert.equal(normalizeLimits({ max_concurrent_processes: 4 }).max_concurrent_processes, 4);
  const draft = normalizeConfig({ limits: { max_turns_per_mission: 25 } });
  assert.deepEqual(normalizeConfig(draft), draft);
});

test('F8 i18n: new keys exist in en and tr', () => {
  const keys = [
    'mission_usage_turns',
    'mission_usage_turn',
    'mission_usage_token',
    'mission_usage_tokens',
    'mission_status_limit',
    'mission_limit_note_turns',
    'mission_limit_note_minutes',
    'mission_limit_note_cost',
    'chat_system_sender',
    'cfg_limit_turns',
    'cfg_limit_minutes',
    'cfg_limit_cost',
    'cfg_limits_help',
    'cfg_diag_title',
    'cfg_diag_desc',
    'cfg_diag_export',
    'cfg_diag_copy',
    'cfg_diag_path_label',
    'toast_diag_exported',
    'toast_diag_copied',
  ];
  for (const lang of ['en', 'tr']) for (const k of keys) assert.ok(DICTS[lang]?.[k], `${lang}.${k}`);
  assert.equal(DICTS.en.mission_status_limit, 'Limit reached');
  assert.equal(DICTS.tr.chat_system_sender, 'Sistem');
});
