// F6 (wave 6 FE-FOLLOWUP): nested-repo confirm on project save, open-only list objects,
// cached health on window focus, design/ hidden from git.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

const { isOpenTask, isOpenQuestion, recomputeStats } = await import('../src/public/js/data.js');
const { handleRealtimeEvent } = await import('../src/public/js/realtime.js');
const { state } = await import('../src/public/js/state.js');
const { isNestedRepoError, saveProjectRequest } = await import('../src/public/js/modals.js');
const { DICTS: translations } = await import('../src/public/js/i18n.js');

// ---- item 2: open-only list objects ---------------------------------------------

test('isOpenTask: COMPLETED and CANCELLED are closed, everything else is open', () => {
  assert.equal(isOpenTask('COMPLETED'), false);
  assert.equal(isOpenTask('CANCELLED'), false);
  for (const s of ['PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER']) assert.equal(isOpenTask(s), true, s);
});

test('isOpenQuestion: ANSWERED and CANCELLED are closed, everything else is open', () => {
  assert.equal(isOpenQuestion('ANSWERED'), false);
  assert.equal(isOpenQuestion('CANCELLED'), false);
  for (const s of ['PENDING_MANAGER', 'ESCALATED_TO_USER']) assert.equal(isOpenQuestion(s), true, s);
});

test('recomputeStats no longer reports a completed count', () => {
  const obj = { seats: [], tasks: [{ id: 't1', status: 'IN_PROGRESS' }], questions: [] };
  recomputeStats(obj);
  assert.equal(obj.stats.active_tasks, 1);
  assert.equal('completed_tasks' in obj.stats, false);
});

function withListState(fn) {
  const keys = ['teams', 'teamData', 'activeTeamId', 'activeProjectId', 'savedProjects', 'selectedSeatId', 'centerTab'];
  const prev = Object.fromEntries(keys.map((k) => [k, state[k]]));
  try {
    state.activeTeamId = 'team-1';
    state.activeProjectId = 'proj-1';
    state.selectedSeatId = null;
    state.centerTab = 'teams';
    state.teams = [
      { id: 'team-1', seats: [], tasks: [{ id: 't1', status: 'IN_PROGRESS' }], questions: [{ id: 'q1', status: 'ESCALATED_TO_USER' }] },
      { id: 'team-2', seats: [], tasks: [{ id: 't1', status: 'IN_PROGRESS' }], questions: [] },
    ];
    state.savedProjects = [
      { id: 'proj-1', team_id: 'team-1', seats: [], tasks: [{ id: 't1', status: 'IN_PROGRESS' }], questions: [{ id: 'q1', status: 'ESCALATED_TO_USER' }] },
    ];
    state.teamData = {
      team: { id: 'team-1', seats: [] },
      tasks: [{ id: 't1', status: 'IN_PROGRESS' }],
      questions: [{ id: 'q1', status: 'ESCALATED_TO_USER' }],
      messages: [],
      activity_logs: [],
    };
    fn();
  } finally {
    for (const k of keys) state[k] = prev[k];
  }
}

const taskEvt = (payload) => ({ team_id: 'team-1', project_id: 'proj-1', type: 'TASK_UPDATED', payload });
const questionEvt = (payload) => ({ team_id: 'team-1', project_id: 'proj-1', type: 'QUESTION_UPDATED', payload });

test('a COMPLETED task event removes the task from the team and project list objects', () => {
  withListState(() => {
    handleRealtimeEvent(taskEvt({ id: 't1', status: 'COMPLETED' }));
    assert.deepEqual(state.teams[0].tasks, []);
    assert.deepEqual(state.savedProjects[0].tasks, []);
    assert.equal(state.teams[0].stats.active_tasks, 0);
    assert.equal(state.savedProjects[0].stats.active_tasks, 0);
    // Another team's list is untouched; the state route keeps the closed task.
    assert.equal(state.teams[1].tasks.length, 1);
    assert.equal(state.teamData.tasks.length, 1);
    assert.equal(state.teamData.tasks[0].status, 'COMPLETED');
  });
});

test('an IN_PROGRESS task event upserts the task into the team and project list objects', () => {
  withListState(() => {
    handleRealtimeEvent(taskEvt({ id: 't2', status: 'IN_PROGRESS', title: 'New' }));
    assert.deepEqual(state.teams[0].tasks.map((x) => x.id), ['t2', 't1']);
    assert.deepEqual(state.savedProjects[0].tasks.map((x) => x.id), ['t2', 't1']);
    assert.equal(state.teams[0].stats.active_tasks, 2);
    handleRealtimeEvent(taskEvt({ id: 't2', status: 'BLOCKED_MANAGER' }));
    assert.equal(state.teams[0].tasks.length, 2);
    assert.equal(state.teams[0].tasks[0].status, 'BLOCKED_MANAGER');
  });
});

test('an ANSWERED question event removes it from the list objects; an open one is upserted', () => {
  withListState(() => {
    handleRealtimeEvent(questionEvt({ id: 'q1', status: 'ANSWERED' }));
    assert.deepEqual(state.teams[0].questions, []);
    assert.deepEqual(state.savedProjects[0].questions, []);
    assert.equal(state.teamData.questions[0].status, 'ANSWERED', 'state route keeps the answered question');
    handleRealtimeEvent(questionEvt({ id: 'q2', status: 'PENDING_MANAGER' }));
    assert.deepEqual(state.teams[0].questions.map((x) => x.id), ['q2']);
    assert.deepEqual(state.savedProjects[0].questions.map((x) => x.id), ['q2']);
  });
});

// ---- item 1: project inside another repository ----------------------------------

const SERVER_TEXT =
  'The project directory lies inside another git repository (C:\\repo). ' +
  'Choose the repository root, or confirm with allow_nested_repo.';

test('isNestedRepoError: matches the code, or the server text fetchJson keeps', () => {
  assert.equal(isNestedRepoError(Object.assign(new Error('x'), { code: 'project_inside_other_repo' })), true);
  assert.equal(isNestedRepoError(new Error(SERVER_TEXT)), true);
  assert.equal(isNestedRepoError(new Error('Project path is required')), false);
  assert.equal(isNestedRepoError(null), false);
});

test('project save retries with allow_nested_repo after a confirmed project_inside_other_repo answer', async () => {
  const bodies = [];
  const send = async (body) => {
    bodies.push(body);
    if (!body.allow_nested_repo) throw new Error(SERVER_TEXT);
    return { project: { id: 'p1', name: body.name } };
  };
  let confirmCalls = 0;
  const confirm = async () => {
    confirmCalls += 1;
    return true;
  };
  const res = await saveProjectRequest({ name: 'A', project_path: 'C:\\repo\\sub' }, { send, confirm });
  assert.equal(res.project.id, 'p1');
  assert.equal(confirmCalls, 1);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], { name: 'A', project_path: 'C:\\repo\\sub', allow_nested_repo: true });
  assert.equal('allow_nested_repo' in bodies[0], false);
});

test('project save does not retry after the nested-repo confirm is cancelled', async () => {
  const bodies = [];
  const send = async (body) => {
    bodies.push(body);
    throw new Error(SERVER_TEXT);
  };
  await assert.rejects(
    saveProjectRequest({ name: 'A', project_path: 'x' }, { send, confirm: async () => false }),
    (err) => err.message === SERVER_TEXT
  );
  assert.equal(bodies.length, 1);
});

test('project save does not ask for confirmation on other errors', async () => {
  let confirmCalls = 0;
  await assert.rejects(
    saveProjectRequest(
      { name: 'A', project_path: 'x' },
      {
        send: async () => {
          throw new Error('Project path is required');
        },
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
      }
    )
  );
  assert.equal(confirmCalls, 0);
});

test('modals.js: the nested-repo confirm is not a danger dialog and uses translated text', () => {
  const src = read('js/modals.js');
  assert.match(src, /t\('confirm_nested_repo_title'\)/);
  assert.match(src, /t\('confirm_nested_repo_message'\)/);
  assert.match(src, /t\('confirm_nested_repo_ok'\)/);
  assert.match(src, /danger:\s*false/);
  assert.match(src, /saveProjectRequest\(/);
});

test('i18n: nested-repo keys exist in en and tr, Turkish with diacritics', () => {
  for (const k of ['confirm_nested_repo_title', 'confirm_nested_repo_message', 'confirm_nested_repo_ok']) {
    assert.ok(translations.en[k], `en.${k}`);
    assert.ok(translations.tr[k], `tr.${k}`);
    assert.notEqual(translations.en[k], translations.tr[k], k);
  }
  assert.match(translations.tr.confirm_nested_repo_message, /[çğışöüİ]/);
});

// ---- item 3: health on window focus ---------------------------------------------

test('main.js: the focus handler reads cached health (no refresh) and re-reads after 5 s', () => {
  const src = read('js/main.js');
  const m = src.match(/const refreshHealthOnFocus = \(\) => \{([\s\S]*?)\n  \};/);
  assert.ok(m, 'refreshHealthOnFocus found');
  const body = m[1];
  assert.equal(body.includes('refresh=1'), false);
  assert.doesNotMatch(body, /loadHealth\(\s*true/);
  assert.match(body, /setTimeout\(/);
  assert.match(body, /HEALTH_REREAD_MS/);
  // The read the handler uses is a plain (cached) one, and main.js never forces a probe.
  assert.match(src, /const readHealth = \(\) =>\s*loadHealth\(\)/);
  assert.doesNotMatch(src, /loadHealth\(\s*true/);
});

test('config.js: the refresh button keeps a forced probe and re-reads after 5 s', () => {
  const src = read('js/config.js');
  const i = src.indexOf("closest('#btnRefreshCliStatus')");
  assert.ok(i !== -1);
  const block = src.slice(i, src.indexOf('return;', i));
  assert.match(block, /onHealthRefreshCb\(true\)/);
  assert.match(block, /setTimeout\(/);
  assert.match(block, /HEALTH_REREAD_MS/);
});

test('HEALTH_REREAD_MS is 5 s', async () => {
  const { HEALTH_REREAD_MS } = await import('../src/public/js/config.js');
  assert.equal(HEALTH_REREAD_MS, 5000);
});

// ---- item 4: design/ hidden from git --------------------------------------------

test('.gitignore lists design/', () => {
  const lines = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes('design/'));
});

test('README.md has no line mentioning design/', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.equal(readme.split(/\r?\n/).some((l) => l.includes('design/')), false);
});
