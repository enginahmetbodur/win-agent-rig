// Pure header model helpers (F2-W3b): runtime summary and project switcher items.
import test from 'node:test';
import assert from 'node:assert/strict';

const { buildRuntimeSummary, buildProjectSwitcherItems } = await import(
  '../src/public/js/header.js'
);
const { setLocale } = await import('../src/public/js/i18n.js');
setLocale('en');

const okCli = (extra = {}) => ({ installed: true, logged_in: true, version: '1.0.0', ...extra });

test('buildRuntimeSummary: all enabled CLIs ok -> tone ok with the right count', () => {
  const health = { claude: okCli(), codex: okCli(), agy: okCli() };
  const res = buildRuntimeSummary(health, ['claude', 'codex', 'agy']);
  assert.equal(res.count, 3);
  assert.equal(res.tone, 'ok');
  assert.match(res.tooltip, /claude/);
  assert.match(res.tooltip, /codex/);
});

test('buildRuntimeSummary: disabled CLIs are ignored', () => {
  const health = {
    claude: okCli(),
    codex: { installed: false },
    ollama: okCli({ enabled: false }),
  };
  const res = buildRuntimeSummary(health, ['claude', 'ollama']);
  assert.equal(res.count, 1);
  assert.equal(res.tone, 'ok');
  assert.doesNotMatch(res.tooltip, /codex/);
  assert.doesNotMatch(res.tooltip, /ollama/);
});

test('buildRuntimeSummary: one CLI logged out -> warn', () => {
  const health = { claude: okCli(), codex: okCli({ logged_in: false }) };
  const res = buildRuntimeSummary(health, ['claude', 'codex']);
  assert.equal(res.count, 1);
  assert.equal(res.tone, 'warn');
  assert.match(res.tooltip, /codex/);
});

test('buildRuntimeSummary: an available update -> warn but still counted', () => {
  const health = {
    claude: okCli({ update_available: true, latest_version: '2.0.0' }),
    codex: okCli(),
  };
  const res = buildRuntimeSummary(health, ['claude', 'codex']);
  assert.equal(res.count, 2);
  assert.equal(res.tone, 'warn');
  assert.match(res.tooltip, /2\.0\.0/);
});

test('buildRuntimeSummary: none ok -> error', () => {
  const health = { claude: { installed: false }, codex: okCli({ logged_in: false }) };
  const res = buildRuntimeSummary(health, ['claude', 'codex']);
  assert.equal(res.count, 0);
  assert.equal(res.tone, 'error');
});

test('buildRuntimeSummary: missing input (no health result yet) -> checking; empty -> error', () => {
  assert.deepEqual(
    { ...buildRuntimeSummary(null, null), tooltip: '' },
    { count: 0, tone: 'checking', tooltip: '' }
  );
  assert.equal(buildRuntimeSummary(undefined).tone, 'checking');
  assert.equal(buildRuntimeSummary({}, []).tone, 'error');
});

test('buildRuntimeSummary: enabledClis omitted -> every CLI not flagged disabled counts', () => {
  const res = buildRuntimeSummary({ claude: okCli(), codex: okCli({ enabled: false }) });
  assert.equal(res.count, 1);
  assert.equal(res.tone, 'ok');
});

test('buildProjectSwitcherItems: marks the active project and carries the team name', () => {
  const teams = [
    { id: 't1', name: 'Alpha', seats: [{ id: 's1', status: 'IDLE' }] },
    { id: 't2', name: 'Beta', seats: [{ id: 's2', status: 'RUNNING' }] },
  ];
  const projects = [
    { id: 'p1', name: 'One', project_path: 'C:\\repo\\one', team_id: 't1' },
    { id: 'p2', name: 'Two', project_path: 'C:\\repo\\two', team_id: 't2' },
    { id: 'p3', name: 'Three', project_path: 'C:\\repo\\three', team_id: '' },
  ];
  const items = buildProjectSwitcherItems(projects, 'p2', teams);
  assert.equal(items.length, 3);
  assert.deepEqual(
    items.map((it) => it.isActive),
    [false, true, false]
  );
  assert.equal(items[0].teamName, 'Alpha');
  assert.equal(items[1].teamName, 'Beta');
  assert.equal(items[2].teamName, '');
  assert.equal(items[0].path, 'C:\\repo\\one');
  assert.deepEqual(Object.keys(items[0]).sort(), [
    'id',
    'isActive',
    'name',
    'path',
    'statusTone',
    'teamName',
  ]);
});

test('buildProjectSwitcherItems: status tone from seats (waiting > running > idle)', () => {
  const teams = [{ id: 't1', name: 'Alpha', seats: [{ id: 's1', status: 'IDLE' }] }];
  const projects = [
    { id: 'a', name: 'A', team_id: 't1' },
    { id: 'b', name: 'B', team_id: 't1', seats: [{ status: 'RUNNING' }, { status: 'IDLE' }] },
    { id: 'c', name: 'C', team_id: 't1', seats: [{ status: 'RUNNING' }, { status: 'WAITING_USER' }] },
    { id: 'd', name: 'D' },
  ];
  const tones = buildProjectSwitcherItems(projects, null, teams).map((it) => it.statusTone);
  assert.deepEqual(tones, ['idle', 'running', 'waiting', 'idle']);
});

test('buildProjectSwitcherItems: falls back to the embedded team object', () => {
  const items = buildProjectSwitcherItems(
    [{ id: 'p1', name: 'One', team_id: 'gone', team: { name: 'Embedded' } }],
    'p1',
    []
  );
  assert.equal(items[0].teamName, 'Embedded');
  assert.equal(items[0].isActive, true);
});

test('buildProjectSwitcherItems: empty or missing list -> []', () => {
  assert.deepEqual(buildProjectSwitcherItems([], 'p1', []), []);
  assert.deepEqual(buildProjectSwitcherItems(null, null, null), []);
});
