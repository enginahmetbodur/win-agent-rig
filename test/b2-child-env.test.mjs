import test from 'node:test';
import assert from 'node:assert/strict';

// child-env.mjs is pure and imports nothing from the server, so no RIG_DB_PATH is needed.
const { buildChildEnv } = await import('../src/server/child-env.mjs');

const UI_TOKEN = 'ui-token-of-the-server-0123456789';
const SEAT_TOKEN = 'rst_' + 'a'.repeat(64);

function serverEnv() {
  return {
    SystemRoot: 'C:\\WINDOWS',
    SystemDrive: 'C:',
    windir: 'C:\\WINDOWS',
    ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    Path: 'C:\\WINDOWS\\system32;C:\\node',
    TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\u\\AppData\\Local\\Temp',
    USERPROFILE: 'C:\\Users\\u',
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    USERNAME: 'u',
    https_proxy: 'http://proxy:8080',
    NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem',
    ANTHROPIC_API_KEY: 'sk-ant-x',
    CLAUDE_CONFIG_DIR: 'C:\\claude',
    OPENAI_API_KEY: 'sk-openai-x',
    CODEX_HOME: 'C:\\codex',
    GEMINI_API_KEY: 'g-x',
    GOOGLE_CLOUD_PROJECT: 'p',
    // Must never reach an agent.
    RIG_SHUTDOWN_SECRET: 'shutdown-secret',
    RIG_PARENT_PID: '4242',
    RIG_DB_PATH: 'C:\\data\\orchestrator.sqlite',
    PORT: '5180',
    NVIDIA_API_KEY: 'nvapi-x',
    RIG_BUS_TOKEN: UI_TOKEN,
    // Not on the allow-list.
    AWS_SECRET_ACCESS_KEY: 'aws-x',
    GITHUB_TOKEN: 'ghp-x',
    NODE_OPTIONS: '--inspect',
    MY_TOOL_HOME: 'C:\\tool',
  };
}

const RIG_VARS = {
  RIG_SERVER_URL: 'http://127.0.0.1:5180',
  RIG_TEAM_ID: 'team-1',
  RIG_PROJECT_ID: 'proj-1',
  RIG_SEAT_ID: 'seat-1',
  RIG_TASK_ID: 'task-1',
  RIG_BUS_TOKEN: SEAT_TOKEN,
  FORCE_COLOR: '0',
};

function keysUpper(obj) {
  return Object.keys(obj).map((k) => k.toUpperCase());
}

test('secrets and server-only variables are absent', () => {
  const env = buildChildEnv(serverEnv(), {});
  for (const name of ['RIG_SHUTDOWN_SECRET', 'RIG_PARENT_PID', 'RIG_DB_PATH', 'PORT', 'NVIDIA_API_KEY']) {
    assert.ok(!keysUpper(env).includes(name), `${name} leaked`);
  }
  assert.ok(!keysUpper(env).includes('RIG_BUS_TOKEN'), 'server UI token leaked');
  assert.ok(!Object.values(env).includes(UI_TOKEN), 'UI token value leaked');
  assert.ok(!Object.values(env).includes('shutdown-secret'));
});

test('variables not on the allow-list are absent', () => {
  const env = buildChildEnv(serverEnv(), RIG_VARS);
  for (const name of ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'NODE_OPTIONS', 'MY_TOOL_HOME']) {
    assert.ok(!keysUpper(env).includes(name), `${name} leaked`);
  }
});

test('Windows basics, network, certificate and provider variables are present', () => {
  const env = buildChildEnv(serverEnv(), RIG_VARS);
  assert.equal(env.SystemRoot, 'C:\\WINDOWS');
  assert.equal(env.PATH, 'C:\\WINDOWS\\system32;C:\\node');
  assert.equal(env.USERPROFILE, 'C:\\Users\\u');
  assert.equal(env.ComSpec, 'C:\\WINDOWS\\system32\\cmd.exe');
  assert.equal(env['ProgramFiles(x86)'], 'C:\\Program Files (x86)');
  assert.equal(env.https_proxy, 'http://proxy:8080', 'lowercase proxy form');
  assert.equal(env.NODE_EXTRA_CA_CERTS, 'C:\\certs\\corp.pem');
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-x');
  assert.equal(env.CLAUDE_CONFIG_DIR, 'C:\\claude');
  assert.equal(env.OPENAI_API_KEY, 'sk-openai-x');
  assert.equal(env.CODEX_HOME, 'C:\\codex');
  assert.equal(env.GEMINI_API_KEY, 'g-x');
  assert.equal(env.GOOGLE_CLOUD_PROJECT, 'p');
});

test('FORCE_COLOR=0 is always set, even when the base env says otherwise and rigVars is empty', () => {
  const env = buildChildEnv({ FORCE_COLOR: '3', force_color: '2' }, {});
  assert.deepEqual(
    Object.keys(env).filter((k) => k.toUpperCase() === 'FORCE_COLOR'),
    ['FORCE_COLOR']
  );
  assert.equal(env.FORCE_COLOR, '0');
});

test('allow-list is case-insensitive', () => {
  const env = buildChildEnv({ systemroot: 'C:\\W', userProfile: 'C:\\U', anthropic_base_url: 'x' }, {});
  assert.equal(env.systemroot, 'C:\\W');
  assert.equal(env.userProfile, 'C:\\U');
  assert.equal(env.anthropic_base_url, 'x');
});

test('exactly one PATH key, whatever the case variants in the base env', () => {
  const env = buildChildEnv({ Path: 'C:\\a', PATH: 'C:\\b', path: 'C:\\c' }, {});
  const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
  assert.deepEqual(pathKeys, ['PATH']);
  assert.equal(env.PATH, 'C:\\a', 'first variant wins');

  const fromRig = buildChildEnv({ Path: 'C:\\a' }, { Path: 'C:\\rig' });
  assert.deepEqual(
    Object.keys(fromRig).filter((k) => k.toUpperCase() === 'PATH'),
    ['PATH']
  );
  assert.equal(fromRig.PATH, 'C:\\rig');
});

test('rig variables are set, copied last and win (seat token replaces nothing of the server)', () => {
  const env = buildChildEnv({ ...serverEnv(), rig_team_id: 'spoof', FORCE_COLOR: '3' }, RIG_VARS);
  assert.equal(env.RIG_SERVER_URL, 'http://127.0.0.1:5180');
  assert.equal(env.RIG_TEAM_ID, 'team-1');
  assert.equal(env.RIG_PROJECT_ID, 'proj-1');
  assert.equal(env.RIG_SEAT_ID, 'seat-1');
  assert.equal(env.RIG_TASK_ID, 'task-1');
  assert.equal(env.RIG_BUS_TOKEN, SEAT_TOKEN);
  assert.equal(env.FORCE_COLOR, '0');
  assert.ok(!('rig_team_id' in env));
  // A rig variable overrides an allowed base variable that differs only in case.
  const over = buildChildEnv({ anthropic_api_key: 'base' }, { ANTHROPIC_API_KEY: 'rig' });
  assert.deepEqual(
    Object.keys(over).filter((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY'),
    ['ANTHROPIC_API_KEY']
  );
  assert.equal(over.ANTHROPIC_API_KEY, 'rig');
});

test('extra passthrough names are honoured (case-insensitive) but never-passed names stay out', () => {
  const env = buildChildEnv(serverEnv(), RIG_VARS, [
    'my_tool_home',
    'GITHUB_TOKEN',
    'RIG_SHUTDOWN_SECRET',
    'rig_db_path',
    'PORT',
    'NVIDIA_API_KEY',
    'RIG_PARENT_PID',
    'RIG_BUS_TOKEN',
    '',
    null,
  ]);
  assert.equal(env.MY_TOOL_HOME, 'C:\\tool');
  assert.equal(env.GITHUB_TOKEN, 'ghp-x');
  for (const name of ['RIG_SHUTDOWN_SECRET', 'RIG_DB_PATH', 'PORT', 'NVIDIA_API_KEY', 'RIG_PARENT_PID']) {
    assert.ok(!keysUpper(env).includes(name), `${name} leaked through extraPassthrough`);
  }
  assert.equal(env.RIG_BUS_TOKEN, SEAT_TOKEN, 'only the seat token, never the UI token');
});

test('pure: inputs are not mutated; undefined values and non-array passthrough are ignored', () => {
  const base = serverEnv();
  const baseCopy = { ...base };
  const rig = { ...RIG_VARS, RIG_TASK_ID: undefined };
  const rigCopy = { ...rig };
  const env = buildChildEnv({ ...base, TEMP: undefined }, rig, 'GITHUB_TOKEN');
  assert.deepEqual(base, baseCopy);
  assert.deepEqual(rig, rigCopy);
  assert.ok(!('TEMP' in env));
  assert.ok(!('RIG_TASK_ID' in env));
  assert.ok(!('GITHUB_TOKEN' in env));
  assert.deepEqual(buildChildEnv(undefined, undefined), { FORCE_COLOR: '0' });
  for (const value of Object.values(env)) assert.equal(typeof value, 'string');
});

test('works on the real process.env (Windows case-insensitive env object)', () => {
  const env = buildChildEnv(process.env, RIG_VARS);
  assert.equal(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH').length, 1);
  assert.ok(env.PATH, 'PATH present');
  if (process.platform === 'win32') {
    assert.ok(env.SystemRoot || env.SYSTEMROOT, 'SystemRoot present');
    assert.ok(env.USERPROFILE, 'USERPROFILE present');
  }
  assert.ok(!keysUpper(env).includes('RIG_DB_PATH'));
});
