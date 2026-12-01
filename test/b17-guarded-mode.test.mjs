// B17: the `guarded` permission mode, claude deny rules, extra folders, seat confinement and the
// refusal of turns that cannot run. No agent CLI is started: executors are test seams.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b17-guarded-'));
const UI_TOKEN = 'b17-guarded-ui-token-0123456789abcdef';
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = UI_TOKEN;

const { createAppServer } = await import('../src/server/index.mjs');
const { db, saveAppConfig, getAppConfig, getTeamById, getTeams } = await import('../src/server/db.mjs');
const { saveTeam } = await import('../src/server/team-store.mjs');
const { enqueueSeatTurn, setProcessExecutorForTest } = await import('../src/server/orchestrator.mjs');
const { buildCliArgs, claudeDenyRules, toClaudePermissionPath, seatConfinement } = await import(
  '../src/server/cli-process.mjs'
);
const { buildSeatConstitution } = await import('../src/server/workspace.mjs');

const app = createAppServer({ port: 0, token: UI_TOKEN, ensureSeed: false });
const port = await app.start();
const baseUrl = `http://127.0.0.1:${port}`;
const headers = { 'Content-Type': 'application/json', 'X-Rig-Token': UI_TOKEN };

test.after(async () => {
  setProcessExecutorForTest(null);
  await app.close();
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function clearStored() {
  db.prepare(`DELETE FROM app_config WHERE key = 'main'`).run();
}

function disallowedList(argv) {
  const at = argv.indexOf('--disallowedTools');
  assert.ok(at >= 0, 'has --disallowedTools');
  let end = argv.findIndex((a, i) => i > at && a.startsWith('--'));
  if (end === -1) end = argv.length;
  return argv.slice(at + 1, end);
}

const count = (argv, flag) => argv.filter((a) => a === flag).length;

test('B17 flags: claude guarded and workspace allow the shell and the bus; codex workspace has no network flag; codex and agy guarded equal their bypass flags', () => {
  const claudeConfined = [
    '--permission-mode',
    'acceptEdits',
    '--permission-prompts',
    'none',
    '--allowedTools',
    'Bash',
    'PowerShell',
    'mcp__team-bus',
  ];
  for (const mode of ['guarded', 'workspace']) {
    assert.deepEqual(buildCliArgs('claude', { mode }), ['-p', '--output-format', 'stream-json', '--verbose', ...claudeConfined]);
  }
  const codexWorkspace = buildCliArgs('codex', { mode: 'workspace' });
  assert.deepEqual(codexWorkspace.slice(2, 6), ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']);
  assert.ok(!codexWorkspace.some((a) => a.includes('network_access')));
  assert.deepEqual(buildCliArgs('codex', { mode: 'guarded' }), buildCliArgs('codex', { mode: 'bypass' }));
  assert.deepEqual(buildCliArgs('agy', { mode: 'guarded', promptArg: 'x' }), buildCliArgs('agy', { mode: 'bypass', promptArg: 'x' }));
  // Resume forms keep the same equality.
  const resume = { useExistingSession: true, sessionId: 's1', promptArg: 'x' };
  assert.deepEqual(buildCliArgs('codex', { ...resume, mode: 'guarded' }), buildCliArgs('codex', { ...resume, mode: 'bypass' }));
  assert.deepEqual(buildCliArgs('agy', { ...resume, mode: 'guarded' }), buildCliArgs('agy', { ...resume, mode: 'bypass' }));
});

test('B17 deny rules: path form, one --disallowedTools option, readonly keeps its tool denials and gains the path rules', () => {
  assert.equal(toClaudePermissionPath('C:\\Users\\X\\some folder\\'), '//c/Users/X/some folder');
  assert.equal(toClaudePermissionPath('D:/data/x'), '//d/data/x');
  assert.equal(toClaudePermissionPath('/home/u/proj/'), '//home/u/proj');
  assert.equal(toClaudePermissionPath('C:\\'), '//c');

  const rules = claudeDenyRules({
    protectedDirs: ['C:\\Users\\x\\AppData\\Local\\Win-Agent-Rig'],
    writeProtectedDirs: ['C:\\apps\\win-agent-rig'],
    projectPath: 'C:\\work\\proj',
  });
  assert.deepEqual(rules, [
    'Read(//c/Users/x/AppData/Local/Win-Agent-Rig/**)',
    'Edit(//c/Users/x/AppData/Local/Win-Agent-Rig/**)',
    'Write(//c/Users/x/AppData/Local/Win-Agent-Rig/**)',
    'Edit(//c/apps/win-agent-rig/**)',
    'Write(//c/apps/win-agent-rig/**)',
  ]);

  for (const mode of ['guarded', 'workspace', 'readonly', 'bypass']) {
    const argv = buildCliArgs('claude', { mode, denyRules: rules, mcpConfigPath: 'C:\\m.json', model: 'm' });
    assert.equal(count(argv, '--disallowedTools'), 1, `${mode}: one --disallowedTools`);
    const denied = disallowedList(argv);
    for (const r of rules) assert.ok(denied.includes(r), `${mode} has ${r}`);
    if (mode === 'readonly') {
      for (const name of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell']) {
        assert.ok(denied.includes(name), `readonly keeps ${name}`);
      }
    } else {
      assert.equal(denied.length, rules.length, `${mode}: only the path rules`);
    }
    // The option after the list is intact.
    assert.equal(argv[argv.indexOf('--mcp-config') + 1], 'C:\\m.json');
  }
  assert.ok(buildCliArgs('claude', { mode: 'bypass', denyRules: rules }).includes('--dangerously-skip-permissions'));
  // Other CLIs never get deny rules, and no rules means no option.
  assert.deepEqual(buildCliArgs('codex', { mode: 'guarded', denyRules: rules }), buildCliArgs('codex', { mode: 'guarded' }));
  assert.equal(buildCliArgs('claude', { mode: 'guarded' }).includes('--disallowedTools'), false);
});

test('B17 deny rules: a protected folder that contains the project is skipped; write-protected folders get no Read rule', () => {
  const rules = claudeDenyRules({
    protectedDirs: ['C:\\Data\\Rig', 'C:\\Other'],
    writeProtectedDirs: ['C:\\App', 'C:\\Work'],
    projectPath: 'c:\\data\\RIG\\sub\\proj',
    platform: 'win32',
  });
  // 'C:\Data\Rig' contains the project (case-insensitively): no rule for it.
  assert.ok(!rules.some((r) => r.includes('/c/Data/Rig/')), JSON.stringify(rules));
  assert.ok(rules.includes('Read(//c/Other/**)'));
  assert.ok(rules.includes('Edit(//c/App/**)') && rules.includes('Write(//c/App/**)'));
  assert.ok(!rules.includes('Read(//c/App/**)') && !rules.includes('Read(//c/Work/**)'));
  // The project equal to a folder is also skipped; a sibling with the same prefix is not.
  const equal = claudeDenyRules({ protectedDirs: ['C:\\Proj'], projectPath: 'C:\\proj', platform: 'win32' });
  assert.deepEqual(equal, []);
  const sibling = claudeDenyRules({ protectedDirs: ['C:\\Proj'], projectPath: 'C:\\Proj2', platform: 'win32' });
  assert.equal(sibling.length, 3);
  // Case matters on non-Windows paths.
  const posix = claudeDenyRules({ protectedDirs: ['/data/Rig'], projectPath: '/data/rig/x', platform: 'linux' });
  assert.equal(posix.length, 3);
  assert.deepEqual(claudeDenyRules({ protectedDirs: ['C:\\A'], projectPath: '' }).length, 3);
});

test('B17 extra dirs: valid folders become --add-dir for claude in guarded and workspace only; invalid config is a 400', async () => {
  const a = path.join(tempDir, 'extra-a');
  const b = path.join(tempDir, 'extra-b');
  for (const mode of ['guarded', 'workspace']) {
    const argv = buildCliArgs('claude', { mode, extraDirs: [a, b] });
    assert.deepEqual(argv.slice(-4), ['--add-dir', a, '--add-dir', b]);
  }
  for (const mode of ['readonly', 'bypass']) {
    assert.ok(!buildCliArgs('claude', { mode, extraDirs: [a] }).includes('--add-dir'), mode);
  }
  assert.ok(!buildCliArgs('codex', { mode: 'guarded', extraDirs: [a] }).includes('--add-dir'));
  assert.ok(!buildCliArgs('agy', { mode: 'guarded', extraDirs: [a], promptArg: 'x' }).includes('--add-dir'));

  clearStored();
  assert.deepEqual(getAppConfig().security.extra_allowed_dirs, []);
  const saved = saveAppConfig({ security: { extra_allowed_dirs: [a, `  ${b}  `] } });
  assert.deepEqual(saved.security.extra_allowed_dirs, [a, b]);

  const bad = [
    'not-an-array',
    [42],
    [''],
    ['relative\\folder'],
    ['..\\up'],
    [a, a.toUpperCase()],
    Array.from({ length: 21 }, (_, i) => path.join(tempDir, `d${i}`)),
    [path.join(tempDir, 'x'.repeat(401))],
  ];
  for (const value of bad) {
    assert.throws(
      () => saveAppConfig({ security: { extra_allowed_dirs: value } }),
      (err) => err.statusCode === 400 && err.code === 'invalid_extra_allowed_dirs' && err.message.length > 10,
      JSON.stringify(value).slice(0, 60)
    );
  }
  // Nothing was written by the failed saves.
  assert.deepEqual(getAppConfig().security.extra_allowed_dirs, [a, b]);

  const res = await fetch(`${baseUrl}/api/config`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ security: { extra_allowed_dirs: ['relative'] } }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /absolute/);
  clearStored();
});

test('B17 confinement: the table for every cli and mode', () => {
  const expected = {
    claude: { guarded: 'confined', workspace: 'confined', readonly: 'confined', bypass: 'none' },
    codex: { guarded: 'none', workspace: 'none', readonly: 'confined', bypass: 'none' },
    agy: { guarded: 'none', workspace: 'unsupported', readonly: 'unsupported', bypass: 'none' },
    ollama: { guarded: 'confined', workspace: 'confined', readonly: 'confined', bypass: 'confined' },
    nvidia: { guarded: 'confined', workspace: 'confined', readonly: 'confined', bypass: 'confined' },
  };
  for (const [cli, modes] of Object.entries(expected)) {
    for (const [mode, want] of Object.entries(modes)) {
      assert.equal(seatConfinement(cli, mode), want, `${cli} ${mode}`);
    }
  }
  // Unknown mode behaves as bypass.
  assert.equal(seatConfinement('claude', 'plan'), 'none');
  assert.equal(seatConfinement('agy', undefined), 'none');
});

test('B17 constitution: the guarded note appears only for confined seats', () => {
  const team = { id: 't', name: 'T', project_path: tempDir, use_worktrees: false };
  const lead = { id: 'k-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true };
  const codex = { id: 'k-codex', name: 'Dev', role: 'Dev', cli: 'codex' };
  const seats = [lead, codex];
  const note = '## 🔒 Permission Mode: `guarded`\nYour file tools work only inside the project folder. This app\'s own data folders are off limits. Shell commands are allowed.\n\n';
  assert.ok(buildSeatConstitution(team, lead, seats, { permissionMode: 'guarded' }).includes(note));
  assert.ok(!buildSeatConstitution(team, codex, seats, { permissionMode: 'guarded' }).includes('Permission Mode'));
  assert.equal(
    buildSeatConstitution(team, codex, seats, { permissionMode: 'guarded' }),
    buildSeatConstitution(team, codex, seats, { permissionMode: 'bypass' })
  );
});

function makeTeam(id, permissionMode, clis, extra = {}) {
  const projDir = path.join(tempDir, `proj-${id}`);
  fs.mkdirSync(projDir, { recursive: true });
  return saveTeam({
    id,
    name: `Team ${id}`,
    project_path: projDir,
    use_worktrees: false,
    permission_mode: permissionMode,
    seats: clis.map((cli, i) => ({
      id: `${id}-${cli}`,
      name: `${cli} seat`,
      role: i === 0 ? 'Lead' : 'Dev',
      cli,
      model: '',
      is_lead: i === 0,
    })),
    ...extra,
  });
}

test('B17 payload: seats carry confinement for the team\'s effective mode', () => {
  clearStored();
  makeTeam('team-b17-g', 'guarded', ['claude', 'codex', 'agy']);
  makeTeam('team-b17-w', 'workspace', ['claude', 'codex', 'agy']);
  makeTeam('team-b17-inherit', '', ['claude', 'codex', 'agy']);
  const byCli = (team) => Object.fromEntries(team.seats.map((s) => [s.cli, s.confinement]));

  for (const view of [(id) => getTeamById(id), (id) => getTeams().find((t) => t.id === id)]) {
    assert.deepEqual(byCli(view('team-b17-g')), { claude: 'confined', codex: 'none', agy: 'none' });
    assert.deepEqual(byCli(view('team-b17-w')), { claude: 'confined', codex: 'none', agy: 'unsupported' });
    // No stored config: a new configuration is guarded.
    assert.equal(view('team-b17-inherit').effective_permission_mode, 'guarded');
    assert.deepEqual(byCli(view('team-b17-inherit')), { claude: 'confined', codex: 'none', agy: 'none' });
  }
  saveAppConfig({ security: { permission_mode: 'bypass' } });
  assert.deepEqual(byCli(getTeamById('team-b17-inherit')), { claude: 'none', codex: 'none', agy: 'none' });
  assert.deepEqual(byCli(getTeams().find((t) => t.id === 'team-b17-inherit')), { claude: 'none', codex: 'none', agy: 'none' });
  clearStored();
});

const TURN_MSG = (mode) =>
  `Antigravity cannot run shell commands in the "${mode}" permission mode. Use the guarded or bypass mode for this team, or give this seat another CLI.`;

test('B17 unsupported: an agy turn in workspace mode is refused without spawning and without failover, with the message', async () => {
  clearStored();
  makeTeam('team-b17-agy', 'workspace', ['agy']);
  const calls = [];
  setProcessExecutorForTest(async (args) => {
    calls.push(args.cliToRun);
    return 'should not run';
  });
  try {
    await enqueueSeatTurn('team-b17-agy-agy', 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.deepEqual(calls, [], 'no executor call, so no process and no failover');
  const logs = db
    .prepare(`SELECT summary FROM activity_logs WHERE seat_id = ? AND event_type = 'STDERR'`)
    .all('team-b17-agy-agy')
    .map((r) => r.summary);
  assert.ok(logs.some((s) => s.includes(TURN_MSG('workspace'))), JSON.stringify(logs));
  const errors = db
    .prepare(`SELECT content FROM messages WHERE team_id = ? AND message_type = 'ERROR'`)
    .all('team-b17-agy');
  assert.equal(errors.length, 1);
  assert.ok(errors[0].content.includes(TURN_MSG('workspace')), errors[0].content);
  const seat = db.prepare(`SELECT status FROM seats WHERE id = ?`).get('team-b17-agy-agy');
  assert.equal(seat.status, 'ERROR');

  // readonly is refused the same way.
  makeTeam('team-b17-agy-ro', 'readonly', ['agy']);
  setProcessExecutorForTest(async (args) => {
    calls.push(args.cliToRun);
    return 'nope';
  });
  try {
    await enqueueSeatTurn('team-b17-agy-ro-agy', 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.deepEqual(calls, []);
});

test('B17 unsupported: failover never picks agy in a mode where it cannot run; guarded agy runs and gets the deny rules', async () => {
  clearStored();
  makeTeam('team-b17-fo', 'workspace', ['claude']);
  const calls = [];
  setProcessExecutorForTest(async (args) => {
    calls.push(args.cliToRun);
    if (args.cliToRun === 'claude') throw new Error('claude down');
    return 'Handled by codex';
  });
  try {
    await enqueueSeatTurn('team-b17-fo-claude', 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.deepEqual(calls, ['claude', 'codex']);

  makeTeam('team-b17-gd', 'guarded', ['agy']);
  const seen = [];
  setProcessExecutorForTest(async (args) => {
    seen.push(args);
    return 'ok';
  });
  try {
    await enqueueSeatTurn('team-b17-gd-agy', 'Hello', { projectId: '' });
  } finally {
    setProcessExecutorForTest(null);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cliToRun, 'agy');
  assert.equal(seen[0].permissionMode, 'guarded');
  const rules = seen[0].denyRules;
  assert.ok(Array.isArray(rules) && rules.length > 0);
  // The app's code is write-protected; the per-turn config root is fully denied.
  assert.ok(rules.some((r) => r.startsWith('Edit(') && r.includes('/win-agent-rig')), JSON.stringify(rules));
  assert.ok(rules.includes(`Read(${toClaudePermissionPath(path.join(os.tmpdir(), 'win-agent-rig', 'turns'))}/**)`));
  // The test database folder holds the project, so it is skipped rather than locking the project out.
  assert.ok(!rules.some((r) => r.includes(`${toClaudePermissionPath(tempDir)}/**`)), JSON.stringify(rules));
  assert.deepEqual(seen[0].extraDirs, []);
});

test('B17 default: a new configuration starts in guarded; an existing bypass value is kept', () => {
  clearStored();
  assert.equal(getAppConfig().security.permission_mode, 'guarded');
  saveAppConfig({ ui: { locale: 'tr' } });
  assert.equal(getAppConfig().security.permission_mode, 'guarded');
  saveAppConfig({ security: { permission_mode: 'bypass' } });
  assert.equal(getAppConfig().security.permission_mode, 'bypass');
  // Later unrelated saves and an invalid mode keep it.
  saveAppConfig({ ui: { locale: 'en' } });
  saveAppConfig({ security: { permission_mode: 'root' } });
  assert.equal(getAppConfig().security.permission_mode, 'bypass');
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES ('main', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
  ).run(JSON.stringify({ security: { permission_mode: 'readonly' } }), new Date().toISOString());
  assert.equal(getAppConfig().security.permission_mode, 'readonly');
  saveAppConfig({ security: { permission_mode: 'guarded' } });
  assert.equal(getAppConfig().security.permission_mode, 'guarded');
  clearStored();
});
