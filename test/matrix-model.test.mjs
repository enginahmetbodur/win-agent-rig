// Pure Project Matrix model helpers (F3a-W8): team tone palette and the matrix view model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MATRIX_SRC = path.resolve(__dirname, '../src/public/js/matrix.js');

const { teamTone, buildMatrixModel, MATRIX_TEAM_TONES, renderMatrixView } = await import(
  '../src/public/js/matrix.js'
);

const seat = (id, extra = {}) => ({ id, name: `Seat ${id}`, cli: 'claude', model: 'm-1', status: 'IDLE', ...extra });

test('MATRIX_TEAM_TONES is a small fixed palette without warn', () => {
  assert.ok(Array.isArray(MATRIX_TEAM_TONES));
  assert.ok(MATRIX_TEAM_TONES.length >= 3 && MATRIX_TEAM_TONES.length <= 6);
  assert.ok(MATRIX_TEAM_TONES.includes('accent'));
  assert.ok(MATRIX_TEAM_TONES.includes('neutral'));
  assert.equal(MATRIX_TEAM_TONES.includes('warn'), false);
});

test('teamTone is stable for the same id and always returns an allowed tone', () => {
  const ids = ['team-1', 'team-2', 'abc', 'f0e1d2c3-aaaa-bbbb-cccc-1234567890ab', 'ASP.NET Core', 'x'];
  for (const id of ids) {
    const first = teamTone(id);
    assert.ok(MATRIX_TEAM_TONES.includes(first), `${id} -> ${first}`);
    assert.equal(teamTone(id), first, `${id} is stable`);
    assert.equal(teamTone(String(id)), first);
  }
  const seen = new Set();
  for (let i = 0; i < 60; i += 1) seen.add(teamTone(`team-${i}`));
  assert.ok(seen.size >= 2, 'different ids spread over more than one tone');
});

test('teamTone handles null, undefined and empty ids', () => {
  for (const id of [null, undefined, '']) {
    assert.equal(teamTone(id), 'neutral');
  }
});

test('buildMatrixModel: one entry per project with team resolved by team_id', () => {
  const teams = [
    { id: 't1', name: 'Core Team', seats: [seat('l1', { is_lead: true, name: 'Manager' }), seat('w1'), seat('w2')] },
    { id: 't2', name: 'Legacy Team', seats: [seat('l2', { is_lead: true })] },
  ];
  const projects = [
    { id: 'p1', name: 'One', project_path: 'C:\\Users\\me\\repo1', team_id: 't1', use_worktrees: true },
    { id: 'p2', name: 'Two', project_path: 'D:\\code\\two', team_id: 't2' },
  ];
  const model = buildMatrixModel(projects, teams);
  assert.equal(model.projects.length, 2);
  const [one, two] = model.projects;
  assert.equal(one.id, 'p1');
  assert.equal(one.team.id, 't1');
  assert.equal(one.team.name, 'Core Team');
  assert.equal(one.team.tone, teamTone('t1'));
  assert.equal(one.lead.id, 'l1');
  assert.deepEqual(one.workers.map((w) => w.id), ['w1', 'w2']);
  assert.equal(one.seatCount, 3);
  assert.equal(one.useWorktrees, true);
  assert.equal(one.shortPath, '~\\repo1');
  assert.equal(two.team.id, 't2');
  assert.equal(two.lead.id, 'l2');
  assert.deepEqual(two.workers, []);
  assert.equal(two.useWorktrees, false);
  assert.equal(two.shortPath, 'D:\\code\\two');
});

test('buildMatrixModel: falls back to p.team, prefers p.seats, drops ephemeral seats', () => {
  const embedded = { id: 't9', name: 'Embedded', seats: [seat('e1', { is_lead: true }), seat('e2')] };
  const projects = [
    { id: 'p1', name: 'Embedded team', team_id: 't9', team: embedded },
    {
      id: 'p2',
      name: 'Own seats',
      team_id: 't1',
      seats: [seat('s1'), seat('s2', { is_lead: true }), seat('s3', { is_ephemeral: true })],
    },
  ];
  const teams = [{ id: 't1', name: 'Listed', seats: [seat('x1', { is_lead: true })] }];
  const { projects: out } = buildMatrixModel(projects, teams);
  assert.equal(out[0].team.id, 't9');
  assert.equal(out[0].lead.id, 'e1');
  assert.deepEqual(out[0].workers.map((w) => w.id), ['e2']);
  assert.equal(out[1].team.name, 'Listed');
  assert.equal(out[1].lead.id, 's2', 'is_lead seat wins over position');
  assert.deepEqual(out[1].workers.map((w) => w.id), ['s1'], 'ephemeral seat excluded');
  assert.equal(out[1].seatCount, 2);
});

test('buildMatrixModel: first seat is the lead when none is marked', () => {
  const teams = [{ id: 't1', name: 'T', seats: [seat('a'), seat('b'), seat('c')] }];
  const { projects } = buildMatrixModel([{ id: 'p', name: 'P', team_id: 't1' }], teams);
  assert.equal(projects[0].lead.id, 'a');
  assert.deepEqual(projects[0].workers.map((w) => w.id), ['b', 'c']);
});

test('buildMatrixModel: project without a team has team null and lead null', () => {
  const { projects, counts } = buildMatrixModel([{ id: 'p', name: 'Lonely', team_id: null }], []);
  assert.equal(projects[0].team, null);
  assert.equal(projects[0].lead, null);
  assert.deepEqual(projects[0].workers, []);
  assert.equal(projects[0].tone, 'idle');
  assert.equal(counts.projects, 1);
  assert.equal(counts.teams, 0);
  assert.equal(counts.agentsReady, 0);
});

test('buildMatrixModel: KPI counts and project tones', () => {
  const teams = [
    {
      id: 't1',
      name: 'A',
      seats: [
        seat('l', { is_lead: true, status: 'RUNNING' }),
        seat('w1', { status: 'RUNNING' }),
        seat('w2', { status: 'ERROR' }),
        seat('w3', { closed_at: '2026-01-01' }),
        seat('w4', { is_ephemeral: true, status: 'RUNNING' }),
        seat('w5'),
      ],
    },
    { id: 't2', name: 'B', seats: [seat('l2', { is_lead: true })] },
    { id: 't3', name: 'Unused', seats: [] },
  ];
  const projects = [
    {
      id: 'p1',
      name: 'Busy',
      team_id: 't1',
      questions: [
        { id: 'q1', status: 'ESCALATED_TO_USER' },
        { id: 'q2', status: 'ANSWERED' },
      ],
    },
    { id: 'p2', name: 'Calm', team_id: 't2' },
    { id: 'p3', name: 'Error only', team_id: 't3', seats: [seat('z', { status: 'ERROR' })] },
  ];
  const { projects: out, counts } = buildMatrixModel(projects, teams);
  assert.deepEqual(counts, {
    projects: 3,
    teams: 3,
    // non-ephemeral, not closed, not ERROR: l, w1, w5 (p1) + l2 (p2)
    agentsReady: 4,
    // non-ephemeral RUNNING seats: l, w1
    runningTasks: 2,
    escalations: 1,
  });
  assert.equal(out[0].runningCount, 2);
  assert.deepEqual(out[0].pendingQuestions.map((q) => q.id), ['q1']);
  assert.equal(out[0].tone, 'waiting', 'pending question wins');
  assert.equal(out[1].tone, 'running', 'team assigned and ready');
  assert.equal(out[2].tone, 'error');
});

test('buildMatrixModel: tolerates missing names, models and lists', () => {
  const teams = [{ id: 't1', name: 'T', seats: [{ id: 'a', cli: 'codex' }, { id: 'b', name: 'Worker (codex)' }] }];
  const { projects } = buildMatrixModel([{ id: 'p', team_id: 't1' }], teams);
  assert.equal(projects[0].name, '');
  assert.equal(projects[0].lead.name, '');
  assert.equal(projects[0].lead.shortName, '');
  assert.ok(typeof projects[0].lead.model === 'string' && projects[0].lead.model.length > 0);
  assert.equal(projects[0].workers[0].shortName, 'Worker');
  assert.deepEqual(buildMatrixModel(null, null), {
    projects: [],
    counts: { projects: 0, teams: 0, agentsReady: 0, runningTasks: 0, escalations: 0 },
  });
});

test('renderMatrixView keeps its signature and is a no-op without a DOM', () => {
  assert.equal(typeof renderMatrixView, 'function');
  assert.doesNotThrow(() =>
    renderMatrixView({ onFocusProject() {}, onAnswerQuestion() {}, onSendChat() {} })
  );
});

test('matrix.js uses no Tailwind palette colours, ping animations or inline colour styles', () => {
  const src = fs.readFileSync(MATRIX_SRC, 'utf8');
  const palette = /\b(?:bg|text|border|ring|accent)-(?:emerald|amber|rose|sky|blue|violet|purple|teal|slate)-\d{2,3}\b/;
  assert.equal(src.match(palette), null, `palette class: ${src.match(palette)?.[0]}`);
  assert.equal(/animate-(?:ping|pulse)/.test(src), false, 'ping/pulse animation');
  assert.equal(/style="/.test(src), false, 'inline style attribute');
  assert.match(src, /t\('matrix_heading'/);
  for (const tone of ['idle', 'running', 'waiting', 'error']) {
    assert.ok(src.includes(`t('matrix_project_state_${tone}')`), `literal key for ${tone}`);
  }
});
