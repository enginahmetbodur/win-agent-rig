// B16: a failed `git worktree add` is retried (3 attempts in all) after cleaning up.
// The step generator seatWorktreeSteps is driven by a fake executor: no git, no disk, no timing.
// Importing workspace.mjs does not open any database; RIG_DB_PATH is set to a temp path anyway.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

// Paths are only strings here: nothing is created on disk.
const tempDir = path.join(os.tmpdir(), `rig-b16-${process.pid}`);
process.env.RIG_DB_PATH = path.join(tempDir, 'never-opened.sqlite');

const { seatWorktreeSteps, WORKTREE_ADD_ATTEMPTS, WORKTREE_RETRY_DELAY_MS } = await import(
  '../src/server/workspace.mjs'
);

const PROJECT = path.join(tempDir, 'proj');
const TARGET = path.join(PROJECT, '.rig-worktrees', 'team', 'seat');
const BRANCH = 'rig/team/seat';
const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' });
const fail = (stderr) => ({ ok: false, stdout: '', stderr });

/**
 * Runs the generator against `respond(step, log)`, which returns each step's result. Returns the
 * generator's final value and the list of steps it yielded.
 */
function drive(respond) {
  const gen = seatWorktreeSteps(PROJECT, TARGET, BRANCH);
  const log = [];
  let step = gen.next();
  while (!step.done) {
    log.push(step.value);
    step = gen.next(respond(step.value, log));
  }
  return { value: step.value, log };
}

const isAdd = (s) => Array.isArray(s) && s[0] === 'worktree' && s[1] === 'add';
const isBranchLookup = (s) => Array.isArray(s) && s[0] === 'rev-parse' && String(s[3]).startsWith('refs/heads/');

test('B16 worktree: a first add that fails and leaves the folder behind is retried after cleanup and succeeds', () => {
  let adds = 0;
  const { value, log } = drive((s) => {
    if (isBranchLookup(s)) return fail(''); // branch does not exist yet
    if (isAdd(s)) {
      adds += 1;
      return adds === 1 ? fail('fatal: unable to create file: Permission denied') : ok();
    }
    return ok();
  });
  assert.deepEqual(value, { dir: TARGET, error: '' });
  assert.equal(adds, 2);
  // Between the two adds: remove the half-made folder, prune, pause.
  const firstAdd = log.findIndex(isAdd);
  const secondAdd = log.findIndex((s, i) => i > firstAdd && isAdd(s));
  const between = log.slice(firstAdd + 1, secondAdd);
  assert.deepEqual(between.filter((s) => !isBranchLookup(s)), [
    { rm: TARGET },
    ['worktree', 'prune'],
    { sleep: WORKTREE_RETRY_DELAY_MS },
  ]);
  assert.equal(WORKTREE_RETRY_DELAY_MS, 250);
});

test('B16 worktree: three failing attempts give the failure result with the last error', () => {
  let adds = 0;
  const { value, log } = drive((s) => {
    if (isBranchLookup(s)) return fail('');
    if (isAdd(s)) {
      adds += 1;
      return fail(`\nfatal: attempt ${adds} failed\nmore text`);
    }
    if (Array.isArray(s) && s[0] === 'rev-parse' && s[2] === '--quiet' && s[3] === 'HEAD') return ok(); // has commits
    return ok();
  });
  assert.equal(WORKTREE_ADD_ATTEMPTS, 3);
  assert.equal(adds, 3);
  assert.equal(value.dir, '');
  assert.match(value.error, /^worktree unavailable: fatal: attempt 3 failed$/);
  // Cleanup runs before each retry only: twice, never after the last attempt.
  assert.equal(log.filter((s) => s.rm).length, 2);
  assert.equal(log.filter((s) => s.sleep !== undefined).length, 2);
});

test('B16 worktree: a retry never resets an existing seat branch', () => {
  let adds = 0;
  const { value, log } = drive((s) => {
    if (isBranchLookup(s)) return ok(); // the seat branch exists, with earlier work
    if (isAdd(s)) {
      adds += 1;
      return adds < 3 ? fail('fatal: transient') : ok();
    }
    return ok();
  });
  assert.deepEqual(value, { dir: TARGET, error: '' });
  const addSteps = log.filter(isAdd);
  assert.equal(addSteps.length, 3);
  for (const a of addSteps) {
    assert.deepEqual(a, ['worktree', 'add', TARGET, BRANCH]);
  }
  const flat = log.flatMap((s) => (Array.isArray(s) ? s : []));
  assert.ok(!flat.includes('-B'), 'no -B');
  assert.ok(!flat.includes('-b'), 'no -b for an existing branch');
  assert.ok(!log.some((s) => Array.isArray(s) && s[0] === 'branch'), 'no branch command');
  assert.ok(!log.some((s) => Array.isArray(s) && s[0] === 'update-ref'), 'no update-ref');
});
