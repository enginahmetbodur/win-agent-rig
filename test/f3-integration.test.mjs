// FE-INT3: static checks for the wave-3 frontend integration (screens Lanes, Graph, Matrix, Inbox).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'src', 'public');
const JS_DIR = path.join(PUBLIC_DIR, 'js');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
const jsFiles = () => fs.readdirSync(JS_DIR).filter((f) => f.endsWith('.js'));

// Keys requested by the four wave-3 screen writers (wave3-reports/*.md, "i18n keys needed"),
// plus the plural nouns behind tCount.
const WAVE3_KEYS = [
  // lanes + mission
  'lanes_bar_plan', 'lanes_needs_you', 'mission_started', 'mission_elapsed_min', 'mission_elapsed_hm',
  'mission_step_done', 'mission_step_blocked', 'mission_step_active', 'mission_step_queued',
  'mission_step_cancelled', 'mission_steps_label',
  // graph
  'graph_subagent_of',
  // matrix
  'matrix_heading', 'matrix_team_active', 'matrix_goal_label', 'matrix_project_state_idle',
  'matrix_project_state_running', 'matrix_project_state_waiting', 'matrix_project_state_error',
  'noun_project_one', 'noun_project_other', 'noun_team_one', 'noun_team_other',
  // inbox + activity + tasks view
  'activity_dispatched', 'activity_dispatched_one', 'activity_reported', 'activity_user_said',
  'activity_you', 'activity_spawned', 'activity_escalated', 'activity_project_saved',
  'activity_team_assigned', 'activity_empty', 'time_just_now', 'time_min_ago',
  'inbox_count_aria', 'inbox_unknown_agent', 'inbox_answer_label', 'inbox_answer_required',
  'btn_send_answer', 'matrix_inbox_empty_desc',
  'task_status_PENDING', 'task_status_IN_PROGRESS', 'task_status_BLOCKED_MANAGER',
  'task_status_COMPLETED', 'task_status_CANCELLED',
  'question_status_PENDING_MANAGER', 'question_status_ESCALATED_TO_USER',
  'question_status_ANSWERED', 'question_status_CANCELLED',
  'tasks_assignee', 'tasks_id', 'tasks_hops', 'tasks_completion_report',
  'questions_manager_reply', 'questions_your_reply',
];

test('every wave-3 key exists in en and tr with a non-empty string', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  const missing = [];
  for (const k of WAVE3_KEYS) {
    for (const loc of ['en', 'tr']) {
      if (typeof DICTS[loc][k] !== 'string' || !DICTS[loc][k]) missing.push(`${loc}:${k}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('en and tr dictionaries have the same key set', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  const en = Object.keys(DICTS.en).sort();
  const tr = Object.keys(DICTS.tr).sort();
  assert.deepEqual(en.filter((k) => !(k in DICTS.tr)), [], 'keys only in en');
  assert.deepEqual(tr.filter((k) => !(k in DICTS.en)), [], 'keys only in tr');
});

test('tCount builds singular / plural counts in en and tr', async () => {
  const { tCount, setLocale, t } = await import('../src/public/js/i18n.js');
  try {
    setLocale('en');
    assert.equal(tCount('noun_project', 1), '1 project');
    assert.equal(tCount('noun_project', 2), '2 projects');
    assert.equal(tCount('noun_team', 1), '1 team');
    assert.equal(tCount('noun_team', 0), '0 teams');
    assert.equal(
      t('matrix_heading', { projects: tCount('noun_project', 2), teams: tCount('noun_team', 2) }),
      '2 projects, 2 teams'
    );
    setLocale('tr');
    assert.equal(tCount('noun_project', 1), '1 proje');
    assert.equal(tCount('noun_project', 2), '2 proje');
    assert.equal(tCount('noun_team', 3), '3 ekip');
    assert.equal(
      t('matrix_heading', { projects: tCount('noun_project', 1), teams: tCount('noun_team', 1) }),
      '1 proje, 1 ekip'
    );
  } finally {
    setLocale('en');
  }
});

test('matrix.js builds its heading with tCount', () => {
  const src = read('js/matrix.js');
  assert.match(src, /tCount\(\s*'noun_project'/);
  assert.match(src, /tCount\(\s*'noun_team'/);
});

test('inbox renderers are wired; chat.js renderEscalatedQuestions is no longer called', () => {
  for (const f of jsFiles()) {
    if (f === 'chat.js') continue;
    assert.ok(!read(`js/${f}`).includes('renderEscalatedQuestions'), `${f} still references renderEscalatedQuestions`);
  }
  for (const f of ['main.js', 'realtime.js']) {
    assert.match(read(`js/${f}`), /renderWorkspaceInbox\(/, `${f} must call renderWorkspaceInbox`);
  }
  // data.js repaints the inbox through the batched renderer (realtime.js maps 'inbox' to it).
  assert.match(read('js/data.js'), /scheduleRender\(/, 'data.js must repaint through scheduleRender');
  assert.match(read('js/data.js'), /'inbox'/, "data.js must schedule the 'inbox' part");
  assert.match(read('js/main.js'), /renderMatrixInbox\(/, 'main.js must call renderMatrixInbox');
  assert.match(read('js/data.js'), /pushSessionActivity\(\{\s*kind: 'team_assigned'/);
  assert.match(read('js/modals.js'), /pushSessionActivity\(\{\s*kind: 'project_saved'/);
  // inbox.js stays a leaf module (state.js, i18n.js and the pure lanes-model.js only), so callers
  // cannot form a cycle; lanes-model.js itself must not import anything that imports inbox.js.
  const importsOf = (f) =>
    [...new Set([...read(`js/${f}`).matchAll(/from\s+'\.\/([\w-]+\.js)'/g)].map((m) => m[1]))].sort();
  const inboxImports = importsOf('inbox.js');
  const allowed = ['i18n.js', 'lanes-model.js', 'state.js'];
  assert.deepEqual(inboxImports.filter((f) => !allowed.includes(f)), [], `inbox.js imports ${inboxImports}`);
  assert.ok(inboxImports.includes('state.js') && inboxImports.includes('i18n.js'));
  if (inboxImports.includes('lanes-model.js')) {
    const lm = importsOf('lanes-model.js');
    assert.deepEqual(lm.filter((f) => !['i18n.js', 'state.js'].includes(f)), [], `lanes-model.js imports ${lm}`);
  }
});

test('realtime.js refreshes the inbox on NEW_MESSAGE and SEAT_ADDED', () => {
  // Since the wave-4 batching, branches queue scheduleRender('inbox', ...) and the RENDERERS
  // table maps 'inbox' to renderWorkspaceInbox.
  // Only the active-team section (after the teamData guard); the savedProjects loop above also tests these types.
  const full = read('js/realtime.js');
  const guard = full.indexOf('if (!state.teamData');
  assert.ok(guard !== -1, 'teamData guard missing');
  const src = full.slice(guard);
  const branch = (type) => {
    const start = src.indexOf(`type === '${type}'`);
    assert.ok(start !== -1, `${type} branch missing`);
    const next = src.indexOf('} else if (type ===', start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  };
  const queuesInbox = /scheduleRender\([^)]*'inbox'/;
  assert.match(branch('NEW_MESSAGE'), queuesInbox);
  assert.match(branch('SEAT_ADDED'), queuesInbox);
  assert.match(branch('QUESTION_UPDATED'), queuesInbox);
  assert.match(full, /\binbox:\s*\(\)\s*=>\s*renderWorkspaceInbox\(/, "RENDERERS.inbox must call renderWorkspaceInbox");
});

test('dead graph handlers and the setRightTab shim are gone', () => {
  const main = read('js/main.js');
  assert.ok(!main.includes('setGraphSelectionHandler'), 'main.js still sets a graph selection handler');
  assert.ok(!main.includes('setGraphStopSeatHandler'), 'main.js still sets a graph stop handler');
  for (const f of jsFiles()) {
    assert.ok(!read(`js/${f}`).includes('setRightTab'), `${f} still references setRightTab`);
  }
  assert.match(read('js/quickjump.js'), /openInspector\(\s*seatId,\s*'activity'\s*\)/);
});

test('#matrixSummaryHeading is rendered by matrix.js, not by static translation', () => {
  const tag = read('index.html').match(/<[a-z0-9]+\b[^>]*\bid="matrixSummaryHeading"[^>]*>/)?.[0];
  assert.ok(tag, '#matrixSummaryHeading missing from index.html');
  assert.ok(!tag.includes('data-i18n'), tag);
});

test('graph.css uses the neutral avatar tokens instead of hex colours', () => {
  const css = read('css/graph.css');
  assert.ok(!/#EEF0F3/i.test(css));
  assert.match(css, /var\(--avatar-neutral-bg\)/);
});

const PALETTE = /(?:^|[\s"'`:])(?:bg|text|border|ring|from|to|via|fill|stroke|divide|shadow|outline|placeholder|accent|caret|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+/;

test('no Tailwind palette colours or ping / pulse animations in js/*.js or index.html', () => {
  const problems = [];
  const files = [...jsFiles().map((f) => `js/${f}`), 'index.html'];
  for (const rel of files) {
    read(rel).split('\n').forEach((line, i) => {
      if (PALETTE.test(line) || /\banimate-(?:ping|pulse)\b/.test(line)) problems.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(problems, []);
});

test('screens share the provider chip class, the status label and the initials helper', () => {
  // graph.js writes the class literally; matrix.js uses CLI_META[cli].badgeClass from state.js.
  assert.match(read('js/graph.js'), /rig-provider-badge rig-provider-\$\{/);
  assert.match(read('js/matrix.js'), /\.badgeClass\}/);
  for (const v of Object.values({ s: read('js/state.js') })) {
    for (const m of v.matchAll(/badgeClass:\s*'([^']+)'/g)) assert.match(m[1], /^rig-provider-badge rig-provider-[a-z]+$/);
  }
  // Visible seat status text is the short label on every screen (lanes row, graph node, matrix worker).
  for (const f of ['graph.js', 'matrix.js', 'workspace.js']) {
    const src = read(`js/${f}`);
    assert.match(src, /\.shortLabel/, `${f} must show getStatusMeta().shortLabel`);
  }
  assert.ok(!/escapeHtml\(\s*st\.label\s*\)/.test(read('js/graph.js')), 'graph.js node status must use st.shortLabel');
  for (const f of ['graph.js', 'matrix.js', 'workspace.js', 'inbox.js']) {
    const src = read(`js/${f}`);
    assert.ok(!/function\s+\w*[Ii]nitials\w*\s*\(/.test(src), `${f} defines its own initials helper`);
  }
});
