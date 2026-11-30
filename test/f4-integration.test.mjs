// F4 integration pass: stale team-state guard, project activation, answer rollback,
// "checking" runtime tone, WS-first start-up and the static markup the wave-4 writers need.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

const data = await import('../src/public/js/data.js');
const { state } = await import('../src/public/js/state.js');
const { buildRuntimeSummary } = await import('../src/public/js/header.js');
const { DICTS: translations, setLocale } = await import('../src/public/js/i18n.js');
setLocale('en');

// fetchJson reads the rig token through document.querySelector; showToast looks up #toastContainer.
// The stub is removed again after each call so realtime's deferred flush sees no DOM.
async function withFetch(impl, fn) {
  const prevFetch = globalThis.fetch;
  const hadDoc = 'document' in globalThis;
  const prevDoc = globalThis.document;
  globalThis.fetch = impl;
  globalThis.document = { querySelector: () => null, getElementById: () => null };
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
  }
}

const jsonResponse = (body, ok = true) => ({
  ok,
  status: ok ? 200 : 500,
  json: async () => body,
});

test('isCurrentTeamStateResponse: only the latest response for the active team is applied', () => {
  const { isCurrentTeamStateResponse } = data;
  assert.equal(typeof isCurrentTeamStateResponse, 'function');
  assert.equal(isCurrentTeamStateResponse({ seq: 3, latestSeq: 3, teamId: 't1', activeTeamId: 't1' }), true);
  assert.equal(isCurrentTeamStateResponse({ seq: 2, latestSeq: 3, teamId: 't1', activeTeamId: 't1' }), false);
  assert.equal(isCurrentTeamStateResponse({ seq: 3, latestSeq: 3, teamId: 't1', activeTeamId: 't2' }), false);
  assert.equal(isCurrentTeamStateResponse({ seq: 3, latestSeq: 3, teamId: 't1', activeTeamId: null }), false);
});

test('trimTeamSnapshot keeps the last 500 messages and the last 1000 activity logs', () => {
  const { trimTeamSnapshot } = data;
  assert.equal(typeof trimTeamSnapshot, 'function');
  const snap = {
    messages: Array.from({ length: 620 }, (_, i) => ({ id: i })),
    activity_logs: Array.from({ length: 1300 }, (_, i) => ({ id: i })),
  };
  trimTeamSnapshot(snap);
  assert.equal(snap.messages.length, 500);
  assert.equal(snap.messages[0].id, 120);
  assert.equal(snap.messages.at(-1).id, 619);
  assert.equal(snap.activity_logs.length, 1000);
  assert.equal(snap.activity_logs[0].id, 300);
  const empty = trimTeamSnapshot({});
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(empty.activity_logs, []);
});

test('loadTeamState ignores a response for a team that is no longer active', async () => {
  state.activeTeamId = 'tNew';
  state.teamData = { team: { id: 'tNew', seats: [] } };
  await withFetch(
    async () => jsonResponse({ team: { id: 'tOld', seats: [] }, messages: [], activity_logs: [] }),
    () => data.loadTeamState('tOld', 'p1')
  );
  assert.equal(state.teamData.team.id, 'tNew');
});

test('loadTeamState: an older response arriving last does not overwrite the newer one', async () => {
  state.activeTeamId = 't1';
  state.teamData = null;
  const pending = [];
  await withFetch(
    (url) =>
      new Promise((resolve) => {
        pending.push({ url, resolve });
      }),
    async () => {
      const first = data.loadTeamState('t1', 'pA');
      const second = data.loadTeamState('t1', 'pB');
      await new Promise((r) => setImmediate(r));
      assert.equal(pending.length, 2);
      pending[1].resolve(jsonResponse({ team: { id: 't1', seats: [] }, marker: 'B' }));
      await second;
      pending[0].resolve(jsonResponse({ team: { id: 't1', seats: [] }, marker: 'A' }));
      await first;
    }
  );
  assert.equal(state.teamData.marker, 'B');
});

test('activateProject clears the active team when the project has none', async () => {
  state.teams = [{ id: 'tA', name: 'A', seats: [] }];
  state.savedProjects = [
    { id: 'p1', name: 'One', team_id: 'tA' },
    { id: 'p2', name: 'Two', team_id: '' },
  ];
  state.activeProjectId = 'p1';
  state.activeTeamId = 'tA';
  state.teamData = { team: { id: 'tA', seats: [] } };
  const urls = [];
  await withFetch(
    async (url) => {
      urls.push(url);
      if (url === '/api/teams') return jsonResponse({ teams: state.teams });
      if (url === '/api/saved-projects') return jsonResponse({ projects: state.savedProjects });
      throw new Error(`unexpected fetch ${url}`);
    },
    () => data.activateProject('p2')
  );
  assert.equal(state.activeProjectId, 'p2');
  assert.equal(state.activeTeamId, null);
  assert.equal(state.teamData, null);
  assert.ok(!urls.some((u) => u.includes('/state')), 'no team state is fetched for a team-less project');
});

test('submitQuestionAnswer restores the question when the POST fails', async () => {
  state.teamData = {
    team: { id: 't1', seats: [] },
    questions: [{ id: 'q1', status: 'ESCALATED_TO_USER', user_answer: null }],
  };
  await withFetch(
    async () => {
      throw new Error('offline');
    },
    () => data.submitQuestionAnswer('q1', 'yes')
  );
  const q = state.teamData.questions[0];
  assert.equal(q.status, 'ESCALATED_TO_USER');
  assert.equal(q.user_answer, null);
});

test('submitQuestionAnswer keeps the optimistic answer when the POST succeeds', async () => {
  state.teamData = {
    team: { id: 't1', seats: [] },
    questions: [{ id: 'q2', status: 'ESCALATED_TO_USER', user_answer: null }],
  };
  await withFetch(async () => jsonResponse({ ok: true }), () => data.submitQuestionAnswer('q2', 'go'));
  assert.equal(state.teamData.questions[0].status, 'ANSWERED');
  assert.equal(state.teamData.questions[0].user_answer, 'go');
});

test('data.js re-renders through scheduleRender and reports failures with i18n keys', () => {
  const src = read('js/data.js');
  const fn = src.slice(src.indexOf('export async function submitQuestionAnswer'));
  const body = fn.slice(0, fn.search(/\r?\n\}\r?\n/));
  assert.match(body, /scheduleRender\(/);
  assert.doesNotMatch(body, /renderWorkspaceInbox\(|renderNodeGraph\(|renderHeaderBar\(/);
  assert.match(body, /t\('toast_answer_failed'/);
});

test('quickjump and the header switcher use activateProject', () => {
  assert.match(read('js/quickjump.js'), /activateProject\(/);
  assert.match(read('js/header.js'), /handlers\.activateProject/);
  assert.match(read('js/main.js'), /setHeaderHandlers\(\{[^}]*activateProject/);
});

test('buildRuntimeSummary without a health result -> tone checking', () => {
  assert.equal(buildRuntimeSummary(undefined).tone, 'checking');
  assert.equal(buildRuntimeSummary(null, null).tone, 'checking');
  assert.equal(buildRuntimeSummary({}, []).tone, 'error');
  assert.match(read('styles.css'), /\.rig-runtime-dot\[data-tone='checking'\]/);
  assert.match(read('js/header.js'), /t\('runtimes_checking'\)/);
});

test('index.html: settings stylesheet, static Security tab, live toast region', () => {
  const html = read('index.html');
  const inbox = html.indexOf('href="/css/inbox.css"');
  const settings = html.indexOf('href="/css/settings.css"');
  assert.ok(inbox !== -1 && settings > inbox, 'settings.css must be linked after inbox.css');
  const appearance = html.indexOf('data-config-tab="appearance"');
  const security = html.indexOf('data-config-tab="security"');
  assert.ok(appearance !== -1 && security > appearance, 'Security tab must follow Appearance');
  assert.match(html, /data-config-tab="security" data-i18n="cfg_tab_security"/);
  const toast = html.match(/<div\b[^>]*\bid="toastContainer"[^>]*>/)?.[0] || '';
  assert.match(toast, /aria-live="polite"/);
  assert.match(toast, /role="status"/);
});

test('main.js: window controls bound; events held before the socket connects; failed load still connects', () => {
  const src = read('js/main.js');
  assert.match(src, /import \{ bindWindowControls \} from '\.\/window-controls\.js';/);
  const init = src.slice(src.indexOf('async function init()'));
  assert.match(init, /bindWindowControls\(\);/);
  const hold = init.indexOf('holdRealtimeEvents();');
  const connect = init.indexOf('connectWebSocket(');
  const load = init.indexOf('loadTeams()');
  assert.ok(hold !== -1 && connect > hold, 'holdRealtimeEvents must run before connectWebSocket');
  assert.ok(load > connect, 'the socket connects before the first load');
  assert.match(init, /toast_load_failed/);
  assert.match(init, /finally \{\s*releaseRealtimeEvents\(\);/);
  assert.match(src, /onViewShown: \(\) => scheduleRender\(\)/);
});

test('every new wave-4 key exists in en and tr with matching placeholders', () => {
  const keys = [
    'cfg_tab_security', 'cfg_sec_intro', 'cfg_sec_mode_label', 'cfg_sec_mode_bypass',
    'cfg_sec_mode_bypass_desc', 'cfg_sec_mode_workspace', 'cfg_sec_mode_workspace_desc',
    'cfg_sec_mode_readonly', 'cfg_sec_mode_readonly_desc', 'cfg_sec_experimental',
    'cfg_sec_experimental_note', 'cfg_sec_bypass_warning', 'cfg_sec_env_label',
    'cfg_sec_env_inherit', 'cfg_sec_env_minimal', 'cfg_sec_env_inherit_desc',
    'cfg_sec_env_minimal_desc', 'cfg_sec_env_extra_label', 'cfg_sec_env_extra_help',
    'cfg_sec_env_extra_disabled', 'cfg_sec_env_invalid', 'win_restore',
    'btn_resume_team', 'mission_paused', 'mission_stopped', 'mission_bypass_badge',
    'mission_bypass_title', 'toast_team_paused', 'toast_team_resumed', 'toast_pause_failed',
    'runtimes_checking', 'studio_can_spawn', 'studio_can_spawn_help', 'studio_permission_label',
    'studio_permission_inherit', 'toast_answer_failed', 'toast_load_failed',
  ];
  const ph = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const k of keys) {
    assert.equal(typeof translations.en[k], 'string', `en.${k} missing`);
    assert.equal(typeof translations.tr[k], 'string', `tr.${k} missing`);
    assert.deepEqual(ph(translations.tr[k]), ph(translations.en[k]), `placeholders differ for ${k}`);
  }
  assert.equal(translations.tr.cfg_tab_security, 'Güvenlik');
  assert.equal(translations.tr.mission_paused, 'Duraklatıldı');
  assert.match(translations.en.cfg_sec_env_invalid, /\{names\}/);
});
