// F3b: team pause / resume (team-halt.js), TEAM_HALT_CHANGED in realtime.js and the mission card
// controls in workspace.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

const { haltView, pauseTeam, resumeTeam, applyTeamHalt } = await import('../src/public/js/team-halt.js');
const { handleRealtimeEvent } = await import('../src/public/js/realtime.js');
const { state } = await import('../src/public/js/state.js');

// ---- haltView ---------------------------------------------------------------------

test('haltView: no team cannot toggle and shows no pill', () => {
  for (const team of [null, undefined]) {
    assert.deepEqual(haltView(team), {
      state: 'running',
      buttonKey: 'btn_pause_team',
      pillKey: null,
      canToggle: false,
    });
  }
});

test('haltView: a running team offers Pause', () => {
  for (const halted of [null, undefined]) {
    assert.deepEqual(haltView({ id: 't1', halted }), {
      state: 'running',
      buttonKey: 'btn_pause_team',
      pillKey: null,
      canToggle: true,
    });
  }
});

test('haltView: a paused team offers Resume and shows the Paused pill', () => {
  assert.deepEqual(haltView({ id: 't1', halted: 'paused' }), {
    state: 'paused',
    buttonKey: 'btn_resume_team',
    pillKey: 'mission_paused',
    canToggle: true,
  });
});

test('haltView: a stopped team offers Resume and shows the Stopped pill', () => {
  assert.deepEqual(haltView({ id: 't1', halted: 'stopped' }), {
    state: 'stopped',
    buttonKey: 'btn_resume_team',
    pillKey: 'mission_stopped',
    canToggle: true,
  });
});

test('haltView: an unknown halted value is treated as running', () => {
  assert.equal(haltView({ id: 't1', halted: 'bogus' }).state, 'running');
});

// ---- pauseTeam / resumeTeam ---------------------------------------------------------

async function withFetchStub(response, fn) {
  const calls = [];
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  globalThis.document = { querySelector: () => ({ getAttribute: () => 'tok-1' }) };
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: response.ok !== false,
      json: async () => response.body,
    };
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

test('pauseTeam: POSTs /api/teams/:id/pause and returns the parsed body', async () => {
  const body = { ok: true, team_id: 'team 1', halted: 'paused', held_turns: 2 };
  await withFetchStub({ body }, async (calls) => {
    const out = await pauseTeam('team 1');
    assert.deepEqual(out, body);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/teams/team%201/pause');
    assert.equal(calls[0].options.method, 'POST');
    // UI-SESSION: the dashboard authenticates with its session cookie; no token from the page.
    assert.equal(calls[0].options.headers['X-Rig-UI'], '1');
    assert.equal('X-Rig-Token' in calls[0].options.headers, false);
    assert.equal(calls[0].options.credentials, 'same-origin');
  });
});

test('resumeTeam: POSTs /api/teams/:id/resume and returns the parsed body', async () => {
  const body = { ok: true, team_id: 't1', halted: null, released_turns: 3 };
  await withFetchStub({ body }, async (calls) => {
    const out = await resumeTeam('t1');
    assert.deepEqual(out, body);
    assert.equal(calls[0].url, '/api/teams/t1/resume');
    assert.equal(calls[0].options.method, 'POST');
  });
});

test('pauseTeam: a failed request rejects with the server error', async () => {
  await withFetchStub({ ok: false, body: { error: 'team_not_found' } }, async () => {
    await assert.rejects(() => pauseTeam('nope'), /team_not_found/);
  });
});

// ---- applyTeamHalt ------------------------------------------------------------------

test('applyTeamHalt: updates the active team and the matching list entry only', () => {
  const st = {
    teamData: { team: { id: 't1', halted: null } },
    teams: [
      { id: 't1', halted: null },
      { id: 't2', halted: null },
    ],
  };
  assert.equal(applyTeamHalt(st, 't1', 'paused'), true, 'active team changed');
  assert.equal(st.teamData.team.halted, 'paused');
  assert.equal(st.teams[0].halted, 'paused');
  assert.equal(st.teams[1].halted, null);

  assert.equal(applyTeamHalt(st, 't2', 'stopped'), false, 'active team untouched');
  assert.equal(st.teamData.team.halted, 'paused');
  assert.equal(st.teams[1].halted, 'stopped');

  applyTeamHalt(st, 't1', undefined);
  assert.equal(st.teamData.team.halted, null, 'missing halted means running');
});

// ---- TEAM_HALT_CHANGED ----------------------------------------------------------------

function withStubState(fn) {
  const keys = ['teamData', 'teams', 'activeTeamId', 'activeProjectId', 'savedProjects', 'centerTab'];
  const prev = Object.fromEntries(keys.map((k) => [k, state[k]]));
  try {
    state.savedProjects = [];
    state.activeTeamId = 'team-1';
    state.activeProjectId = 'proj-1';
    state.centerTab = 'teams';
    state.teams = [
      { id: 'team-1', name: 'One', halted: null },
      { id: 'team-2', name: 'Two', halted: null },
    ];
    state.teamData = { team: { id: 'team-1', name: 'One', halted: null, seats: [] }, tasks: [] };
    fn();
  } finally {
    for (const k of keys) state[k] = prev[k];
  }
}

test('TEAM_HALT_CHANGED: updates the active team and its team list entry', () => {
  withStubState(() => {
    handleRealtimeEvent({
      type: 'TEAM_HALT_CHANGED',
      team_id: 'team-1',
      payload: { team_id: 'team-1', halted: 'paused', held_turns: 1 },
    });
    assert.equal(state.teamData.team.halted, 'paused');
    assert.equal(state.teams[0].halted, 'paused');
    assert.equal(state.teams[1].halted, null);

    handleRealtimeEvent({
      type: 'TEAM_HALT_CHANGED',
      team_id: 'team-1',
      payload: { team_id: 'team-1', halted: null, held_turns: 0 },
    });
    assert.equal(state.teamData.team.halted, null);
    assert.equal(state.teams[0].halted, null);
  });
});

test('TEAM_HALT_CHANGED: another team updates only the team list', () => {
  withStubState(() => {
    handleRealtimeEvent({
      type: 'TEAM_HALT_CHANGED',
      team_id: 'team-2',
      payload: { team_id: 'team-2', halted: 'stopped', held_turns: 0 },
    });
    assert.equal(state.teams[1].halted, 'stopped');
    assert.equal(state.teams[0].halted, null);
    assert.equal(state.teamData.team.halted, null);
  });
});

test('TEAM_HALT_CHANGED: the payload team id is used when the envelope has none', () => {
  withStubState(() => {
    handleRealtimeEvent({ type: 'TEAM_HALT_CHANGED', payload: { team_id: 'team-1', halted: 'stopped' } });
    assert.equal(state.teamData.team.halted, 'stopped');
  });
});

// ---- renderWorkspaceMissionCard with a minimal fake DOM --------------------------------

function fakeEl(classes = []) {
  const cls = new Set(classes);
  const attrs = new Map();
  return {
    textContent: '',
    innerHTML: '',
    title: '',
    disabled: false,
    classList: {
      contains: (c) => cls.has(c),
      toggle: (c, on) => {
        const want = on === undefined ? !cls.has(c) : Boolean(on);
        if (want) cls.add(c);
        else cls.delete(c);
        return want;
      },
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
  };
}

async function renderCard(team) {
  const { renderWorkspaceMissionCard } = await import('../src/public/js/workspace.js');
  const { t } = await import('../src/public/js/i18n.js');
  const els = {
    workspaceMissionCard: fakeEl(),
    missionTitle: fakeEl(),
    missionMeta: fakeEl(),
    missionSteps: fakeEl(),
    btnStopTeam: fakeEl(),
    missionTeamLink: fakeEl(['hidden']),
    missionBypassBadge: fakeEl(['hidden']),
    missionPausedPill: fakeEl(['rig-pill', 'rig-pill-warn', 'hidden']),
    btnPauseTeam: fakeEl(['hidden', 'rig-btn']),
  };
  const eyebrow = fakeEl();
  const prevDocument = globalThis.document;
  const keys = ['teamData', 'savedProjects', 'activeProjectId'];
  const prev = Object.fromEntries(keys.map((k) => [k, state[k]]));
  globalThis.document = {
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel === '#missionEyebrow > span:not([id])' ? eyebrow : null),
  };
  try {
    state.savedProjects = [];
    state.activeProjectId = null;
    state.teamData = team ? { team: { seats: [], ...team }, tasks: [], questions: [], messages: [], activity_logs: [] } : null;
    renderWorkspaceMissionCard();
  } finally {
    for (const k of keys) state[k] = prev[k];
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
  return { els, eyebrow, t };
}

async function clickPause({ halted, response }) {
  const { togglePauseActiveTeam } = await import('../src/public/js/workspace.js');
  const els = {};
  // No #toastContainer: showToast returns early.
  const getEl = (id) =>
    id === 'toastContainer' ? null : (els[id] ||= fakeEl(id === 'btnPauseTeam' ? ['hidden', 'rig-btn'] : []));
  const calls = [];
  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const keys = ['teamData', 'teams', 'savedProjects', 'activeProjectId'];
  const prev = Object.fromEntries(keys.map((k) => [k, state[k]]));
  globalThis.document = { getElementById: getEl, querySelector: () => null };
  let disabledDuringRequest = null;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, method: options.method });
    disabledDuringRequest = getEl('btnPauseTeam').disabled;
    return { ok: response.ok !== false, json: async () => response.body };
  };
  try {
    state.savedProjects = [];
    state.activeProjectId = null;
    state.teams = [{ id: 't1', halted }, { id: 't2', halted: null }];
    state.teamData = { team: { id: 't1', name: 'A', halted, seats: [] }, tasks: [] };
    await togglePauseActiveTeam();
    return {
      calls,
      disabledDuringRequest,
      btn: getEl('btnPauseTeam'),
      teamHalted: state.teamData.team.halted,
      listHalted: state.teams.map((tm) => tm.halted),
    };
  } finally {
    for (const k of keys) state[k] = prev[k];
    globalThis.fetch = prevFetch;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

test('pause click: a running team is paused, the button is disabled while the request runs', async () => {
  const out = await clickPause({
    halted: null,
    response: { body: { ok: true, team_id: 't1', halted: 'paused', held_turns: 1 } },
  });
  assert.deepEqual(out.calls, [{ url: '/api/teams/t1/pause', method: 'POST' }]);
  assert.equal(out.disabledDuringRequest, true);
  assert.equal(out.btn.disabled, false, 're-enabled after the request');
  assert.equal(out.teamHalted, 'paused');
  assert.deepEqual(out.listHalted, ['paused', null]);
  assert.equal(out.btn.getAttribute('aria-pressed'), 'true');
});

test('pause click: a stopped team is resumed', async () => {
  const out = await clickPause({
    halted: 'stopped',
    response: { body: { ok: true, team_id: 't1', halted: null, released_turns: 0 } },
  });
  assert.deepEqual(out.calls, [{ url: '/api/teams/t1/resume', method: 'POST' }]);
  assert.equal(out.teamHalted, null);
  assert.deepEqual(out.listHalted, [null, null]);
});

test('pause click: a failed request leaves the state unchanged', async () => {
  const out = await clickPause({ halted: null, response: { ok: false, body: { error: 'boom' } } });
  assert.equal(out.calls.length, 1);
  assert.equal(out.teamHalted, null);
  assert.deepEqual(out.listHalted, [null, null]);
  assert.equal(out.btn.disabled, false);
});

test('mission card: no team hides the pause button, pill, badge and team link', async () => {
  const { els } = await renderCard(null);
  for (const id of ['btnPauseTeam', 'missionPausedPill', 'missionBypassBadge', 'missionTeamLink']) {
    assert.ok(els[id].classList.contains('hidden'), `#${id} hidden without a team`);
  }
});

test('mission card: running bypass team shows Pause, the bypass badge and the team link', async () => {
  const { els, eyebrow, t } = await renderCard({ id: 't1', name: 'Alpha', halted: null, effective_permission_mode: 'bypass' });
  const btn = els.btnPauseTeam;
  assert.equal(btn.classList.contains('hidden'), false);
  assert.equal(btn.textContent, t('btn_pause_team'));
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(btn.getAttribute('data-i18n'), 'btn_pause_team');
  assert.equal(btn.disabled, false);
  assert.ok(els.missionPausedPill.classList.contains('hidden'));
  assert.equal(els.missionBypassBadge.classList.contains('hidden'), false);
  assert.equal(els.missionBypassBadge.textContent, t('mission_bypass_badge'));
  assert.equal(els.missionBypassBadge.title, t('mission_bypass_title'));
  assert.equal(eyebrow.textContent, `${t('mission_current')} ·`);
  assert.equal(els.missionTeamLink.classList.contains('hidden'), false);
  assert.equal(els.missionTeamLink.textContent, 'Alpha');
  assert.equal(els.missionTeamLink.getAttribute('aria-label'), t('mission_team_link_aria', { name: 'Alpha' }));
});

test('mission card: paused team shows Resume pressed and the warn pill; no bypass badge', async () => {
  const { els, t } = await renderCard({ id: 't1', name: 'A', halted: 'paused', effective_permission_mode: 'workspace' });
  assert.equal(els.btnPauseTeam.textContent, t('btn_resume_team'));
  assert.equal(els.btnPauseTeam.getAttribute('aria-pressed'), 'true');
  const pill = els.missionPausedPill;
  assert.equal(pill.classList.contains('hidden'), false);
  assert.equal(pill.textContent, t('mission_paused'));
  assert.ok(pill.classList.contains('rig-pill-warn'));
  assert.equal(pill.classList.contains('rig-pill-danger'), false);
  assert.ok(els.missionBypassBadge.classList.contains('hidden'));
});

test('mission card: stopped team shows Resume and the danger pill; missing mode hides the badge', async () => {
  const { els, t } = await renderCard({ id: 't1', name: 'A', halted: 'stopped' });
  assert.equal(els.btnPauseTeam.textContent, t('btn_resume_team'));
  assert.equal(els.btnPauseTeam.getAttribute('aria-pressed'), 'false');
  const pill = els.missionPausedPill;
  assert.equal(pill.textContent, t('mission_stopped'));
  assert.ok(pill.classList.contains('rig-pill-danger'));
  assert.equal(pill.classList.contains('rig-pill-warn'), false);
  assert.ok(els.missionBypassBadge.classList.contains('hidden'));
});

// ---- static checks ----------------------------------------------------------------------

test('workspace.js: drives the pause button, pill, bypass badge and team link', () => {
  const src = read('js/workspace.js');
  for (const id of ['btnPauseTeam', 'missionPausedPill', 'missionBypassBadge', 'missionTeamLink']) {
    assert.ok(src.includes(`'${id}'`), `workspace.js must reference #${id}`);
  }
  // mission_paused / mission_stopped / btn_*_team arrive through haltView (tested above).
  for (const key of [
    'mission_bypass_badge',
    'mission_bypass_title',
    'toast_team_paused',
    'toast_team_resumed',
    'toast_pause_failed',
    'mission_team_link_aria',
  ]) {
    assert.ok(src.includes(`'${key}'`), `workspace.js must use i18n key ${key}`);
  }
  assert.ok(src.includes('haltView('), 'labels come from haltView');
  assert.ok(src.includes("'aria-pressed'"), 'pause button sets aria-pressed');
});

test('workspace.js: no hard-coded English for the halt controls', () => {
  const src = read('js/workspace.js');
  for (const word of ['Pause', 'Resume', 'Paused', 'Stopped', 'Bypass', 'Bypass mode', 'Current mission']) {
    const re = new RegExp(`['"\`]${word}\\b`);
    assert.equal(re.test(src), false, `hard-coded "${word}" in workspace.js`);
  }
});

test('workspace.js: the pause click handler is bound in bindWorkspaceEvents', () => {
  const src = read('js/workspace.js');
  const start = src.indexOf('export function bindWorkspaceEvents');
  assert.ok(start !== -1);
  const body = src.slice(start);
  assert.match(body, /getElementById\('btnPauseTeam'\)[\s\S]*?addEventListener\('click'/);
  assert.equal((src.match(/addEventListener\('click', togglePauseActiveTeam\)/g) || []).length, 1, 'bound once');
});

test('realtime.js: TEAM_HALT_CHANGED schedules mission, header and matrix', () => {
  const src = read('js/realtime.js');
  assert.match(src, /TEAM_HALT_CHANGED[\s\S]{0,400}scheduleRender\('mission', 'header', 'matrix'\)/);
});

test('lanes.css: pause button sized as designed and hidden wins', () => {
  const css = read('css/lanes.css');
  assert.match(css, /#btnPauseTeam[^{]*\{[^}]*height:\s*36px/);
  assert.match(css, /#btnPauseTeam\.hidden[^{]*\{\s*display:\s*none/);
  // Only tokens, no raw design hex in the new rules.
  const rule = css.slice(css.indexOf('#btnPauseTeam'));
  assert.equal(/#E4E2DC|#FFFFFF/i.test(rule), false);
});
