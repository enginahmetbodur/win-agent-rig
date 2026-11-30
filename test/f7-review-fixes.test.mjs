// F7: fixes from the frontend code review (wave4-reports/review-frontend.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (name) => readFileSync(new URL(`../src/public/js/${name}`, import.meta.url), 'utf8');

const { renderSafeMarkdown, MARKDOWN_MAX_CHARS } = await import('../src/public/js/state.js');
const { t, setLocale, DICTS } = await import('../src/public/js/i18n.js');
const { runRenderSteps } = await import('../src/public/js/realtime.js');

// ---- H1: renderSafeMarkdown and dollar patterns ----------------------------------------

test('H1: 22 fenced blocks with $`$` render in linear size and do not throw', () => {
  const block = '```\na $`$` b\n```';
  const input = Array.from({ length: 22 }, () => block).join('\n\n');
  const started = Date.now();
  const html = renderSafeMarkdown(input);
  assert.ok(Date.now() - started < 1000);
  assert.ok(html.length < 5000, `output grew to ${html.length}`);
  assert.equal((html.match(/a \$`\$` b/g) || []).length, 22);
});

test('H1: 14 fenced blocks with $` keep their text and stay small', () => {
  const input = Array.from({ length: 14 }, (_, i) => `\`\`\`\nx${i} $\` y\n\`\`\``).join('\n\n');
  const html = renderSafeMarkdown(input);
  assert.ok(html.length < 3000, `output grew to ${html.length}`);
  for (let i = 0; i < 14; i++) assert.ok(html.includes(`x${i} $\` y`));
});

test('H1: inline code `$$` renders as $$', () => {
  const html = renderSafeMarkdown('price `$$` here');
  assert.ok(html.includes('<code class="rig-inline-code">$$</code>'), html);
});

test('H1: echo $$ $& done in a fenced block renders verbatim', () => {
  const html = renderSafeMarkdown('```\necho $$ $& done\n```');
  assert.ok(html.includes('echo $$ $&amp; done'), html);
  assert.ok(!html.includes('\u0000'));
});

test('H1: NUL characters are stripped, so placeholders cannot be forged', () => {
  const html = renderSafeMarkdown('see \u0000RIGCB0\u0000 and [x](https://a.example/\u0000RIGIC0\u0000)\n```\ncode\n```');
  assert.ok(!html.includes('\u0000'));
  assert.equal((html.match(/<pre class="rig-code-block">/g) || []).length, 1);
  assert.ok(html.includes('href="https://a.example/RIGIC0"'), html);
});

test('H1: text beyond the cap renders as escaped plain text with a truncated note', () => {
  setLocale('en');
  assert.equal(MARKDOWN_MAX_CHARS, 200000);
  const input = '<b>**x**</b>'.repeat(20000) + 'TAIL_MARKER';
  const html = renderSafeMarkdown(input);
  assert.ok(!html.includes('<b>'));
  assert.ok(!html.includes('<strong>'));
  assert.ok(html.includes('&lt;b&gt;**x**&lt;/b&gt;'));
  assert.ok(!html.includes('TAIL_MARKER'));
  assert.ok(html.includes(t('md_truncated', { count: MARKDOWN_MAX_CHARS })));
});

test('H1: one throwing renderer does not stop the others', () => {
  const ran = [];
  const errors = [];
  runRenderSteps(
    [
      ['a', () => ran.push('a')],
      ['inbox', () => {
        throw new RangeError('Invalid string length');
      }],
      ['chat', () => ran.push('chat')],
      ['graph', () => ran.push('graph')],
    ],
    (msg) => errors.push(msg)
  );
  assert.deepEqual(ran, ['a', 'chat', 'graph']);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /inbox/);
});

test('H1: main.js renderAll runs every part through runRenderSteps', () => {
  const main = src('main.js');
  const body = main.slice(main.indexOf('function renderAll()'), main.indexOf('function bindUIEvents()'));
  assert.match(body, /runRenderSteps\(/);
  for (const fn of ['renderWorkspaceInbox', 'renderChatStream', 'renderNodeGraph', 'renderInspector']) {
    assert.ok(body.includes(fn), fn);
  }
});

// ---- L3: t() and dollar signs -----------------------------------------------------------

test('L3: t() keeps dollar patterns in variables literal', () => {
  setLocale('en');
  const out = t('confirm_remove_seat', { name: 'a$`b$&c$$' });
  assert.ok(out.includes('"a$`b$&c$$"'), out);
});

test('md_truncated exists in en and tr', () => {
  assert.ok(DICTS.en.md_truncated);
  assert.ok(DICTS.tr.md_truncated);
});

// ---- H2: the Studio sends the version the form was rendered from ------------------------

const studio = await import('../src/public/js/teams-studio.js');
const svc = await import('../src/public/js/teams-service.js');

test('H2: a dirty form kept across a refresh keeps its render-time version; save sends it', () => {
  // Rendered from server data at version 3.
  let ed = studio.editorAfterRender(null, { key: 't1:s1', version: 3, keep: false });
  ed = studio.editorMarkedDirty(ed, 't1:s1');
  // Background refresh: the stored team moved to version 4, the dirty form is kept.
  ed = studio.editorAfterRender(ed, { key: 't1:s1', version: 4, keep: true });
  assert.equal(ed.version, 3);
  assert.equal(ed.dirty, true);
  // The request body carries expected_version 3.
  assert.deepEqual(svc.withVersion({ a: 1 }, ed.version), {
    a: 1,
    expected_version: 3,
  });
  // A re-render from server data takes the new version.
  ed = studio.editorAfterRender(ed, { key: 't1:s1', version: 4, keep: false });
  assert.equal(ed.version, 4);
  assert.equal(ed.dirty, false);
});

test('H2: static: seat and card saves send the remembered version, not teamVersion()', () => {
  const s = src('teams-studio.js');
  assert.match(s, /patchSeat\(teamId, seatId, patch, editor\.version\)/);
  assert.match(s, /saveTeamMeta\([\s\S]{0,400}?cardEdit\.version \?\? teamVersion\(teamId\)\s*\)/);
  assert.ok(!/patchSeat\([^)]*teamVersion\(/.test(s));
});

// ---- H3: typed input is never discarded without asking -----------------------------------

test('H3: shouldConfirmDiscard is true only for unsaved edits', () => {
  assert.equal(studio.shouldConfirmDiscard({ dirty: false }, { teamId: null, dirty: false }), false);
  assert.equal(studio.shouldConfirmDiscard({ dirty: true }, { teamId: null, dirty: false }), true);
  assert.equal(studio.shouldConfirmDiscard({ dirty: false }, { teamId: 't1', dirty: true }), true);
  assert.equal(studio.shouldConfirmDiscard({ dirty: false }, { teamId: null, dirty: true }), false);
});

test('H3: confirmDiscardIfDirty answers true at once when nothing is dirty', () => {
  let asked = 0;
  const res = studio.confirmDiscardIfDirty({ confirm: () => (asked++, Promise.resolve(false)) });
  assert.equal(res, true);
  assert.equal(asked, 0);
});

test('H3: static: every reset path asks confirmDiscardIfDirty first', () => {
  const s = src('teams-studio.js');
  const fnBody = (name) => {
    const i = s.indexOf(name);
    assert.ok(i >= 0, name);
    return s.slice(i, i + 700);
  };
  assert.match(fnBody('async function selectSeat('), /confirmDiscardIfDirty\(/);
  assert.match(fnBody('[data-studio-edit]'), /confirmDiscardIfDirty\(/);
  assert.match(fnBody("[data-seat-add]"), /confirmDiscardIfDirty\(/);
  assert.match(fnBody('async function requestCloseDrawer('), /confirmDiscardIfDirty\(/);
  // The discard dialog is not a danger dialog and uses translated text.
  const guard = fnBody('export function confirmDiscardIfDirty(');
  assert.match(guard, /danger: false/);
  assert.match(guard, /t\('studio_discard_title'\)/);
  for (const k of ['studio_discard_title', 'studio_discard_message', 'studio_discard_ok']) {
    assert.ok(DICTS.en[k] && DICTS.tr[k], k);
  }
});

test('H3: setCenterTab asks canLeaveView and a refusal keeps the current tab', async () => {
  const { setCenterTab, setLayoutHandlers } = await import('../src/public/js/layout.js');
  const { state } = await import('../src/public/js/state.js');
  const hadDoc = 'document' in globalThis;
  if (!hadDoc) globalThis.document = { getElementById: () => null };
  try {
    state.centerTab = 'teams';
    let answer = false;
    const asked = [];
    setLayoutHandlers({ canLeaveView: (from, to) => (asked.push([from, to]), answer) });
    setCenterTab('graph');
    assert.equal(state.centerTab, 'teams');
    let resolveIt;
    answer = new Promise((r) => (resolveIt = r));
    setCenterTab('matrix');
    assert.equal(state.centerTab, 'teams');
    resolveIt(true);
    await answer;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(state.centerTab, 'matrix');
    answer = true;
    setCenterTab('graph');
    assert.equal(state.centerTab, 'graph');
    assert.deepEqual(asked.map((a) => a[0]), ['teams', 'teams', 'matrix']);
  } finally {
    setLayoutHandlers({ canLeaveView: () => true });
    if (!hadDoc) delete globalThis.document;
  }
});

test('H3: static: main.js registers canLeaveView with the Studio guard', () => {
  const main = src('main.js');
  assert.match(main, /canLeaveView:[\s\S]{0,120}leaveStudio\(\)/);
  assert.match(main, /function leaveStudio\(\) \{[\s\S]{0,200}confirmDiscardIfDirty\(\)/);
});

test("H2: the Studio's own write moves an open form to the server version; a foreign refresh does not", () => {
  let card = { teamId: 't1', dirty: true, version: 3 };
  card = studio.adoptVersion(card, true, 4); // own write (add agent) returned version 4
  assert.equal(card.version, 4);
  assert.equal(card.dirty, true);
  // A foreign refresh to version 5 never calls adoptVersion: the save still sends 4 and gets a 409.
  assert.deepEqual(svc.withVersion({ name: 'x' }, card.version), { name: 'x', expected_version: 4 });
  assert.equal(studio.adoptVersion(card, false, 5).version, 4);
});

test('H2: static: every Studio write is followed by adoptOwnWrite', () => {
  const s = src('teams-studio.js');
  for (const call of ['await patchSeat(', 'await saveTeamMeta(', 'await addSeat(', 'await removeSeat(']) {
    const i = s.indexOf(call);
    assert.ok(i >= 0, call);
    assert.match(s.slice(i, i + 420), /adoptOwnWrite\(teamId\)/, call);
  }
});

// ---- M1: team events are applied only to that team's data -------------------------------

const { state } = await import('../src/public/js/state.js');
const realtime = await import('../src/public/js/realtime.js');

test('M1: an event for the new team is not written into the old team data during a switch', () => {
  const prev = { teamData: state.teamData, activeTeamId: state.activeTeamId, activeProjectId: state.activeProjectId };
  try {
    state.teamData = { team: { id: 'A', seats: [{ id: 'a1' }] }, messages: [], tasks: [], questions: [] };
    state.activeTeamId = 'B'; // activateProject moved on; the B snapshot is not in yet
    state.activeProjectId = null;
    realtime.handleRealtimeEvent({ type: 'SEAT_ADDED', team_id: 'B', payload: { id: 'b9', name: 'x' } });
    realtime.handleRealtimeEvent({ type: 'NEW_MESSAGE', team_id: 'B', payload: { id: 'm1', content: 'hi' } });
    assert.deepEqual(state.teamData.team.seats.map((s) => s.id), ['a1']);
    assert.equal(state.teamData.messages.length, 0);
  } finally {
    Object.assign(state, prev);
  }
});

test('M1: static: loadTeams and activateProject hold realtime events until the snapshot is in', () => {
  const d = src('data.js');
  const body = (name) => d.slice(d.indexOf(name), d.indexOf('\n}\n', d.indexOf(name)));
  for (const fn of ['export async function loadTeams(', 'export async function activateProject(']) {
    const b = body(fn);
    assert.match(b, /holdRealtimeEvents\(\)/, fn);
    assert.match(b, /finally\s*\{[\s\S]*releaseRealtimeEvents\(\)/, fn);
  }
});

// ---- M2: loadTeams drops stale responses -------------------------------------------------

test('M2: an older loadTeams resolving after a newer one does not overwrite state', async () => {
  const data = await import('../src/public/js/data.js');
  const realFetch = globalThis.fetch;
  const hadDoc = 'document' in globalThis;
  if (!hadDoc) globalThis.document = { querySelector: () => null, getElementById: () => null };
  const pending = [];
  globalThis.fetch = (url) =>
    new Promise((resolve) => pending.push({ url: String(url), resolve }));
  const reply = (entry, body) => entry.resolve({ ok: true, json: async () => body });
  const prev = { teams: state.teams, savedProjects: state.savedProjects, activeProjectId: state.activeProjectId, activeTeamId: state.activeTeamId, teamData: state.teamData };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  try {
    state.activeProjectId = 'p1';
    state.activeTeamId = null;
    const older = data.loadTeams(null, 'p1');
    await tick();
    const newer = data.loadTeams(null, 'p2');
    await tick();
    const teamsCalls = pending.filter((p) => p.url === '/api/teams');
    assert.equal(teamsCalls.length, 2);
    // Newer first: teams v4, projects p1 + p2, no team on p2.
    reply(teamsCalls[1], { teams: [{ id: 't1', version: 4, seats: [] }] });
    await tick();
    reply(pending.find((p) => p.url === '/api/saved-projects'), {
      projects: [{ id: 'p1', team_id: null }, { id: 'p2', team_id: null }],
    });
    await newer;
    assert.equal(state.activeProjectId, 'p2');
    // Older resolves late with version 3 and p1: dropped.
    reply(teamsCalls[0], { teams: [{ id: 't1', version: 3, seats: [] }] });
    await tick();
    for (const p of pending.filter((p) => p.url === '/api/saved-projects').slice(1)) {
      reply(p, { projects: [{ id: 'p1', team_id: null }, { id: 'p2', team_id: null }] });
    }
    await older;
    assert.equal(state.teams[0].version, 4);
    assert.equal(state.activeProjectId, 'p2');
  } finally {
    globalThis.fetch = realFetch;
    if (!hadDoc) delete globalThis.document;
    Object.assign(state, prev);
  }
});

// ---- M3: a failed answer keeps the typed text --------------------------------------------

test('M3: the answer draft survives a failed submit and is cleared only when accepted', async () => {
  const inbox = await import('../src/public/js/inbox.js');
  inbox.setAnswerDraft('q1', 'a long answer');
  assert.equal(await inbox.submitAnswerKeepingDraft('q1', 'a long answer', async () => false), false);
  assert.equal(inbox.getAnswerDraft('q1'), 'a long answer');
  assert.equal(
    await inbox.submitAnswerKeepingDraft('q1', 'a long answer', async () => {
      throw new Error('down');
    }),
    false
  );
  assert.equal(inbox.getAnswerDraft('q1'), 'a long answer');
  assert.equal(await inbox.submitAnswerKeepingDraft('q1', 'a long answer', async () => true), true);
  assert.equal(inbox.getAnswerDraft('q1'), '');
});

test('M3: static: drafts are written on input and restored on every render', () => {
  const s = src('inbox.js');
  assert.match(s, /addEventListener\('input', \(\) => \{\s*setAnswerDraft\(qid, input\.value\)/);
  assert.match(s, /getAnswerDraft\(/);
});

// ---- M4: focus trap for dialogs and drawers ----------------------------------------------

function fakeDoc() {
  return {
    activeElement: null,
    listeners: new Set(),
    addEventListener(type, fn) {
      if (type === 'keydown') this.listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'keydown') this.listeners.delete(fn);
    },
    key(key, extra = {}) {
      const e = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra };
      for (const fn of [...this.listeners]) fn(e);
      return e;
    },
  };
}
function fakeEl(doc, name) {
  const el = { name, isConnected: true, focus: () => (doc.activeElement = el) };
  return el;
}
function fakeContainer(children) {
  return { querySelectorAll: () => children, contains: (x) => children.includes(x) };
}

test('M4: trapFocus moves focus in, keeps Tab / Shift+Tab inside and restores focus on release', async () => {
  const { trapFocus } = await import('../src/public/js/focus-trap.js');
  const doc = fakeDoc();
  const opener = fakeEl(doc, 'opener');
  opener.focus();
  const a = fakeEl(doc, 'a');
  const b = fakeEl(doc, 'b');
  const c = fakeEl(doc, 'c');
  const release = trapFocus(fakeContainer([a, b, c]), { doc });
  assert.equal(doc.activeElement, a);
  doc.key('Tab');
  assert.equal(doc.activeElement, b);
  doc.key('Tab');
  doc.key('Tab');
  assert.equal(doc.activeElement, a, 'wraps forward');
  doc.key('Tab', { shiftKey: true });
  assert.equal(doc.activeElement, c, 'wraps backward');
  release();
  assert.equal(doc.activeElement, opener);
  assert.equal(doc.listeners.size, 0);
});

test('M4: Escape closes only the top-most trap; initialFocus is honoured', async () => {
  const { trapFocus } = await import('../src/public/js/focus-trap.js');
  const doc = fakeDoc();
  const opener = fakeEl(doc, 'opener');
  opener.focus();
  const a = fakeEl(doc, 'a');
  const b = fakeEl(doc, 'b');
  const x = fakeEl(doc, 'x');
  const closed = [];
  let releaseLower;
  releaseLower = trapFocus(fakeContainer([a, b]), {
    doc,
    initialFocus: b,
    onEscape: () => {
      closed.push('lower');
      releaseLower();
    },
  });
  assert.equal(doc.activeElement, b);
  let releaseUpper;
  releaseUpper = trapFocus(fakeContainer([x]), {
    doc,
    onEscape: () => {
      closed.push('upper');
      releaseUpper();
    },
  });
  assert.equal(doc.activeElement, x);
  doc.key('Escape');
  assert.deepEqual(closed, ['upper']);
  assert.equal(doc.activeElement, b, 'focus back to the lower layer');
  doc.key('Escape');
  assert.deepEqual(closed, ['upper', 'lower']);
  assert.equal(doc.activeElement, opener);
});

test('M4: static: modals, Studio drawer and inspector use trapFocus; toast re-exports nextFocusIndex', () => {
  assert.match(src('modals.js'), /trapFocus\(/);
  assert.match(src('teams-studio.js'), /trapFocus\(/);
  assert.match(src('layout.js'), /trapFocus\(/);
  assert.match(src('toast.js'), /from '\.\/focus-trap\.js'/);
  const m = src('modals.js');
  const fn = (name) => m.slice(m.indexOf(name), m.indexOf('\n}\n', m.indexOf(name)));
  assert.match(fn('function showProjectModal('), /trapFocus\(/);
  assert.match(fn('function closeProjectModal('), /release\?\.\(\)/);
  assert.match(fn('export async function openProjectModal('), /showProjectModal\(/);
  assert.match(fn('export async function openFolderBrowser('), /trapFocus\(/);
  assert.match(fn('function closeFolderBrowser('), /release\?\.\(\)/);
  const st = src('teams-studio.js');
  assert.match(st.slice(st.indexOf('function openDrawer('), st.indexOf('function closeDrawer(')), /trapFocus\(/);
});

// ---- L1: folder rows are buttons ----------------------------------------------------------

test('L1: static: folder browser rows render as <button type="button"> with the old classes', () => {
  const m = src('modals.js');
  const body = m.slice(m.indexOf('function renderFolderBrowserDirs()'), m.indexOf('async function createFolderFromInlineBar()'));
  assert.match(body, /<button\s+type="button"\s+data-path="\$\{escapeHtml\(d\.path\)\}"\s+class="fb-dir-item /);
  assert.ok(!/<div\s+data-path=/.test(body));
});

// ---- L2: focus-restore selector is escaped -------------------------------------------------

test('L2: attrSelector escapes quotes and backslashes in the value', async () => {
  const { attrSelector } = await import('../src/public/js/header.js');
  const sel = attrSelector('data-project-id', 'a"b\\c');
  assert.equal(sel, '[data-project-id="a\\"b\\\\c"]');
  const realCss = globalThis.CSS;
  globalThis.CSS = { escape: (v) => `ESC(${v})` };
  try {
    assert.equal(attrSelector('data-x', 'v'), '[data-x="ESC(v)"]');
  } finally {
    if (realCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = realCss;
  }
  assert.ok(!/`\[\$\{attr\}="\$\{focused\.getAttribute\(attr\)\}"\]`/.test(src('header.js')));
});

// ---- Carried over: "Change directory" asks before using a folder inside another repo ------

test('change directory: a nested-repo refusal asks once and resends with allow_nested_repo', async () => {
  const { changeDirectoryRequest } = await import('../src/public/js/header.js');
  const calls = [];
  const send = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    if (!body.allow_nested_repo) {
      const err = new Error('Folder is inside another repository; send allow_nested_repo to confirm');
      err.code = 'project_inside_other_repo';
      throw err;
    }
    return { ok: true };
  };
  let asked = 0;
  await changeDirectoryRequest(
    { teamId: 't1', projectId: 'p1', activeProj: null, selectedPath: 'C:\\r\\sub' },
    { send, confirm: async () => (asked++, true) }
  );
  assert.equal(asked, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/api/teams/t1/project');
  assert.deepEqual(calls[1].body, { project_path: 'C:\\r\\sub', project_id: 'p1', allow_nested_repo: true });

  // Cancel: the original error is rethrown and nothing else is sent.
  calls.length = 0;
  await assert.rejects(
    changeDirectoryRequest(
      { teamId: 't1', projectId: 'p1', activeProj: null, selectedPath: 'x' },
      { send, confirm: async () => false }
    ),
    /allow_nested_repo/
  );
  assert.equal(calls.length, 1);

  // No team: the saved project is re-posted through the same flow.
  calls.length = 0;
  await changeDirectoryRequest(
    { teamId: null, projectId: 'p1', activeProj: { id: 'p1', name: 'P', team_id: '', use_worktrees: true }, selectedPath: 'y' },
    { send, confirm: async () => true }
  );
  assert.equal(calls[0].url, '/api/saved-projects');
  assert.equal(calls[1].body.allow_nested_repo, true);
});

test('M4: a trap with nothing focusable never swallows Tab', async () => {
  const { trapFocus } = await import('../src/public/js/focus-trap.js');
  const doc = fakeDoc();
  const release = trapFocus(fakeContainer([]), { doc });
  const e = doc.key('Tab');
  assert.equal(e.defaultPrevented, false);
  release();
});
