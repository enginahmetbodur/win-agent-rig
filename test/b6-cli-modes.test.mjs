import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b6-cli-modes-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b6-cli-modes-test-token-0123456789abcdef';

const { db } = await import('../src/server/db.mjs');
const { buildCliArgs, runSingleCliProcess, setCliResolverForTest, isPermissionModeDenial } =
  await import('../src/server/cli-process.mjs');
const { activeProcesses, turnKey } = await import('../src/server/runtime.mjs');

const TEAM_ID = 'team-b6-modes';
const projDir = path.join(tempDir, 'project');
fs.mkdirSync(projDir, { recursive: true });

const DENIAL =
  'a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied';

// Own fake CLI: behaviour selected by FAKE_B6_MODE in the child env. Prints codex- or agy-shaped
// stream-json lines; never starts a real agent CLI.
const fakeScript = path.join(tempDir, 'fake-b6-cli.mjs');
fs.writeFileSync(
  fakeScript,
  `
const mode = process.env.FAKE_B6_MODE || '';
const DENIAL = ${JSON.stringify(DENIAL)};
process.stdin.resume();
process.stdin.on('error', () => {});
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const finish = (code) => process.stdout.write('', () => process.exit(code));
if (mode === 'codex-warning-then-ok') {
  out({ type: 'error', message: 'Codex could not update marketplace ' + 'm'.repeat(400) });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'codex answer ok' } });
  out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  finish(0);
} else if (mode === 'codex-turn-failed') {
  out({ type: 'turn.started' });
  out({ type: 'turn.failed', error: { message: 'codex turn failed: boom' } });
  finish(1);
} else if (mode === 'codex-exit1-with-text') {
  out({ type: 'error', message: 'stream disconnected before completion' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'partial answer' } });
  finish(1);
} else if (mode === 'agy-denial-event') {
  out({ event: 'error', error: { message: DENIAL } });
  finish(1);
} else if (mode === 'agy-denial-stderr-with-answer') {
  process.stderr.write(DENIAL + '\\n');
  out({ event: 'result', result: { response: 'agy answer: I could not run the command.' } });
  finish(0);
} else {
  finish(0);
}
`,
  'utf8'
);
const fakeTarget = { command: process.execPath, prefixArgs: [fakeScript] };

const startedPids = new Set();

function forceKillPid(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

db.prepare(
  `INSERT OR IGNORE INTO teams (id, name, project_path, created_at) VALUES (?, ?, ?, ?)`
).run(TEAM_ID, 'B6 Modes', projDir, new Date().toISOString());

const team = { id: TEAM_ID, name: 'B6 Modes', project_path: projDir };

function runFake(seatId, cli, mode, permissionMode = 'bypass') {
  const seat = { id: seatId, cli, model: '', session_id: '', has_session: 0 };
  const p = runSingleCliProcess({
    team,
    seat,
    projectId: '',
    cliToRun: cli,
    useExistingSession: false,
    promptToSend: 'b6 prompt',
    workDir: projDir,
    seatMetaDir: path.join(projDir, '.rig-seats', TEAM_ID, seatId),
    mcpConfigPath: '',
    env: { ...process.env, FAKE_B6_MODE: mode },
    taskId: '',
    permissionMode,
  });
  const key = turnKey(seatId, '');
  waitFor(() => activeProcesses.get(key)?.pid, 5000, 'spawn')
    .then(() => startedPids.add(activeProcesses.get(key).pid))
    .catch(() => {});
  return p;
}

function stderrLogs(seatId) {
  return db
    .prepare(`SELECT summary FROM activity_logs WHERE seat_id = ? AND event_type = 'STDERR' ORDER BY id`)
    .all(seatId)
    .map((r) => r.summary);
}

test.before(() => {
  setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
});

test.after(() => {
  setCliResolverForTest(null);
  for (const pid of startedPids) forceKillPid(pid);
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('codex: a non-fatal error event is logged once and the turn succeeds (no failover)', async () => {
  const text = await runFake('b6-codex-warn', 'codex', 'codex-warning-then-ok');
  assert.match(text, /codex answer ok/);
  const logs = stderrLogs('b6-codex-warn');
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.match(logs[0], /could not update marketplace/);
  assert.ok(logs[0].length <= 300, `summary length ${logs[0].length}`);
});

test('codex: turn.failed still fails the attempt', async () => {
  await assert.rejects(runFake('b6-codex-failed', 'codex', 'codex-turn-failed'), /boom/);
});

test('codex: a non-zero exit fails the attempt even when text was produced', async () => {
  await assert.rejects(
    runFake('b6-codex-exit1', 'codex', 'codex-exit1-with-text'),
    /stream disconnected|exited with code 1/
  );
});

test('isPermissionModeDenial matches the agy headless denial line only', () => {
  assert.equal(isPermissionModeDenial(DENIAL), true);
  assert.equal(isPermissionModeDenial('error: ' + DENIAL + '\n'), true);
  assert.equal(isPermissionModeDenial('please log in'), false);
  assert.equal(isPermissionModeDenial(''), false);
  assert.equal(isPermissionModeDenial(undefined), false);
});

for (const mode of ['workspace', 'readonly']) {
  test(`agy ${mode}: denial error event without an answer completes with a blocked note`, async () => {
    const seatId = `b6-agy-deny-${mode}`;
    const text = await runFake(seatId, 'agy', 'agy-denial-event', mode);
    assert.match(text, /blocked by the permission mode/i);
    assert.match(text, new RegExp(mode));
    const logs = stderrLogs(seatId).filter((s) => /permission/i.test(s));
    assert.equal(logs.length, 1, JSON.stringify(stderrLogs(seatId)));
  });
}

test('agy workspace: stderr denial plus an answer completes with the answer', async () => {
  const seatId = 'b6-agy-deny-answer';
  const text = await runFake(seatId, 'agy', 'agy-denial-stderr-with-answer', 'workspace');
  assert.match(text, /agy answer: I could not run the command/);
  const logs = stderrLogs(seatId).filter((s) => /permission/i.test(s));
  assert.equal(logs.length, 1, JSON.stringify(stderrLogs(seatId)));
});

test('agy bypass: the same denial still fails the attempt (unchanged)', async () => {
  await assert.rejects(runFake('b6-agy-deny-bypass', 'agy', 'agy-denial-event', 'bypass'), /headless mode/);
});

test('claude readonly argv denies write and shell tools after --disallowedTools', () => {
  const argv = buildCliArgs('claude', { mode: 'readonly' });
  const at = argv.indexOf('--disallowedTools');
  assert.ok(at > argv.indexOf('--allowedTools'), 'deny list comes after the allow list');
  let end = argv.findIndex((a, i) => i > at && a.startsWith('--'));
  if (end === -1) end = argv.length;
  const denied = argv.slice(at + 1, end);
  for (const name of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell']) {
    assert.ok(denied.includes(name), `${name} in ${JSON.stringify(denied)}`);
  }
  for (const m of ['bypass', 'workspace']) {
    assert.equal(buildCliArgs('claude', { mode: m }).includes('--disallowedTools'), false);
  }
});
