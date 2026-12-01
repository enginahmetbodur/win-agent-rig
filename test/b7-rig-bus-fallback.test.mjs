import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Never touches the real database: only spawns the helper with a controlled environment.
const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rig-bus.mjs');

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('RIG_')) delete env[key];
  return { ...env, ...extra };
}

function run(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
}

function blockJson(stderr) {
  const m = /<rig-action>\r?\n([^\r\n]*)\r?\n<\/rig-action>/.exec(stderr);
  assert.ok(m, `no <rig-action> block in: ${stderr}`);
  return JSON.parse(m[1]);
}

const PAYLOAD = '{"task_id":"t1","question":"Q?","options":["A","B"]}';
const EXPECTED = { command: 'ask-manager', task_id: 't1', question: 'Q?', options: ['A', 'B'] };

test('rig-bus without RIG_* variables prints a ready <rig-action> fallback and exits non-zero', () => {
  const r = run(['ask-manager', PAYLOAD], cleanEnv());
  assert.equal(r.error, undefined);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /\[RIG-BUS ERROR\]/);
  assert.match(r.stderr, /Use this block in your final message instead/);
  assert.deepEqual(blockJson(r.stderr), EXPECTED);
});

test('rig-bus fallback with an invalid payload carries only the command', () => {
  const r = run(['ask-manager', 'not json {'], cleanEnv());
  assert.notEqual(r.status, 0);
  assert.deepEqual(blockJson(r.stderr), { command: 'ask-manager' });
  assert.match(r.stderr, /fill in the fields/);
});

test('rig-bus fallback on a network error prints the same block', () => {
  const r = run(['ask-manager', PAYLOAD], cleanEnv({ RIG_SERVER_URL: 'http://127.0.0.1:1', RIG_BUS_TOKEN: 'dummy-token' }));
  assert.equal(r.error, undefined);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /\[RIG-BUS ERROR\]/);
  assert.deepEqual(blockJson(r.stderr), EXPECTED);
});

test('rig-bus fallback when only the token is missing', () => {
  const r = run(['ask-manager', PAYLOAD], cleanEnv({ RIG_SERVER_URL: 'http://127.0.0.1:1' }));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /RIG_BUS_TOKEN is not set/);
  assert.deepEqual(blockJson(r.stderr), EXPECTED);
});
