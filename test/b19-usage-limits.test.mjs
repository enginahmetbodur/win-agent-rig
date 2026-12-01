// B19: usage per seat turn (turn_usage), mission totals and mission limits (pause on a limit).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b19-usage-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b19-usage-token-0123456789abcdef';
process.env.RIG_EVENT_LOG_DIR = path.join(tempDir, 'event-log');

const dbm = await import('../src/server/db.mjs');
const { db } = dbm;
const { saveTeam } = await import('../src/server/team-store.mjs');
const orch = await import('../src/server/orchestrator.mjs');
const runtime = await import('../src/server/runtime.mjs');
const missions = await import('../src/server/missions.mjs');
const { runSingleCliProcess, setCliResolverForTest } = await import('../src/server/cli-process.mjs');
const { MIGRATIONS, runMigrations, LATEST_SCHEMA_VERSION } = await import('../src/server/migrations.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeTarget = { command: process.execPath, prefixArgs: [path.join(here, 'fixtures', 'fake-cli.mjs')] };
setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });

const events = [];
runtime.setBroadcaster((ev) => events.push(ev));

const BASE_CONFIG = {
  providers: { agy: { enabled: false }, claude: { enabled: true }, codex: { enabled: true, default_model: 'fake-usage-codex' } },
  failover: { enabled: false, auto_reroute: false, priority: ['claude', 'codex'], turn_timeout_ms: 30000 },
  limits: { max_turns_per_mission: 80, max_mission_minutes: 180, max_mission_cost_usd: 0 },
};
dbm.saveAppConfig(BASE_CONFIG);

test.after(async () => {
  orch.setProcessExecutorForTest(null);
  setCliResolverForTest(null);
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let seq = 0;
function makeTeam({ permission_mode = '', cli = 'claude', model = '' } = {}) {
  seq += 1;
  const id = `b19t${seq}`;
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  const team = saveTeam({
    id,
    name: `Team ${id}`,
    description: '',
    project_path: projDir,
    use_worktrees: false,
    ...(permission_mode ? { permission_mode } : {}),
    seats: [{ id: `${id}-lead`, name: 'Lead', role: 'Lead', cli, model, is_lead: true }],
  });
  return { team, seat: `${id}-lead` };
}

// Starts an ACTIVE mission for the team (no project) the way the /chat route does.
function startMission(team, text = 'Goal') {
  return missions.recordUserChatMessage(team.id, '', text, () =>
    dbm.insertMessage({ team_id: team.id, project_id: '', sender_type: 'USER', recipient_type: 'SEAT', message_type: 'CHAT', content: text })
  ).message.mission_id;
}

const usageRows = (teamId) => db.prepare(`SELECT * FROM turn_usage WHERE team_id = ? ORDER BY id`).all(teamId);
const missionRow = (id) => db.prepare(`SELECT * FROM missions WHERE id = ?`).get(id);
const noticesOf = (teamId) =>
  db.prepare(`SELECT * FROM messages WHERE team_id = ? AND message_type = 'NOTICE' ORDER BY created_at, rowid`).all(teamId);

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.allSettled([...runtime.seatQueues.values()]);
    await new Promise((r) => setImmediate(r));
  }
}

// Scripted executor: every call reports the given usage through onUsage and answers 'done'.
function scriptExecutor(handler) {
  orch.setProcessExecutorForTest(async (opts) => {
    const out = await handler(opts);
    return out;
  });
}
const reportUsage = (opts, u) => opts.onUsage?.({ input_tokens: null, output_tokens: null, cached_tokens: null, cost_usd: null, ...u });
const turn = (seatId) => orch.enqueueSeatTurn(seatId, 'do the next thing', { projectId: '', userInitiated: true });

function runCli({ cli, model = '', scenario = '' }) {
  seq += 1;
  const seatId = `b19-direct-${seq}`;
  const workDir = path.join(tempDir, 'direct');
  fs.mkdirSync(workDir, { recursive: true });
  const usages = [];
  return runSingleCliProcess({
    team: { id: 'b19-direct', name: 'D', project_path: workDir },
    seat: { id: seatId, cli, model, session_id: '', has_session: 0 },
    projectId: '',
    cliToRun: cli,
    useExistingSession: false,
    promptToSend: 'b19 prompt',
    workDir,
    seatMetaDir: path.join(workDir, '.rig-seats', 'b19-direct', seatId),
    mcpConfigPath: '',
    env: { ...process.env, ...(scenario ? { FAKE_CLI_SCENARIO: scenario } : {}) },
    taskId: '',
    permissionMode: 'bypass',
    onUsage: (u) => usages.push(u),
  }).then(
    (reply) => ({ reply, usages }),
    (error) => ({ error, usages })
  );
}

test('B19 usage: claude, codex and agy fixture streams give the expected usage numbers', async () => {
  const claude = await runCli({ cli: 'claude', model: 'fake-usage-claude' });
  assert.match(claude.reply, /usage claude reply/);
  assert.deepEqual(claude.usages, [{ input_tokens: 4 + 41068, output_tokens: 1579, cached_tokens: 97760, cost_usd: 0.0099811 }]);

  // codex counts cached reads inside input_tokens: 116035 - 103424 fresh
  const codex = await runCli({ cli: 'codex', model: 'fake-usage-codex' });
  assert.match(codex.reply, /usage codex reply/);
  assert.deepEqual(codex.usages, [{ input_tokens: 12611, output_tokens: 899, cached_tokens: 103424, cost_usd: null }]);

  // agy: only the result event's total counts (the step_update usages repeat in it)
  const agy = await runCli({ cli: 'agy', scenario: 'fake-usage-agy' });
  assert.match(agy.reply, /usage agy reply/);
  assert.deepEqual(agy.usages, [{ input_tokens: 16321, output_tokens: 771, cached_tokens: 11426, cost_usd: null }]);

  // A failing attempt still reports what its stream carried.
  const failed = await runCli({ cli: 'claude', model: 'fake-usage-claude-fail' });
  assert.ok(failed.error, 'the attempt fails');
  assert.deepEqual(failed.usages, [{ input_tokens: 10, output_tokens: 5, cached_tokens: 0, cost_usd: 0.001 }]);

  // A stream without usage gives nulls.
  const none = await runCli({ cli: 'claude', model: 'fake-ok' });
  assert.deepEqual(none.usages, [{ input_tokens: null, output_tokens: null, cached_tokens: null, cost_usd: null }]);
});

test('B19 usage: one turn_usage row per settled turn with outcome ok / failed / refused and the mission id', async () => {
  const { team, seat } = makeTeam();
  const missionId = startMission(team);
  let mode = 'ok';
  scriptExecutor((opts) => {
    reportUsage(opts, { input_tokens: 100, output_tokens: 20, cached_tokens: 5, cost_usd: 0.01 });
    if (mode === 'fail') throw new Error('provider exploded');
    return 'done';
  });
  await turn(seat);
  mode = 'fail';
  await turn(seat);
  await settle();
  let rows = usageRows(team.id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.outcome), ['ok', 'failed']);
  const [ok] = rows;
  assert.equal(ok.mission_id, missionId);
  assert.equal(ok.project_id, '');
  assert.equal(ok.seat_id, seat);
  assert.equal(ok.cli, 'claude');
  assert.equal(ok.attempts, 1);
  assert.equal(ok.input_tokens, 100);
  assert.equal(ok.output_tokens, 20);
  assert.equal(ok.cached_tokens, 5);
  assert.equal(ok.cost_usd, 0.01);
  assert.ok(ok.started_at && ok.ended_at && ok.duration_ms >= 0);
  assert.ok(Date.parse(ok.ended_at) >= Date.parse(ok.started_at));

  // refused: agy cannot run in workspace mode; nothing is spawned, the row says so
  const refusedTeam = makeTeam({ permission_mode: 'workspace', cli: 'agy', model: 'gemini-4-argon-high' });
  startMission(refusedTeam.team);
  let called = 0;
  scriptExecutor(() => {
    called += 1;
    return 'never';
  });
  await turn(refusedTeam.seat);
  await settle();
  rows = usageRows(refusedTeam.team.id);
  assert.equal(called, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'refused');
  assert.equal(rows[0].attempts, 0);
  assert.equal(rows[0].input_tokens, null);
  assert.equal(rows[0].cost_usd, null);
});

test('B19 usage: failover attempts are summed into one row', async () => {
  dbm.saveAppConfig({ failover: { enabled: true, auto_reroute: false, priority: ['claude', 'codex'] } });
  try {
    const { team, seat } = makeTeam({ model: 'fake-usage-claude-fail' });
    const missionId = startMission(team);
    orch.setProcessExecutorForTest(null); // the real executor against the fixture CLI
    await turn(seat);
    await settle();
    const rows = usageRows(team.id);
    assert.equal(rows.length, 1, 'one row for the whole turn');
    const [row] = rows;
    assert.equal(row.mission_id, missionId);
    assert.equal(row.attempts, 2);
    assert.equal(row.outcome, 'ok');
    assert.equal(row.cli, 'codex', 'cli of the last attempt');
    assert.equal(row.model, 'fake-usage-codex', 'model of the last attempt');
    assert.equal(row.input_tokens, 10 + 12611);
    assert.equal(row.output_tokens, 5 + 899);
    assert.equal(row.cached_tokens, 0 + 103424);
    assert.equal(row.cost_usd, 0.001, 'only the claude attempt reported a cost');
  } finally {
    dbm.saveAppConfig({ failover: BASE_CONFIG.failover });
  }
});

test('B19 mission: usage totals and cost_known in /state mission payload shape', () => {
  const { team } = makeTeam();
  const missionId = startMission(team);
  const base = { team_id: team.id, project_id: '', mission_id: missionId, seat_id: 's', cli: 'claude', model: 'm', attempts: 1, outcome: 'ok' };
  const at = new Date(Date.now() - 125 * 60000).toISOString();
  missions.recordTurnUsage({ ...base, started_at: at, ended_at: at, duration_ms: 10, input_tokens: 10, output_tokens: 1, cached_tokens: 2, cost_usd: 0.5 });
  missions.recordTurnUsage({ ...base, started_at: at, ended_at: at, duration_ms: 10, input_tokens: 5, output_tokens: null, cached_tokens: null, cost_usd: 0.25 });
  let current = missions.getCurrentMission(team.id, '');
  assert.deepEqual(current.usage, { turns: 2, input_tokens: 15, output_tokens: 1, cached_tokens: 2, cost_usd: 0.75, cost_known: true });
  assert.equal(typeof current.minutes, 'number');

  // a counted turn without a cost makes the total unknown (tokens still count, null as 0)
  missions.recordTurnUsage({ ...base, started_at: at, ended_at: at, duration_ms: 10, input_tokens: null, output_tokens: null, cached_tokens: null, cost_usd: null });
  current = missions.getCurrentMission(team.id, '');
  assert.deepEqual(current.usage, { turns: 3, input_tokens: 15, output_tokens: 1, cached_tokens: 2, cost_usd: 0.75, cost_known: false });
  const [listed] = missions.getTeamMissions(team.id, '');
  assert.deepEqual(listed.usage, current.usage);
  assert.equal(missions.getMissionById(missionId).usage.turns, 3);

  // minutes: whole minutes since started_at while ACTIVE, frozen at ended_at afterwards
  db.prepare(`UPDATE missions SET started_at = ? WHERE id = ?`).run(new Date(Date.now() - 125 * 60000 - 30000).toISOString(), missionId);
  assert.equal(missions.getMissionById(missionId).minutes, 125);

  // the MISSION_UPDATED payload carries usage and minutes
  const before = events.length;
  missions.stopActiveMissions(team.id, '');
  const update = events.slice(before).find((e) => e.type === 'MISSION_UPDATED' && e.team_id === team.id);
  assert.ok(update, 'MISSION_UPDATED broadcast');
  assert.equal(update.payload.status, 'STOPPED');
  assert.equal(update.payload.usage.turns, 3);
  assert.equal(update.payload.usage.cost_known, false);
  assert.equal(update.payload.minutes, missions.missionMinutes(update.payload));

  // a mission without turns
  const empty = makeTeam();
  const emptyId = startMission(empty.team);
  assert.deepEqual(missions.getMissionById(emptyId).usage, { turns: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cost_usd: 0, cost_known: true });
});

test('B19 limit: reaching max_turns_per_mission pauses the team, sets limit_hit, writes one NOTICE, and holds further turns', async () => {
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 2 } });
  try {
    const { team, seat } = makeTeam();
    const missionId = startMission(team);
    let ran = 0;
    scriptExecutor(() => {
      ran += 1;
      return 'done';
    });
    // Both turns are queued together: the mission stays ACTIVE until the team is idle.
    const before = events.length;
    await Promise.all([turn(seat), turn(seat)]);
    await settle();
    const m = missionRow(missionId);
    assert.equal(m.limit_hit, 'turns');
    assert.equal(m.status, 'ACTIVE', 'a limit-paused mission stays ACTIVE until resume or stop');
    assert.equal(runtime.getTeamHalt(team.id, ''), 'paused');
    const notices = noticesOf(team.id);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].sender_type, 'SYSTEM');
    assert.equal(notices[0].recipient_type, 'USER');
    assert.equal(notices[0].content, 'Mission paused: it reached its limit of 2 turns. Resume to continue or stop the team.');
    assert.ok(events.slice(before).some((e) => e.type === 'MISSION_UPDATED' && e.payload.limit_hit === 'turns'));

    // a further turn is held, not run, and writes no second notice
    const ranBefore = ran;
    await turn(seat);
    await settle();
    assert.equal(ran, ranBefore);
    assert.equal(runtime.heldTurnCount(team.id, ''), 1);
    assert.equal(noticesOf(team.id).length, 1);
    assert.equal(usageRows(team.id).length, 2);
    orch.stopTeamProcesses(team.id);
  } finally {
    dbm.saveAppConfig({ limits: BASE_CONFIG.limits });
  }
});

test('B19 limit: resume extends the allowance once and clears limit_hit; the next limit is at twice the configured value', async () => {
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 1 } });
  try {
    const { team, seat } = makeTeam();
    const missionId = startMission(team);
    let ran = 0;
    scriptExecutor(() => {
      ran += 1;
      return 'done';
    });
    await turn(seat);
    await settle();
    assert.equal(missionRow(missionId).limit_hit, 'turns');
    assert.equal(missionRow(missionId).limit_extensions, 0);
    // A turn queued while paused is held and released by the resume.
    await turn(seat);
    assert.equal(runtime.heldTurnCount(team.id, ''), 1);

    orch.resumeTeam(team.id);
    await settle();
    let m = missionRow(missionId);
    assert.equal(m.limit_extensions, 1, 'one extension per resume');
    assert.equal(ran, 2, 'the held turn ran');
    // the allowance is now 2 turns and 2 turns are used: the limit is hit again, at 2 turns
    assert.equal(m.limit_hit, 'turns');
    assert.equal(runtime.getTeamHalt(team.id, ''), 'paused');
    const notices = noticesOf(team.id);
    assert.equal(notices.length, 2);
    assert.match(notices[1].content, /limit of 2 turns\./);

    // the second hit was a limit pause too: this resume extends once more (allowance 3 turns)
    orch.resumeTeam(team.id);
    await settle();
    m = missionRow(missionId);
    assert.equal(m.limit_extensions, 2);
    assert.equal(m.limit_hit, '', 'the next limit is at 3 turns (1 x (1 + 2))');
    orch.resumeTeam(team.id);
    assert.equal(missionRow(missionId).limit_extensions, 2, 'no limit_hit, so no further extension');

    // a new mission starts with zero extensions
    missions.stopActiveMissions(team.id, '');
    runtime.setTeamHalt(team.id, null);
    const next = startMission(team, 'Second goal');
    assert.notEqual(next, missionId);
    assert.equal(missionRow(next).limit_extensions, 0);
    assert.equal(missionRow(next).limit_hit, '');
  } finally {
    dbm.saveAppConfig({ limits: BASE_CONFIG.limits });
  }
});

test('B19 limit: minutes and cost limits; a limit of 0 is off; unknown costs do not count', async () => {
  const base = (teamId, missionId) => ({ team_id: teamId, project_id: '', mission_id: missionId, seat_id: 's', cli: 'claude', model: 'm', attempts: 1, outcome: 'ok' });
  const now = new Date().toISOString();

  // minutes
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 0, max_mission_minutes: 10, max_mission_cost_usd: 0 } });
  let t = makeTeam();
  let id = startMission(t.team);
  db.prepare(`UPDATE missions SET started_at = ? WHERE id = ?`).run(new Date(Date.now() - 9 * 60000).toISOString(), id);
  assert.equal(missions.checkMissionLimits(t.team.id, ''), '');
  db.prepare(`UPDATE missions SET started_at = ? WHERE id = ?`).run(new Date(Date.now() - 11 * 60000).toISOString(), id);
  assert.equal(missions.checkMissionLimits(t.team.id, ''), 'minutes');
  assert.equal(missionRow(id).limit_hit, 'minutes');
  assert.match(noticesOf(t.team.id)[0].content, /^Mission paused: it reached its limit of 10 minutes\. Resume to continue or stop the team\.$/);
  assert.equal(missions.checkMissionLimits(t.team.id, ''), '', 'once per limit hit');
  assert.equal(noticesOf(t.team.id).length, 1);
  runtime.setTeamHalt(t.team.id, null);

  // cost: known costs only
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 0, max_mission_minutes: 0, max_mission_cost_usd: 1.5 } });
  t = makeTeam();
  id = startMission(t.team);
  missions.recordTurnUsage({ ...base(t.team.id, id), started_at: now, ended_at: now, duration_ms: 1, cost_usd: null, input_tokens: 999999 });
  missions.recordTurnUsage({ ...base(t.team.id, id), started_at: now, ended_at: now, duration_ms: 1, cost_usd: 1.0 });
  assert.equal(missions.checkMissionLimits(t.team.id, ''), '', 'an unknown cost adds nothing');
  missions.recordTurnUsage({ ...base(t.team.id, id), started_at: now, ended_at: now, duration_ms: 1, cost_usd: 0.5 });
  assert.equal(missions.checkMissionLimits(t.team.id, ''), 'cost');
  assert.equal(noticesOf(t.team.id)[0].content, 'Mission paused: it reached its limit of $1.5. Resume to continue or stop the team.');
  runtime.setTeamHalt(t.team.id, null);

  // 0 = off for all three
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 0, max_mission_minutes: 0, max_mission_cost_usd: 0 } });
  t = makeTeam();
  id = startMission(t.team);
  db.prepare(`UPDATE missions SET started_at = ? WHERE id = ?`).run(new Date(Date.now() - 5000 * 60000).toISOString(), id);
  for (let i = 0; i < 5; i++) missions.recordTurnUsage({ ...base(t.team.id, id), started_at: now, ended_at: now, duration_ms: 1, cost_usd: 100 });
  assert.equal(missions.checkMissionLimits(t.team.id, ''), '');
  assert.equal(missionRow(id).limit_hit, '');
  assert.equal(runtime.getTeamHalt(t.team.id, ''), null);

  // an ended mission is never limited
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 1 } });
  missions.stopActiveMissions(t.team.id, '');
  assert.equal(missions.checkMissionLimits(t.team.id, ''), '');
  dbm.saveAppConfig({ limits: BASE_CONFIG.limits });
});

const eventLines = () => {
  try {
    return fs
      .readFileSync(path.join(process.env.RIG_EVENT_LOG_DIR, 'server-events.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

test('B19 log: a failed turn and a refused turn each write one event line without prompt text', async () => {
  const failing = makeTeam();
  startMission(failing.team);
  scriptExecutor(() => {
    throw new Error('provider exploded');
  });
  await turn(failing.seat);
  const refusing = makeTeam({ permission_mode: 'workspace', cli: 'agy', model: 'gemini-4-argon-high' });
  startMission(refusing.team);
  scriptExecutor(() => 'never');
  await turn(refusing.seat);
  await settle();
  const lines = eventLines();
  const failed = lines.filter((l) => l.event === 'turn.failed' && l.team_id === failing.team.id);
  const refused = lines.filter((l) => l.event === 'turn.refused' && l.team_id === refusing.team.id);
  assert.equal(failed.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(failed[0].seat_id, failing.seat);
  assert.equal(failed[0].cli, 'claude');
  assert.equal(failed[0].outcome, 'failed');
  assert.match(failed[0].error, /provider exploded/);
  assert.equal(refused[0].outcome, 'refused');
  assert.equal(refused[0].cli, 'agy');
  assert.ok(!lines.some((l) => l.team_id === failing.team.id && l.event === 'turn.ok'), 'nothing for ok');
  assert.ok(!JSON.stringify(lines).includes('do the next thing'), 'no prompt text in the log');
});

test('B19 log: a limit pause writes mission.limit_reached', async () => {
  dbm.saveAppConfig({ limits: { max_turns_per_mission: 1 } });
  try {
    const { team, seat } = makeTeam();
    const missionId = startMission(team);
    scriptExecutor(() => 'done');
    await turn(seat);
    await settle();
    const hit = eventLines().filter((l) => l.event === 'mission.limit_reached' && l.team_id === team.id);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].mission_id, missionId);
    assert.equal(hit[0].limit, 'turns');
    assert.equal(hit[0].allowance, 1);
  } finally {
    dbm.saveAppConfig({ limits: BASE_CONFIG.limits });
  }
});

test('B19 log: a failover writes turn.failover with the failed provider', async () => {
  dbm.saveAppConfig({ failover: { enabled: true, auto_reroute: false, priority: ['claude', 'codex'] } });
  try {
    const { team, seat } = makeTeam({ model: 'fake-usage-claude-fail' });
    startMission(team);
    orch.setProcessExecutorForTest(null);
    await turn(seat);
    await settle();
    const ev = eventLines().filter((l) => l.event === 'turn.failover' && l.team_id === team.id);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].cli, 'claude');
    assert.match(ev[0].error, /usage claude failed/);
  } finally {
    dbm.saveAppConfig({ failover: BASE_CONFIG.failover });
  }
});

test('B19 config: the three limits have defaults, are validated and rejected with 400-style errors when invalid', () => {
  db.prepare(`DELETE FROM app_config`).run();
  const cfg = dbm.getAppConfig();
  assert.equal(cfg.limits.max_turns_per_mission, 80);
  assert.equal(cfg.limits.max_mission_minutes, 180);
  assert.equal(cfg.limits.max_mission_cost_usd, 0);
  assert.equal(cfg.limits.max_concurrent_processes, 16);

  const saved = dbm.saveAppConfig({ limits: { max_turns_per_mission: 10000, max_mission_minutes: 0, max_mission_cost_usd: 12.5 } });
  assert.deepEqual(
    [saved.limits.max_turns_per_mission, saved.limits.max_mission_minutes, saved.limits.max_mission_cost_usd],
    [10000, 0, 12.5]
  );
  // an unrelated save keeps them
  assert.equal(dbm.saveAppConfig({ ui: { locale: 'tr' } }).limits.max_mission_cost_usd, 12.5);

  assert.deepEqual(dbm.validateLimits(undefined), {});
  assert.deepEqual(dbm.validateLimits({ max_turns_per_mission: 5 }), { max_turns_per_mission: 5 });
  const invalid = [
    { max_turns_per_mission: -1 },
    { max_turns_per_mission: 10001 },
    { max_turns_per_mission: 1.5 },
    { max_turns_per_mission: '5' },
    { max_turns_per_mission: null },
    { max_mission_minutes: -1 },
    { max_mission_minutes: 2.5 },
    { max_mission_cost_usd: -0.01 },
    { max_mission_cost_usd: 'a lot' },
    { max_mission_cost_usd: Number.NaN },
    { max_mission_cost_usd: Number.POSITIVE_INFINITY },
    'nope',
    [1],
  ];
  for (const limits of invalid) {
    assert.throws(
      () => dbm.validateLimits(limits),
      (err) => err.statusCode === 400 && err.code === 'invalid_limits' && /limits/.test(err.message),
      JSON.stringify(limits)
    );
    assert.throws(() => dbm.saveAppConfig({ limits }), (err) => err.statusCode === 400, `save ${JSON.stringify(limits)}`);
  }
  // nothing from a rejected save was stored
  assert.equal(dbm.getAppConfig().limits.max_turns_per_mission, 10000);
  db.prepare(`DELETE FROM app_config`).run();
  dbm.saveAppConfig(BASE_CONFIG);
});

test('B19 migration: v9 upgrades to v10', () => {
  assert.equal(LATEST_SCHEMA_VERSION, 10);
  const old = new DatabaseSync(':memory:');
  runMigrations(old, MIGRATIONS.filter((m) => m.v === 9));
  old.prepare(
    `INSERT INTO missions (id, team_id, project_id, title, goal_message_id, status, started_at, created_at) VALUES ('mis-old', 't', '', 'Old', '', 'ACTIVE', 'x', 'x')`
  ).run();
  assert.equal(runMigrations(old, MIGRATIONS.filter((m) => m.v <= 10)), 10);
  const cols = old.prepare(`PRAGMA table_info(turn_usage)`).all().map((c) => c.name);
  assert.deepEqual(cols, [
    'id', 'team_id', 'project_id', 'mission_id', 'seat_id', 'cli', 'model', 'started_at', 'ended_at', 'duration_ms',
    'input_tokens', 'output_tokens', 'cached_tokens', 'cost_usd', 'attempts', 'outcome',
  ]);
  const idx = old.prepare(`PRAGMA index_list(turn_usage)`).all().map((i) => i.name);
  assert.ok(idx.includes('idx_turn_usage_mission') && idx.includes('idx_turn_usage_scope'));
  const m = old.prepare(`SELECT limit_hit, limit_extensions FROM missions WHERE id = 'mis-old'`).get();
  assert.deepEqual({ ...m }, { limit_hit: '', limit_extensions: 0 });
  // running it again changes nothing
  assert.equal(runMigrations(old, MIGRATIONS), 10);
  old.close();

  // the live database is at v10 and its usage rows go with a deleted team
  assert.equal(Number(db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get().v), 10);
  const { team } = makeTeam();
  const missionId = startMission(team);
  const now = new Date().toISOString();
  missions.recordTurnUsage({ team_id: team.id, project_id: '', mission_id: missionId, seat_id: 's', started_at: now, ended_at: now, duration_ms: 1, attempts: 1, outcome: 'ok' });
  assert.equal(usageRows(team.id).length, 1);
  db.prepare(`DELETE FROM teams WHERE id = ?`).run(team.id);
  assert.equal(usageRows(team.id).length, 0, 'deleted team: usage rows removed');
});
