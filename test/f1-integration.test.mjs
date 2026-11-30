// F1-W2: the team modal is gone; every former entry point leads to Teams Studio.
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

test('index.html no longer contains the team modal or its inner ids', () => {
  const html = read('index.html');
  for (const id of [
    'teamModal', 'modalTitle', 'teamModalError', 'formTeamId', 'formTeamName', 'formTeamDesc',
    'btnAddSeatRow', 'seatRowsContainer', 'btnDeleteTeam', 'btnCancelModal', 'btnSaveTeam', 'btnCloseModal',
  ]) {
    assert.equal(html.includes(`id="${id}"`), false, `index.html still contains #${id}`);
  }
  assert.equal(html.includes('teamModal'), false);
});

test('no file under src/public/js references the team modal functions', () => {
  const banned = [
    'openTeamModal', 'saveTeamFromModal', 'addSeatRowToDOM', 'renderModalSeatRows',
    'pendingSelectNewTeamInProjectModal', 'teamModal', 'seatRowsContainer',
  ];
  const hits = [];
  for (const f of jsFiles()) {
    const src = read(`js/${f}`);
    for (const name of banned) if (src.includes(name)) hits.push(`${f}: ${name}`);
  }
  assert.deepEqual(hits, []);
});

test('main.js posts no roster to the bare /api/teams route (Studio save block is gone)', () => {
  const src = read('js/main.js');
  assert.equal(/fetchJson\(\s*['"`]\/api\/teams['"`]\s*,/.test(src), false);
  assert.equal(src.includes('onSaveAgent'), false);
});

test('main.js hands { onAssign, onChanged } to renderTeamsStudio', () => {
  const src = read('js/main.js');
  const m = src.match(/renderTeamsStudio\(\{([\s\S]*?)\n\s*\}\);/);
  assert.ok(m, 'renderTeamsStudio({ ... }) call found');
  assert.match(m[1], /\bonAssign\b/);
  assert.match(m[1], /\bonChanged\b/);
});

test('former modal entry points lead to Teams Studio', () => {
  const main = read('js/main.js');
  assert.match(main, /btnStudioNewTeam/);
  assert.match(main, /createTeamFromTemplate/);
  assert.match(main, /focusStudioTeam/);
  assert.match(main, /onNewTeam:\s*\w+/);
  assert.match(main, /missionTeamLink/);
  const modals = read('js/modals.js');
  assert.match(modals, /btnQuickNewTeamFromProject/);
  assert.match(modals, /createTeamFromTemplate/);
  assert.match(modals, /toast_team_created_in_studio/);
  assert.equal(modals.includes("'btnStudioNewTeam'"), false, 'btnStudioNewTeam is bound once, in main.js');
  const qj = read('js/quickjump.js');
  assert.match(qj, /focusStudioTeam\(\s*id\s*\)/);
  assert.match(qj, /setCenterTab\(\s*'teams'\s*\)/);
  assert.ok(read('index.html').includes('id="missionTeamLink"'));
});

test('one stop-seat path: stopSeat drives the inspector button, stopSelectedSeat is gone', () => {
  const data = read('js/data.js');
  assert.match(data, /export async function stopSeat\(seatId\)/);
  for (const f of jsFiles()) {
    assert.equal(read(`js/${f}`).includes('stopSelectedSeat'), false, `${f} still uses stopSelectedSeat`);
  }
  assert.match(read('js/main.js'), /btnStopSeat'\)\?\.addEventListener\('click',\s*\(\)\s*=>\s*stopSeat\(state\.selectedSeatId\)\)/);
});

test('assignTeamToProject keeps the active team when the target is another project', () => {
  const data = read('js/data.js');
  const body = data.slice(data.indexOf('export async function assignTeamToProject('));
  assert.match(
    body,
    /projectId === state\.activeProjectId \? nextTeamId \|\| null : state\.activeTeamId/,
    'Studio onAssign(projectId, teamId) may target a non-active project'
  );
});

test('the quick-new toast key exists in en and tr', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  for (const loc of ['en', 'tr']) {
    assert.equal(typeof DICTS[loc].toast_team_created_in_studio, 'string');
    assert.ok(DICTS[loc].toast_team_created_in_studio.length > 0);
    assert.equal(typeof DICTS[loc].mission_team_link_aria, 'string');
  }
});

test('resolveActiveTeamId: precedence and the E4 keep-flag case', async () => {
  const { resolveActiveTeamId } = await import('../src/public/js/data.js');
  const teams = [{ id: 'A' }, { id: 'B' }];

  // E4: keep flag and no active project keeps the current team when it still exists.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: null, activeTeamId: 'B', preferTeamId: 'A', keepProjectTeamUnchanged: true }),
    'B'
  );
  // ...and drops it when it was deleted.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: null, activeTeamId: 'gone', keepProjectTeamUnchanged: true }),
    null
  );
  // Keep flag with a project: the project's team wins over the current team.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: { id: 'p', team_id: 'A' }, activeTeamId: 'B', keepProjectTeamUnchanged: true }),
    'A'
  );
  // Project whose team was deleted -> null.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: { id: 'p', team_id: 'gone' }, activeTeamId: 'B', keepProjectTeamUnchanged: true }),
    null
  );
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: { id: 'p', team_id: 'gone' }, activeTeamId: 'B' }),
    null
  );
  // Without the keep flag a known preferTeamId still beats the project's team.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: { id: 'p', team_id: 'A' }, activeTeamId: null, preferTeamId: 'B' }),
    'B'
  );
  // Unknown preferTeamId falls back to the project's team.
  assert.equal(
    resolveActiveTeamId({ teams, activeProj: { id: 'p', team_id: 'A' }, preferTeamId: 'zzz' }),
    'A'
  );
  // No project: keep a known current team, otherwise null.
  assert.equal(resolveActiveTeamId({ teams, activeProj: null, activeTeamId: 'A' }), 'A');
  assert.equal(resolveActiveTeamId({ teams, activeProj: null, activeTeamId: 'zzz', preferTeamId: 'yyy' }), null);
  assert.equal(resolveActiveTeamId({ teams: undefined, activeProj: undefined }), null);
});
