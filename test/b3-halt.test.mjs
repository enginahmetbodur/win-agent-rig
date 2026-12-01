import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-halt-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-halt-ui-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');
// Belt and braces: every CLI resolves to the fake CLI fixture, never a real agent CLI.
const fakeCli = { command: process.execPath, prefixArgs: [path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeCli, claude: fakeCli, codex: fakeCli });

const events = [];
orch.setBroadcaster((evt) => events.push(evt));

let teamSeq = 0;
function makeTeam() {
  teamSeq += 1;
  const id = `b3halt${teamSeq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  return saveTeam({
    id,
    name: `Team ${id}`,
    description: '',
    project_path: projDir,
    use_worktrees: false,
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: 'claude-opus-5-5', is_lead: true },
      { id: `${id}-w1`, name: 'Worker', role: 'Dev', cli: 'claude', model: 'claude-opus-5-5' },
    ],
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await tick(10);
  }
  return false;
}

function taskCount(teamId) {
  return db.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE team_id = ?`).get(teamId).n;
}

function assignAction(team, title) {
  return `<rig-action>${JSON.stringify({
    command: 'assign-task',
    to_seat_id: `${team.id}-w1`,
    title,
    description: 'do it',
  })}</rig-action>`;
}

// Executor seam: calls are recorded; the lead's first turn can be gated by a deferred.
const calls = [];
let gate = null;
let leadOutput = () => 'ok';
orch.setProcessExecutorForTest(async (opts) => {
  calls.push({ seatId: opts.seat.id, prompt: opts.rawPromptText });
  if (opts.seat.is_lead && gate) await gate.promise;
  return opts.seat.is_lead ? leadOutput(opts) : 'worker done';
});

test.after(async () => {
  // Queued turns settle on a stub executor before the seam is restored (never the real CLI).
  orch.setProcessExecutorForTest(async () => 'ok');
  for (let i = 0; i < 3; i++) await Promise.allSettled([...runtime.seatQueues.values()]);
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('stop, then the finished turn\'s rig-actions are not executed', async () => {
  const team = makeTeam();
  gate = deferred();
  leadOutput = () => `assigning\n${assignAction(team, 'after-stop')}`;
  const turn = orch.enqueueSeatTurn(`${team.id}-lead`, 'plan', { projectId: '' });
  assert.ok(await waitFor(() => calls.some((c) => c.seatId === `${team.id}-lead`)));
  // The executor ignores the abort (as a CLI that already printed its result would) and resolves.
  orch.stopTeamProcesses(team.id, '');
  assert.equal(orch.getTeamHalt(team.id), 'stopped');
  gate.resolve();
  gate = null;
  await turn;
  await tick();
  assert.equal(taskCount(team.id), 0);
});

test('a stop set while the executor runs skips the rig-actions of that turn; a pause does not (B14)', async () => {
  const team = makeTeam();
  gate = deferred();
  leadOutput = () => `assigning
${assignAction(team, 'during-stop')}`;
  const turn = orch.enqueueSeatTurn(`${team.id}-lead`, 'plan', { projectId: '' });
  assert.ok(await waitFor(() => calls.some((c) => c.seatId === `${team.id}-lead`)));
  orch.stopTeamProcesses(team.id, '');
  gate.resolve();
  gate = null;
  await turn;
  assert.equal(taskCount(team.id), 0);
  orch.resumeTeam(team.id);

  // A pause does not discard the finished turn's actions: the task is written, its worker turn held.
  const paused = makeTeam();
  gate = deferred();
  leadOutput = () => `assigning
${assignAction(paused, 'during-pause')}`;
  const turn2 = orch.enqueueSeatTurn(`${paused.id}-lead`, 'plan', { projectId: '' });
  assert.ok(await waitFor(() => calls.some((c) => c.seatId === `${paused.id}-lead`)));
  orch.pauseTeam(paused.id);
  gate.resolve();
  gate = null;
  await turn2;
  assert.equal(taskCount(paused.id), 1);
  assert.equal(orch.heldTurnCount(paused.id), 1, 'the worker turn the action started is held');
  leadOutput = () => 'ok';
  orch.resumeTeam(paused.id);
  // Let the released worker turn (and the review turn its report starts) finish before the next test.
  assert.ok(await waitFor(() => calls.some((c) => c.seatId === `${paused.id}-w1`)));
  for (let i = 0; i < 4; i++) {
    await Promise.allSettled([...runtime.seatQueues.values()]);
    await tick(30);
  }
});

test('pause holds new turns while tasks stay IN_PROGRESS and questions stay open', async () => {
  const team = makeTeam();
  const now = db.nowIso();
  db.db
    .prepare(
      `INSERT INTO tasks (id, team_id, project_id, title, description, status, assigned_seat_id, created_at, updated_at)
       VALUES (?, ?, '', 'T', 'd', 'IN_PROGRESS', ?, ?, ?)`
    )
    .run(`${team.id}-task`, team.id, `${team.id}-w1`, now, now);
  db.db
    .prepare(
      `INSERT INTO questions (id, team_id, task_id, from_seat_id, to_seat_id, question_text, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'Which?', 'ESCALATED_TO_USER', ?)`
    )
    .run(`${team.id}-q`, team.id, `${team.id}-task`, `${team.id}-w1`, `${team.id}-lead`, now);
  const before = calls.length;
  const res = orch.pauseTeam(team.id);
  assert.deepEqual(res, { halted: 'paused', held_turns: 0 });
  orch.enqueueSeatTurn(`${team.id}-lead`, 'one', { projectId: '' });
  orch.enqueueSeatTurn(`${team.id}-w1`, 'two', { projectId: '', userInitiated: true });
  await tick(80);
  assert.equal(calls.length, before, 'no executor ran while paused');
  assert.equal(orch.heldTurnCount(team.id), 2);
  assert.equal(orch.getTeamHalt(team.id), 'paused', 'a user turn does not clear paused');
  assert.equal(db.getTaskById(`${team.id}-task`).status, 'IN_PROGRESS');
  assert.equal(db.getQuestionById(`${team.id}-q`).status, 'ESCALATED_TO_USER');
  const evt = events.find((e) => e.type === 'TEAM_HALT_CHANGED' && e.team_id === team.id);
  assert.deepEqual(evt.payload, { team_id: team.id, halted: 'paused', held_turns: 0 });
  orch.resumeTeam(team.id);
  await tick(80);
});

test('resume runs the held turns in FIFO order', async () => {
  const team = makeTeam();
  leadOutput = () => 'ok';
  orch.pauseTeam(team.id);
  orch.enqueueSeatTurn(`${team.id}-lead`, 'first', { projectId: '' });
  orch.enqueueSeatTurn(`${team.id}-w1`, 'second', { projectId: '' });
  orch.enqueueSeatTurn(`${team.id}-lead`, 'third', { projectId: '' });
  const before = calls.length;
  const res = orch.resumeTeam(team.id);
  assert.deepEqual(res, { halted: null, released_turns: 3 });
  assert.ok(await waitFor(() => calls.length >= before + 3));
  const prompts = calls.slice(before).map((c) => c.prompt);
  assert.deepEqual(prompts.slice(0, 3), ['first', 'second', 'third']);
  const last = events.filter((e) => e.type === 'TEAM_HALT_CHANGED' && e.team_id === team.id).at(-1);
  assert.equal(last.payload.halted, null);
  assert.equal(last.payload.held_turns, 0, 'resume broadcasts the emptied queue');
});

test('a chat message from the user clears stopped but not paused', async () => {
  const team = makeTeam();
  leadOutput = () => 'ok';
  orch.stopTeamProcesses(team.id, '');
  assert.equal(orch.getTeamHalt(team.id), 'stopped');
  const before = calls.length;
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'agent-initiated', { projectId: '' });
  assert.equal(calls.length, before, 'a non-user turn is dropped while stopped');
  assert.equal(orch.heldTurnCount(team.id), 0);
  await orch.enqueueSeatTurn(`${team.id}-lead`, 'from user', { projectId: '', userInitiated: true });
  assert.equal(calls.length, before + 1);
  assert.equal(orch.getTeamHalt(team.id), null);

  orch.pauseTeam(team.id);
  orch.enqueueSeatTurn(`${team.id}-lead`, 'from user 2', { projectId: '', userInitiated: true });
  await tick(50);
  assert.equal(orch.getTeamHalt(team.id), 'paused');
  assert.equal(calls.length, before + 1);
  orch.resumeTeam(team.id);
  assert.ok(await waitFor(() => calls.length === before + 2));
});

test('paused state survives a restart of the module', (t) => {
  if (typeof db.setTeamPaused !== 'function' || typeof db.loadPausedTeamIds !== 'function') {
    t.skip('blocked until db.mjs (B3-W6) provides setTeamPaused / loadPausedTeamIds');
    return;
  }
  const team = makeTeam();
  orch.pauseTeam(team.id);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const runtimeUrl = pathToFileURL(path.join(here, '..', 'src', 'server', 'runtime.mjs')).href;
  const script = `const r = await import(${JSON.stringify(runtimeUrl)}); process.stdout.write(String(r.getTeamHalt(${JSON.stringify(team.id)})));`;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, RIG_DB_PATH: process.env.RIG_DB_PATH, RIG_BUS_TOKEN: process.env.RIG_BUS_TOKEN },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), 'paused');
  orch.resumeTeam(team.id);
  assert.deepEqual(db.loadPausedTeamIds().includes(team.id), false);
});

test('runtime halt helpers: invalid state clears, unknown team is not halted', () => {
  assert.equal(runtime.getTeamHalt('no-such-team'), null);
  assert.equal(runtime.setTeamHalt('x-team', 'bogus'), null);
  assert.equal(runtime.heldTurnCount('x-team'), 0);
  assert.equal(runtime.releaseHeldTurns('x-team'), 0);
});
