import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b1-worktree-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b1-worktree-token-0123456789';

const { prepareTeamWorkspaces, prepareTeamWorkspacesAsync, cleanupSeatWorktree } = await import(
  '../src/server/workspace.mjs'
);
const { db } = await import('../src/server/db.mjs');

test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function git(cwd, args) {
  const resolved = path.resolve(cwd);
  assert.ok(
    resolved.toLowerCase().startsWith(path.resolve(tempDir).toLowerCase() + path.sep),
    `refusing to run git outside the test temp dir: ${resolved}`
  );
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Tester', '-c', 'commit.gpgsign=false', ...args],
    { cwd: resolved, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function makeRepo(name, { withCommit = true } = {}) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  if (withCommit) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'init']);
  }
  return dir;
}

function teamFor(teamId, projectPath) {
  return { id: teamId, name: 'Squad', project_path: projectPath, use_worktrees: true };
}

function seatsFor(teamId) {
  return [
    { id: `${teamId}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
    { id: `${teamId}-w1`, name: 'Worker', role: 'Dev', cli: 'claude', is_lead: false },
  ];
}

const variants = [
  ['sync', async (team, seats) => prepareTeamWorkspaces(team, seats)],
  ['async', async (team, seats) => prepareTeamWorkspacesAsync(team, seats)],
];

for (const [label, prep] of variants) {
  test(`existing branch with an extra commit keeps that commit after re-prep (${label})`, async () => {
    const teamId = `team-keep-${label}`;
    const repo = makeRepo(`repo-keep-${label}`);
    const team = teamFor(teamId, repo);
    const seats = seatsFor(teamId);
    const worker = seats[1];
    const branch = `rig/${teamId}/${worker.id}`;

    const first = await prep(team, seats);
    const wt = first.find((r) => r.seat_id === worker.id).worktree_path;
    assert.equal(path.resolve(wt), path.resolve(repo, '.rig-worktrees', teamId, worker.id));

    fs.writeFileSync(path.join(wt, 'work.txt'), 'worker output\n', 'utf8');
    git(wt, ['add', 'work.txt']);
    git(wt, ['commit', '-q', '-m', 'worker commit']);
    const workerSha = git(wt, ['rev-parse', 'HEAD']);

    // Worktree goes away (seat reset / project path change), the branch stays.
    assert.equal(cleanupSeatWorktree(repo, wt), true);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(git(repo, ['rev-parse', branch]), workerSha);

    const second = await prep(team, seats);
    const wt2 = second.find((r) => r.seat_id === worker.id);
    assert.equal(path.resolve(wt2.worktree_path), path.resolve(wt));
    assert.ok(!wt2.error, `unexpected error: ${wt2.error}`);
    assert.equal(git(repo, ['rev-parse', branch]), workerSha, 'branch must not be reset');
    assert.equal(git(wt2.worktree_path, ['rev-parse', 'HEAD']), workerSha);
    // core.autocrlf may rewrite line endings on checkout; compare content only.
    assert.equal(fs.readFileSync(path.join(wt2.worktree_path, 'work.txt'), 'utf8').trim(), 'worker output');
    assert.ok(fs.existsSync(wt2.constitution_path));
    assert.ok(fs.existsSync(wt2.mcp_config_path));
  });

  test(`registered worktree deleted by hand: re-prep prunes once, retries and keeps the branch (${label})`, async () => {
    const teamId = `team-stale-${label}`;
    const repo = makeRepo(`repo-stale-${label}`);
    const team = teamFor(teamId, repo);
    const seats = seatsFor(teamId);
    const worker = seats[1];
    const branch = `rig/${teamId}/${worker.id}`;

    const first = await prep(team, seats);
    const wt = first.find((r) => r.seat_id === worker.id).worktree_path;
    fs.writeFileSync(path.join(wt, 'work.txt'), 'worker output\n', 'utf8');
    git(wt, ['add', 'work.txt']);
    git(wt, ['commit', '-q', '-m', 'worker commit']);
    const workerSha = git(wt, ['rev-parse', 'HEAD']);

    // Deleted by hand: git still has the registration (and the branch is "checked out" there).
    fs.rmSync(wt, { recursive: true, force: true });
    assert.equal(fs.existsSync(wt), false);
    assert.match(git(repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/'), new RegExp(`${teamId}/${worker.id}`));

    const second = await prep(team, seats);
    const w = second.find((r) => r.seat_id === worker.id);
    assert.ok(!w.error, `unexpected error: ${w.error}`);
    assert.equal(path.resolve(w.worktree_path), path.resolve(wt));
    assert.ok(fs.existsSync(path.join(w.worktree_path, 'work.txt')), 'worktree checked out again');
    assert.equal(git(repo, ['rev-parse', branch]), workerSha, 'branch keeps its commits');
    assert.equal(git(w.worktree_path, ['rev-parse', 'HEAD']), workerSha);
  });

  test(`branch checked out elsewhere: no seat gets projectPath (${label})`, async () => {
    const teamId = `team-busy-${label}`;
    const repo = makeRepo(`repo-busy-${label}`);
    const team = teamFor(teamId, repo);
    const seats = seatsFor(teamId);
    const worker = seats[1];
    const branch = `rig/${teamId}/${worker.id}`;

    // The seat branch is already checked out in another worktree outside .rig-worktrees.
    const elsewhere = path.join(tempDir, `elsewhere-${label}`);
    git(repo, ['worktree', 'add', '-q', '-b', branch, elsewhere]);

    const results = await prep(team, seats);
    const w = results.find((r) => r.seat_id === worker.id);
    assert.equal(w.worktree_path, '');
    assert.match(String(w.error || ''), /worktree unavailable/);
    for (const r of results.filter((x) => x.seat_id !== seats[0].id)) {
      assert.notEqual(path.resolve(r.worktree_path || '.'), path.resolve(repo));
    }
    // Nothing for the worker was written into the user's real tree.
    assert.equal(fs.existsSync(path.join(repo, '.rig-seats', teamId, worker.id)), false);
    // The lead still works in the project directory.
    const lead = results.find((r) => r.seat_id === seats[0].id);
    assert.equal(path.resolve(lead.worktree_path), path.resolve(repo));
    assert.ok(!lead.error);
  });

  test(`repo without commits still gives the worker a usable directory (${label})`, async () => {
    const teamId = `team-empty-${label}`;
    const repo = makeRepo(`repo-empty-${label}`, { withCommit: false });
    const team = teamFor(teamId, repo);
    const seats = seatsFor(teamId);
    const results = await prep(team, seats);
    const w = results.find((r) => r.seat_id === seats[1].id);
    // Older git cannot add a worktree on an unborn HEAD, so the seat falls back to the project
    // directory (the only allowed fallback); newer git creates an orphan worktree.
    const allowed = [path.resolve(repo), path.resolve(repo, '.rig-worktrees', teamId, seats[1].id)];
    assert.ok(allowed.includes(path.resolve(w.worktree_path)), `unexpected dir ${w.worktree_path}`);
    assert.ok(!w.error);
    assert.ok(fs.existsSync(w.mcp_config_path));
  });
}
