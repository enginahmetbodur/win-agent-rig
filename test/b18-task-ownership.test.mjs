// B18: a seat can only use its own task id; a sub-agent that names its parent's task is corrected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b18-own-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b18-own-ui-token-0123456789abcdef';

const db = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const { processBusCommand } = await import('../src/server/bus-commands.mjs');
const { setCliResolverForTest } = await import('../src/server/cli-process.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
db.saveAppConfig({
  providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
});

let calls = [];
orch.setProcessExecutorForTest(async (opts) => {
  calls.push({ seat: opts.seat.id, prompt: String(opts.rawPromptText || '') });
  return 'Noted.\n<rig-action>{"command":"status"}</rig-action>';
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.allSettled([...runtime.seatQueues.values()]);
    await new Promise((r) => setImmediate(r));
  }
}

test.after(async () => {
  await settle();
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  try {
    db.db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam() {
  seq += 1;
  const id = `b18t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const team = saveTeam({
    id,
    name: `Team ${id}`,
    description: '',
    project_path: projDir,
    use_worktrees: false,
    seats: [
      { id: `${id}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', model: '', is_lead: true },
      { id: `${id}-w1`, name: 'Worker 1', role: 'Dev', cli: 'claude', model: '' },
      { id: `${id}-w2`, name: 'Worker 2', role: 'Dev', cli: 'claude', model: '' },
    ],
  });
  calls = [];
  return { team, lead: `${id}-lead`, w1: `${id}-w1`, w2: `${id}-w2` };
}
const bus = (team, from, body) => processBusCommand({ team_id: team.id, project_id: '', from_seat_id: from, ...body });

/** Lead assigns T1 to w1, w1 spawns Probe with T2 (parent T1). */
async function setupSub() {
  const ctx = makeTeam();
  const { team, lead, w1 } = ctx;
  const t1 = (await bus(team, lead, { command: 'assign-task', to_seat_id: w1, title: 'Main', description: 'main work' })).task;
  await settle();
  const sp = await bus(team, w1, { command: 'spawn-subagent', task_id: t1.id, title: 'Probe job', description: 'probe it' });
  await settle();
  return { ...ctx, t1, t2: sp.task, probe: sp.seat };
}

test('B18 report: a sub-agent that reports with its parent\'s task id completes its own task; the parent\'s task stays open', async () => {
  const { team, t1, t2, probe } = await setupSub();
  assert.equal(t2.parent_task_id, t1.id);
  await bus(team, probe.id, { command: 'submit-report', task_id: t1.id, summary: 'probe done' });
  assert.equal(db.getTaskById(t2.id).status, 'COMPLETED');
  assert.equal(db.getTaskById(t1.id).status, 'IN_PROGRESS', 'the worker\'s task is untouched');
  const line = db.db
    .prepare(`SELECT summary FROM activity_logs WHERE team_id = ? AND summary LIKE 'task id corrected:%'`)
    .get(team.id);
  assert.equal(line.summary, `task id corrected: ${t1.id} -> ${t2.id}`);
  await settle();
});

test('B18 ask-user: a sub-agent that asks with its parent\'s task id gets its own task id on the question, and the resume prompt names its own task', async () => {
  const { team, t1, t2, probe } = await setupSub();
  const { question } = await bus(team, probe.id, { command: 'ask-user', task_id: t1.id, question: 'Proceed?' });
  assert.equal(db.getQuestionById(question.id).task_id, t2.id);
  calls = [];
  await orch.handleUserQuestionAnswer(question.id, 'Yes.');
  await settle();
  const resume = calls.find((c) => c.seat === probe.id);
  assert.ok(resume, 'the sub-agent was resumed');
  assert.ok(resume.prompt.includes(t2.id), 'the resume prompt names its own task');
  assert.equal(resume.prompt.includes(t1.id), false, 'and not the parent\'s');
});

test('B18 report: a worker cannot complete another worker\'s task (403 task_not_yours)', async () => {
  const { team, lead, w1, w2 } = makeTeam();
  const t = (await bus(team, lead, { command: 'assign-task', to_seat_id: w1, title: 'Mine', description: 'x' })).task;
  await settle();
  await assert.rejects(
    () => bus(team, w2, { command: 'submit-report', task_id: t.id, summary: 'stolen' }),
    (err) => err.statusCode === 403 && err.code === 'task_not_yours' && err.message === `Task ${t.id} is not assigned to you.`
  );
  assert.equal(db.getTaskById(t.id).status, 'IN_PROGRESS');
  // Several open tasks: the error lists them.
  const a = (await bus(team, lead, { command: 'assign-task', to_seat_id: w2, title: 'A', description: 'x' })).task;
  const b = (await bus(team, lead, { command: 'assign-task', to_seat_id: w2, title: 'B', description: 'x' })).task;
  await assert.rejects(
    () => bus(team, w2, { command: 'submit-report', task_id: t.id, summary: 'stolen' }),
    (err) => err.code === 'task_not_yours' && err.message.includes(a.id) && err.message.includes(b.id)
  );
  await settle();
});

test('B18 report: a worker with one open task and a wrong id has the id corrected', async () => {
  const { team, lead, w1, w2 } = makeTeam();
  const other = (await bus(team, lead, { command: 'assign-task', to_seat_id: w1, title: 'Other', description: 'x' })).task;
  const mine = (await bus(team, lead, { command: 'assign-task', to_seat_id: w2, title: 'Mine', description: 'x' })).task;
  await settle();
  await bus(team, w2, { command: 'submit-report', task_id: other.id, summary: 'done' });
  assert.equal(db.getTaskById(mine.id).status, 'COMPLETED');
  assert.equal(db.getTaskById(other.id).status, 'IN_PROGRESS');
  await settle();
});

test('B18 mission: after the sub-agent and the worker report and the lead\'s turn settles, the mission ends DONE (no task left open)', async () => {
  const { team, lead, w1 } = makeTeam();
  // Paused, so the mission cannot go idle (and end INCOMPLETE) between the steps.
  orch.pauseTeam(team.id);
  const now = db.nowIso();
  const missionId = `mis-${team.id}`;
  db.db
    .prepare(
      `INSERT INTO missions (id, team_id, project_id, title, goal_message_id, status, started_at, created_at) VALUES (?, ?, '', 'goal', '', 'ACTIVE', ?, ?)`
    )
    .run(missionId, team.id, now, now);
  const t1 = (await bus(team, lead, { command: 'assign-task', to_seat_id: w1, title: 'Main', description: 'x' })).task;
  const sp = await bus(team, w1, { command: 'spawn-subagent', task_id: t1.id, title: 'Probe', description: 'y' });
  await bus(team, sp.seat.id, { command: 'submit-report', task_id: t1.id, summary: 'probe done' });
  await bus(team, w1, { command: 'submit-report', task_id: t1.id, summary: 'main done' });
  assert.equal(db.getTaskById(t1.id).status, 'COMPLETED');
  assert.equal(db.getTaskById(sp.task.id).status, 'COMPLETED');
  orch.resumeTeam(team.id);
  await settle();
  assert.equal(db.db.prepare(`SELECT status FROM missions WHERE id = ?`).get(missionId).status, 'DONE');
});

test('B18 spawn prompt: the sub-agent is told its own task id', async () => {
  const { team, lead, w1 } = makeTeam();
  const t1 = (await bus(team, lead, { command: 'assign-task', to_seat_id: w1, title: 'Main', description: 'x' })).task;
  await settle();
  calls = [];
  const sp = await bus(team, w1, { command: 'spawn-subagent', task_id: t1.id, title: 'Probe job', description: 'probe it' });
  await settle();
  const prompt = calls.find((c) => c.seat === sp.seat.id)?.prompt || '';
  assert.ok(prompt.includes(sp.task.id));
  assert.match(prompt, /Your task ID/);
  assert.equal(prompt.includes(t1.id), false, 'the parent\'s task id is not in the sub-agent prompt');
  // Spawning with an id that is not the caller's: corrected to its single open task.
  const other = (await bus(team, lead, { command: 'assign-task', to_seat_id: `${team.id}-w2`, title: 'Other', description: 'x' })).task;
  await assert.rejects(
    () => bus(team, w1, { command: 'spawn-subagent', task_id: other.id, title: 'x', description: 'y' }).then((r) => {
      // w1 has exactly one open task, so the id is corrected rather than refused.
      assert.equal(r.task.parent_task_id, t1.id);
      throw new Error('corrected');
    }),
    /corrected/
  );
  await settle();
});
