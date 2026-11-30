import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-cli-args-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b2-cli-args-test-token-0123456789';

const { buildCliArgs, runSingleCliProcess, setCliResolverForTest } = await import(
  '../src/server/cli-process.mjs'
);

// Remove the temp dir (and its database) when the file is done.
test.after(async () => {
  const { db } = await import('../src/server/db.mjs');
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// G1 flag table (backend-contract.md). Each restricted cell replaces the bypass flag in place.
const CLAUDE_MODE = {
  bypass: ['--dangerously-skip-permissions'],
  workspace: [
    '--permission-mode',
    'acceptEdits',
    '--permission-prompts',
    'none',
    '--allowedTools',
    'mcp__team-bus',
  ],
  readonly: [
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--allowedTools',
    'Read',
    'Grep',
    'Glob',
    'mcp__team-bus',
    '--disallowedTools',
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'Bash',
    'PowerShell',
  ],
};
const CODEX_MODE = {
  bypass: ['--dangerously-bypass-approvals-and-sandbox'],
  workspace: [
    '-c',
    'sandbox_mode="workspace-write"',
    '-c',
    'approval_policy="never"',
    '-c',
    'sandbox_workspace_write.network_access=true',
  ],
  readonly: ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"'],
};
const AGY_MODE = {
  bypass: ['--dangerously-skip-permissions'],
  workspace: ['--mode', 'accept-edits', '--sandbox'],
  readonly: ['--mode', 'plan', '--sandbox'],
};

const MCP = 'C:\\w\\.rig-seats\\t\\s\\mcp.json';

function claudeNew(mode) {
  return [
    'claude.js',
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...CLAUDE_MODE[mode],
    '--mcp-config',
    MCP,
    '--model',
    'claude-opus-5-5',
  ];
}
function claudeResume(mode) {
  return [
    '--resume',
    'sess-1',
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    ...CLAUDE_MODE[mode],
    '--mcp-config',
    MCP,
  ];
}
function codexNew(mode) {
  return ['codex.js', 'exec', '--json', ...CODEX_MODE[mode], '--skip-git-repo-check', '-m', 'gpt-5.5', '-'];
}
function codexResume(mode) {
  return ['exec', 'resume', '--json', ...CODEX_MODE[mode], '--skip-git-repo-check', 'sess-9', '-'];
}
function agyNew(mode) {
  return [
    'agy.js',
    ...AGY_MODE[mode],
    '--output-format',
    'stream-json',
    '--model',
    'gemini-4-neon-high',
    '-p',
    'Do the thing',
  ];
}
function agyResume(mode) {
  return [...AGY_MODE[mode], '--output-format', 'stream-json', '--conversation', 'conv-1', '-p', 'hi'];
}

for (const mode of ['bypass', 'workspace', 'readonly']) {
  test(`claude ${mode} — new session`, () => {
    assert.deepEqual(
      buildCliArgs('claude', {
        prefixArgs: ['claude.js'],
        model: 'claude-opus-5-5',
        mcpConfigPath: MCP,
        mode,
      }),
      claudeNew(mode)
    );
  });

  test(`claude ${mode} — resume`, () => {
    assert.deepEqual(
      buildCliArgs('claude', { useExistingSession: true, sessionId: 'sess-1', mcpConfigPath: MCP, mode }),
      claudeResume(mode)
    );
  });

  test(`codex ${mode} — new session (exec)`, () => {
    assert.deepEqual(
      buildCliArgs('codex', { prefixArgs: ['codex.js'], model: 'gpt-5.5', mode }),
      codexNew(mode)
    );
  });

  test(`codex ${mode} — resume (exec resume)`, () => {
    assert.deepEqual(
      buildCliArgs('codex', { useExistingSession: true, sessionId: 'sess-9', mode }),
      codexResume(mode)
    );
  });

  test(`agy ${mode} — new session`, () => {
    assert.deepEqual(
      buildCliArgs('agy', {
        prefixArgs: ['agy.js'],
        model: 'gemini-4-neon-high',
        promptArg: 'Do the thing',
        mode,
      }),
      agyNew(mode)
    );
  });

  test(`agy ${mode} — resume`, () => {
    assert.deepEqual(
      buildCliArgs('agy', { useExistingSession: true, sessionId: 'conv-1', promptArg: 'hi', mode }),
      agyResume(mode)
    );
  });
}

test('missing, empty or unknown mode behaves as bypass for every CLI', () => {
  for (const mode of [undefined, '', null, 'plan', 'BYPASS', 'Workspace', 42, {}]) {
    assert.deepEqual(
      buildCliArgs('claude', { prefixArgs: ['claude.js'], model: 'claude-opus-5-5', mcpConfigPath: MCP, mode }),
      claudeNew('bypass'),
      `claude mode=${String(mode)}`
    );
    assert.deepEqual(
      buildCliArgs('codex', { useExistingSession: true, sessionId: 'sess-9', mode }),
      codexResume('bypass'),
      `codex mode=${String(mode)}`
    );
    assert.deepEqual(
      buildCliArgs('agy', { useExistingSession: true, sessionId: 'conv-1', promptArg: 'hi', mode }),
      agyResume('bypass'),
      `agy mode=${String(mode)}`
    );
  }
});

test('restricted modes never carry a bypass flag (resume without id included)', () => {
  const bypassFlags = [
    '--dangerously-skip-permissions',
    '--dangerously-bypass-approvals-and-sandbox',
    '--allow-dangerously-skip-permissions',
  ];
  for (const mode of ['workspace', 'readonly']) {
    for (const cli of ['claude', 'codex', 'agy']) {
      for (const useExistingSession of [false, true]) {
        const args = buildCliArgs(cli, { useExistingSession, mode, promptArg: 'x' });
        for (const flag of bypassFlags) {
          assert.ok(!args.includes(flag), `${cli} ${mode} resume=${useExistingSession} has ${flag}`);
        }
      }
    }
  }
  // codex resume without a session id is built as a new session (never `--last`, which could
  // resume an unrelated session of the same folder).
  const noIdResume = buildCliArgs('codex', { useExistingSession: true, mode: 'readonly' });
  assert.ok(!noIdResume.includes('--last'));
  assert.ok(!noIdResume.includes('resume'));
  assert.equal(noIdResume[noIdResume.length - 1], '-');
});

test('runSingleCliProcess passes permissionMode to the spawned argv of every CLI', async () => {
  const fakeCliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-cli.mjs');
  const workDir = path.join(tempDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const callsLog = path.join(workDir, 'fake-cli-calls.log');
  const fakeTarget = { command: process.execPath, prefixArgs: [fakeCliPath] };
  setCliResolverForTest({ agy: fakeTarget, claude: fakeTarget, codex: fakeTarget });
  try {
    const team = { id: 'team-b2-args' };
    for (const cli of ['claude', 'codex', 'agy']) {
      await runSingleCliProcess({
        team,
        seat: { id: `seat-${cli}`, cli, model: 'fake-ok', session_id: '' },
        projectId: '',
        cliToRun: cli,
        useExistingSession: false,
        promptToSend: 'hello',
        workDir,
        mcpConfigPath: '',
        env: process.env,
        taskId: '',
        permissionMode: 'readonly',
      });
    }
    const calls = fs
      .readFileSync(callsLog, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l).argv);
    assert.equal(calls.length, 3);
    const [claudeArgv, codexArgv, agyArgv] = calls;
    assert.ok(claudeArgv.includes('dontAsk') && !claudeArgv.includes('--dangerously-skip-permissions'));
    assert.ok(
      codexArgv.includes('sandbox_mode="read-only"') &&
        !codexArgv.includes('--dangerously-bypass-approvals-and-sandbox')
    );
    assert.ok(agyArgv.includes('plan') && agyArgv.includes('--sandbox'));
    assert.ok(!agyArgv.includes('--dangerously-skip-permissions'));

    // Without the option the argv stays bypass (today's behaviour).
    await runSingleCliProcess({
      team,
      seat: { id: 'seat-claude', cli: 'claude', model: 'fake-ok', session_id: '' },
      projectId: '',
      cliToRun: 'claude',
      useExistingSession: false,
      promptToSend: 'hello',
      workDir,
      mcpConfigPath: '',
      env: process.env,
      taskId: '',
    });
    const last = JSON.parse(fs.readFileSync(callsLog, 'utf8').trim().split(/\r?\n/).pop()).argv;
    assert.ok(last.includes('--dangerously-skip-permissions'));
  } finally {
    setCliResolverForTest(null);
  }
});
