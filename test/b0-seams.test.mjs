import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b0-seams-test-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b0-seams-test-token-0123456789';

const { buildCliArgs, setCliResolverForTest, resolveCliForSpawn } = await import(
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

// Expected arrays are written by hand from the inline spawn blocks of
// runSingleCliProcess as they were before the B0 split.

const CLAUDE_FLAGS = [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--dangerously-skip-permissions',
];

const CODEX_FLAGS = [
  '--json',
  '--dangerously-bypass-approvals-and-sandbox',
  '--skip-git-repo-check',
];

const AGY_FLAGS = ['--dangerously-skip-permissions', '--output-format', 'stream-json'];

test("buildCliArgs reproduces today's claude argv", () => {
  // New session with model and MCP config
  assert.deepEqual(
    buildCliArgs('claude', {
      prefixArgs: ['C:\\cli\\claude.js'],
      useExistingSession: false,
      sessionId: '',
      model: 'claude-opus-5-5',
      mcpConfigPath: 'C:\\w\\.rig-seats\\t\\s\\mcp.json',
    }),
    [
      'C:\\cli\\claude.js',
      ...CLAUDE_FLAGS,
      '--mcp-config',
      'C:\\w\\.rig-seats\\t\\s\\mcp.json',
      '--model',
      'claude-opus-5-5',
    ]
  );

  // New session, no model, no MCP config
  assert.deepEqual(buildCliArgs('claude', {}), [...CLAUDE_FLAGS]);

  // Resume with session id
  assert.deepEqual(
    buildCliArgs('claude', { useExistingSession: true, sessionId: 'sess-123' }),
    ['--resume', 'sess-123', ...CLAUDE_FLAGS]
  );

  // Resume without session id is a new session (S15: never `-c`)
  assert.deepEqual(buildCliArgs('claude', { useExistingSession: true, sessionId: '' }), [
    ...CLAUDE_FLAGS,
  ]);

  // Session id is ignored when not resuming
  assert.deepEqual(buildCliArgs('claude', { useExistingSession: false, sessionId: 'sess-123' }), [
    ...CLAUDE_FLAGS,
  ]);

  // mode selects the permission flags; an unknown mode ('plan') falls back to the bypass flags
  assert.deepEqual(
    buildCliArgs('claude', { useExistingSession: true, sessionId: 'sess-123', mode: 'plan' }),
    ['--resume', 'sess-123', ...CLAUDE_FLAGS]
  );
});

test("buildCliArgs reproduces today's codex argv", () => {
  // New session, no model
  assert.deepEqual(buildCliArgs('codex', { prefixArgs: ['codex.js'] }), [
    'codex.js',
    'exec',
    ...CODEX_FLAGS,
    '-',
  ]);

  // New session with model
  assert.deepEqual(buildCliArgs('codex', { model: 'gpt-5.5' }), [
    'exec',
    ...CODEX_FLAGS,
    '-m',
    'gpt-5.5',
    '-',
  ]);

  // Resume with session id and model
  assert.deepEqual(
    buildCliArgs('codex', { useExistingSession: true, sessionId: 'sess-9', model: 'gpt-5.5' }),
    ['exec', 'resume', ...CODEX_FLAGS, '-m', 'gpt-5.5', 'sess-9', '-']
  );

  // Resume with session id, no model
  assert.deepEqual(buildCliArgs('codex', { useExistingSession: true, sessionId: 'sess-9' }), [
    'exec',
    'resume',
    ...CODEX_FLAGS,
    'sess-9',
    '-',
  ]);

  // Resume without session id is a new session (S15: never `resume --last`)
  assert.deepEqual(buildCliArgs('codex', { useExistingSession: true }), [
    'exec',
    ...CODEX_FLAGS,
    '-',
  ]);

  // Resume without session id, with model: new session
  assert.deepEqual(buildCliArgs('codex', { useExistingSession: true, model: 'gpt-5.5' }), [
    'exec',
    ...CODEX_FLAGS,
    '-m',
    'gpt-5.5',
    '-',
  ]);
});

test("buildCliArgs reproduces today's agy argv", () => {
  // New session with model, prompt as -p <text>
  assert.deepEqual(
    buildCliArgs('agy', {
      prefixArgs: [],
      model: 'gemini-4-neon-high',
      promptArg: 'Do the thing',
    }),
    [...AGY_FLAGS, '--model', 'gemini-4-neon-high', '-p', 'Do the thing']
  );

  // New session, no model
  assert.deepEqual(buildCliArgs('agy', { promptArg: 'hello' }), [...AGY_FLAGS, '-p', 'hello']);

  // Resume with conversation id
  assert.deepEqual(
    buildCliArgs('agy', { useExistingSession: true, sessionId: 'conv-1', promptArg: 'hi' }),
    [...AGY_FLAGS, '--conversation', 'conv-1', '-p', 'hi']
  );

  // Resume without conversation id is a new session (S15: never `--continue`)
  assert.deepEqual(buildCliArgs('agy', { useExistingSession: true, promptArg: 'hi' }), [
    ...AGY_FLAGS,
    '-p',
    'hi',
  ]);

  // Resume with id + model + prefix args, overflow-file style prompt
  const overflowPrompt = 'Read and follow all instructions in "C:\\m\\turn-1.md" carefully.';
  assert.deepEqual(
    buildCliArgs('agy', {
      prefixArgs: ['agy.js'],
      useExistingSession: true,
      sessionId: 'conv-1',
      model: 'claude-opus-5-5-high',
      promptArg: overflowPrompt,
    }),
    [
      'agy.js',
      ...AGY_FLAGS,
      '--conversation',
      'conv-1',
      '--model',
      'claude-opus-5-5-high',
      '-p',
      overflowPrompt,
    ]
  );
});

test('buildCliArgs is pure and rejects unsupported CLIs', () => {
  const prefixArgs = ['a'];
  buildCliArgs('claude', { prefixArgs, useExistingSession: true });
  assert.deepEqual(prefixArgs, ['a']);
  assert.throws(() => buildCliArgs('ollama', {}), /Unsupported CLI: ollama/);
});

test('setCliResolverForTest overrides and clears', () => {
  const override = { command: 'X', prefixArgs: ['y'] };
  setCliResolverForTest({ claude: override });
  try {
    assert.deepEqual(resolveCliForSpawn('claude'), { command: 'X', prefixArgs: ['y'] });

    // codex has no override entry: falls through to the real resolver, which may
    // fail to find the CLI, but must never throw a TypeError from the override path.
    try {
      resolveCliForSpawn('codex');
    } catch (err) {
      assert.ok(!(err instanceof TypeError), `unexpected TypeError: ${err?.message}`);
    }
  } finally {
    setCliResolverForTest(null);
  }

  let afterClear;
  try {
    afterClear = resolveCliForSpawn('claude');
  } catch (err) {
    assert.ok(!(err instanceof TypeError), `unexpected TypeError: ${err?.message}`);
  }
  assert.notDeepEqual(afterClear, override);
});
