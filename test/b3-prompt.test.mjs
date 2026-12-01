import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Git must only ever act on the throw-away repositories below, never on an enclosing repo.
for (const key of Object.keys(process.env)) {
  if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|PREFIX)$/i.test(key)) {
    delete process.env[key];
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b3-prompt-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'test.sqlite');
process.env.RIG_BUS_TOKEN = 'b3-prompt-token-0123456789';

const {
  resolveSeatSystemPrompt,
  buildSeatConstitution,
  prepareTeamWorkspaces,
  prepareTeamWorkspacesAsync,
  cleanupSeatWorktree,
  cleanupSeatWorktreeAsync,
  getProjectRepoKind,
  getProjectRepoKindAsync,
  repoHasCommitsAsync,
  PROJECT_INSIDE_OTHER_REPO,
} = await import('../src/server/workspace.mjs');
const { MAX_SUBAGENT_DEPTH } = await import('../src/server/runtime.mjs');
const { DEFAULT_TEAM_TEMPLATES } = await import('../src/server/default-teams.mjs');
const { db } = await import('../src/server/db.mjs');

test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const NOT_SPECIFIED = '(not specified — infer from the repository)';
const FORMER_PLACEHOLDERS = [
  'DOTNET_VERSION',
  'ARCHITECTURE_STYLE',
  'FRONTEND_STACK',
  'HOSTING_TARGET',
  'APP_TYPES',
  'DATA_ACCESS',
  'DI_CONTAINER',
  'CLIENT_LIBS',
  'TEST_FRAMEWORK',
];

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

function makeRepo(name) {
  const dir = path.join(tempDir, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function seatsFor(teamId) {
  return [
    { id: `${teamId}-lead`, name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true },
    { id: `${teamId}-w1`, name: 'Worker', role: 'Dev', cli: 'claude', is_lead: false },
  ];
}

function orchestratorMaxDepth() {
  return MAX_SUBAGENT_DEPTH;
}

test('MAX_SUBAGENT_DEPTH has one definition (runtime.mjs); orchestrator and workspace do not redefine it', () => {
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server');
  for (const f of fs.readdirSync(srcDir).filter((n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(path.join(srcDir, f), 'utf8');
    const defs = src.match(/export const (MAX_SUBAGENT_DEPTH|SUBAGENT_DEPTH_LIMIT)\b/g) || [];
    assert.equal(defs.length, f === 'runtime.mjs' ? 1 : 0, `${f} defines a depth constant`);
  }
  assert.equal(MAX_SUBAGENT_DEPTH, 3);
});

test('every seeded system prompt resolves to text without {{ placeholders', () => {
  const projectPath = path.join(tempDir, 'plain-project');
  fs.mkdirSync(projectPath, { recursive: true });
  let seatCount = 0;
  for (const tpl of DEFAULT_TEAM_TEMPLATES) {
    const team = { id: tpl.id, name: tpl.name, project_path: projectPath, use_worktrees: true };
    for (const seat of tpl.seats) {
      const resolved = resolveSeatSystemPrompt(seat, team, tpl.seats);
      assert.ok(resolved.length > 0, `${seat.id} resolved to an empty prompt`);
      assert.equal(resolved.includes('{{'), false, `${seat.id} still has a placeholder`);
      assert.equal(resolved.includes('}}'), false, `${seat.id} still has a placeholder end`);
      const constitution = buildSeatConstitution(team, seat, tpl.seats);
      assert.equal(constitution.includes('{{'), false, `${seat.id} constitution still has a placeholder`);
      seatCount += 1;
    }
  }
  assert.equal(seatCount, 12);
});

test('the nine former placeholders become the "not specified" text', () => {
  const raw = DEFAULT_TEAM_TEMPLATES.flatMap((tpl) => tpl.seats.map((s) => s.system_prompt)).join('\n');
  for (const name of FORMER_PLACEHOLDERS) {
    assert.ok(raw.includes(`{{${name}}}`), `template no longer uses {{${name}}}`);
  }
  const seat = {
    id: 'seat-x',
    name: 'X',
    role: 'r',
    cli: 'claude',
    system_prompt: FORMER_PLACEHOLDERS.map((n) => `${n}=<{{${n}}}>`).join('\n'),
  };
  const resolved = resolveSeatSystemPrompt(seat, { id: 't', project_path: '' }, [seat]);
  for (const name of FORMER_PLACEHOLDERS) {
    assert.ok(resolved.includes(`${name}=<${NOT_SPECIFIED}>`), `${name} was not replaced: ${resolved}`);
  }
  // Lower-case or malformed braces are not placeholders and stay.
  const other = resolveSeatSystemPrompt(
    { ...seat, system_prompt: 'keep {{lower}} and {{ SPACED }}' },
    { id: 't', project_path: '' },
    [seat]
  );
  assert.equal(other, 'keep {{lower}} and {{ SPACED }}');
});

test('the shared protocol states the real sub-agent depth rule', () => {
  const seat = DEFAULT_TEAM_TEMPLATES[0].seats[1];
  const resolved = resolveSeatSystemPrompt(seat, { id: 't', project_path: '' }, [seat]);
  assert.equal(/do not spawn further agents/i.test(resolved), false);
  assert.ok(resolved.includes(`depth ${orchestratorMaxDepth()}`), resolved.slice(0, 2500));
});

function spawnFixture(flag) {
  const team = { id: 'team-spawn', name: 'Spawn Squad', project_path: '', use_worktrees: false };
  const lead = { id: 'seat-lead', name: 'Lead', role: 'Lead', cli: 'claude', is_lead: true, can_spawn_subagents: flag };
  const worker = { id: 'seat-w', name: 'Worker', role: 'Dev', cli: 'codex', is_lead: false, can_spawn_subagents: flag };
  const child = {
    id: 'seat-child',
    name: 'Child',
    role: 'Helper',
    cli: 'claude',
    is_ephemeral: true,
    parent_seat_id: 'seat-lead',
    depth: 2,
    can_spawn_subagents: flag,
  };
  return { team, seats: [lead, worker, child], lead, worker, child };
}

for (const flag of [false, 0]) {
  test(`a seat with can_spawn_subagents ${JSON.stringify(flag)} gets no spawn instructions`, () => {
    const { team, seats, lead, worker, child } = spawnFixture(flag);
    for (const seat of [lead, worker, child]) {
      const text = buildSeatConstitution(team, seat, seats);
      assert.equal(text.includes('spawn-subagent'), false, `${seat.id} still has spawn instructions`);
      assert.equal(/Spawn a Focused|spawn a focused/.test(text), false, `${seat.id} still has a spawn heading`);
    }
  });
}

for (const flag of [true, 1, undefined]) {
  test(`a seat with can_spawn_subagents ${JSON.stringify(flag)} gets spawn instructions with the real depth`, () => {
    const max = orchestratorMaxDepth();
    const { team, seats, lead, worker, child } = spawnFixture(flag);
    for (const seat of [lead, worker]) {
      const text = buildSeatConstitution(team, seat, seats);
      assert.ok(text.includes('spawn-subagent'), `${seat.id} has no spawn instructions`);
      assert.ok(text.includes(`depth ${max}`), `${seat.id} does not name depth ${max}`);
    }
    const childText = buildSeatConstitution(team, child, seats);
    assert.ok(childText.includes('spawn-subagent'));
    assert.ok(childText.includes(`/${max}`));
    // A sub-agent at the limit cannot spawn further.
    const deepest = { ...child, id: 'seat-deep', depth: max };
    assert.equal(buildSeatConstitution(team, deepest, [...seats, deepest]).includes('spawn-subagent'), false);
  });
}

test('an ephemeral seat prompt is resolved too', () => {
  const { team, seats, child } = spawnFixture(true);
  const withPrompt = { ...child, system_prompt: 'Stack: {{FRONTEND_STACK}}' };
  const text = buildSeatConstitution(team, withPrompt, seats);
  assert.ok(text.includes(`Stack: ${NOT_SPECIFIED}`));
});

// ---- rig-bus path in worker / sub-agent constitutions -------------------------------------

const BUS_BIN = path
  .resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'rig-bus.mjs')
  .replace(/\\/g, '/');
const AFTER_TURN =
  'A `<rig-action>` block is executed by the orchestrator after your turn ends. To ask a question, put the block in your final message and end your turn; do not wait inside the turn. The answer arrives as a new message that starts your next turn. A `<rig-action>` block always works, in every CLI and permission mode.';
const FALLBACK =
  "The helper's full path is the one shown above; never search the disk for it. If the helper prints an error, send the same request as a `<rig-action>` block in your final message instead. Never report a request as failed because the helper failed.";
const count = (text, needle) => text.split(needle).length - 1;
const withCli = (base, cli, id) => ({ ...base, id, cli });

function assertNoBusHelper(text) {
  assert.equal(/rig-bus/i.test(text), false, 'no rig-bus text');
  assert.equal(text.includes(BUS_BIN), false);
  assert.equal(text.includes('Method 2'), false);
  assert.equal(text.includes(FALLBACK), false);
}

test('worker constitution (codex): no rig-bus helper, says the action runs after the turn ends and always works', () => {
  const { team, seats, worker } = spawnFixture(true);
  const text = buildSeatConstitution(team, worker, seats);
  assertNoBusHelper(text);
  assert.equal(count(text, AFTER_TURN), 1);
  assert.ok(text.includes('Use inline `<rig-action>` JSON blocks:'));
  assert.ok(text.includes('<rig-action>\n{"command":"ask-manager"'));
  assert.ok(text.includes('<rig-action>\n{"command":"submit-report"'));
  assert.ok(text.indexOf('Use inline') < text.indexOf(AFTER_TURN));
});

test('worker constitution (claude): keeps the MCP tools, gives the rig-bus path and the fallback sentence', () => {
  const { team, seats, worker } = spawnFixture(true);
  const claudeWorker = withCli(worker, 'claude', 'seat-cw');
  const text = buildSeatConstitution(team, claudeWorker, [...seats, claudeWorker]);
  assert.ok(text.includes('MCP tools (`ask_manager`, `submit_report`, `ask_user`)'));
  assert.ok(text.includes('### Method 2: Invoke the `rig-bus` CLI helper or MCP tool\n'));
  assert.ok(text.includes(`node "${BUS_BIN}" ask-manager '{"task_id":"ACTIVE_TASK_ID"`));
  assert.ok(text.includes(`node "${BUS_BIN}" submit-report `));
  assert.ok(text.includes('the `rig-bus` CLI helper shown below'));
  assert.equal(text.includes('`rig-bus.mjs`'), false);
  assert.equal(count(text, FALLBACK), 1);
  assert.equal(count(text, AFTER_TURN), 1);
  // Placement: after both examples, before the optional spawn section.
  assert.ok(text.indexOf('"command":"submit-report"') < text.indexOf('### Method 2'));
  assert.ok(text.indexOf('### Method 2') < text.indexOf('spawn-subagent'));
});

test('worker constitution (agy): gives the rig-bus path and the fallback sentence', () => {
  const { team, seats, worker } = spawnFixture(true);
  const agyWorker = withCli(worker, 'agy', 'seat-aw');
  const text = buildSeatConstitution(team, agyWorker, [...seats, agyWorker]);
  assert.ok(text.includes('### Method 2: Invoke the `rig-bus` CLI helper\n'));
  assert.ok(text.includes(`node "${BUS_BIN}" ask-manager `));
  assert.ok(text.includes(`node "${BUS_BIN}" submit-report `));
  assert.equal(count(text, FALLBACK), 1);
  assert.equal(count(text, AFTER_TURN), 1);
});

test('ephemeral sub-agent constitution (codex): no rig-bus helper; (agy): path and fallback sentence', () => {
  const { team, seats, child } = spawnFixture(true);
  const codexChild = withCli(child, 'codex', 'seat-cc');
  const codexText = buildSeatConstitution(team, codexChild, [...seats, codexChild]);
  assertNoBusHelper(codexText);
  assert.equal(count(codexText, AFTER_TURN), 1);

  const agyChild = withCli(child, 'agy', 'seat-ac');
  const text = buildSeatConstitution(team, agyChild, [...seats, agyChild]);
  assert.ok(text.includes('### Method 2: Invoke the `rig-bus` CLI helper\n'));
  assert.ok(text.includes(`node "${BUS_BIN}" ask-manager `));
  assert.ok(text.includes(`node "${BUS_BIN}" submit-report `));
  assert.equal(count(text, FALLBACK), 1);
  assert.equal(count(text, AFTER_TURN), 1);
  assert.ok(text.indexOf(AFTER_TURN) < text.indexOf('<rig-action>\n{"command":"submit-report"'));

  // No shell CLI (ollama): no CLI section, but the turn-end rule stays.
  const ollamaChild = withCli(child, 'ollama', 'seat-oc');
  const plain = buildSeatConstitution(team, ollamaChild, [...seats, ollamaChild]);
  assertNoBusHelper(plain);
  assert.equal(count(plain, AFTER_TURN), 1);
});

test('lead constitution (codex): no rig-bus helper; (claude): Method 2 block once, with the fallback sentence', () => {
  const { team, seats, lead } = spawnFixture(true);
  const claudeText = buildSeatConstitution(team, lead, seats);
  assert.equal(count(claudeText, '### Method 2: Invoke the `rig-bus` CLI helper or MCP tool'), 1);
  assert.equal(count(claudeText, `node "${BUS_BIN}" assign-task`), 1);
  assert.equal(count(claudeText, FALLBACK), 1);
  assert.equal(claudeText.includes(AFTER_TURN), false);

  const codexLead = withCli(lead, 'codex', 'seat-codex-lead');
  const codexText = buildSeatConstitution(team, codexLead, [codexLead, ...seats.slice(1)]);
  assertNoBusHelper(codexText);
  assert.ok(codexText.includes('Use inline `<rig-action>` JSON blocks:'));
  assert.ok(codexText.includes('"command":"assign-task"'));
});

// ---- Nested repository guard -------------------------------------------------------------

const variants = [
  ['sync', async (team, seats) => prepareTeamWorkspaces(team, seats)],
  ['async', async (team, seats) => prepareTeamWorkspacesAsync(team, seats)],
];

for (const [label, prep] of variants) {
  test(`a project inside another repository gets no worktree and no branch in the outer repo (${label})`, async () => {
    const outer = makeRepo(`outer-${label}`);
    const excludePath = path.join(outer, '.git', 'info', 'exclude');
    const excludeBefore = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : null;
    const project = path.join(outer, 'demo', 'project');
    fs.mkdirSync(project, { recursive: true });

    const teamId = `team-nested-${label}`;
    const seats = seatsFor(teamId);
    const team = { id: teamId, name: 'Squad', project_path: project, use_worktrees: true };
    const results = await prep(team, seats);

    assert.equal(git(outer, ['branch', '--list', 'rig/*']), '');
    assert.equal(git(outer, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);
    assert.equal(fs.existsSync(path.join(project, '.rig-worktrees')), false);
    const excludeAfter = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : null;
    assert.equal(excludeAfter, excludeBefore);

    const lead = results.find((r) => r.seat_id === seats[0].id);
    const worker = results.find((r) => r.seat_id === seats[1].id);
    assert.equal(path.resolve(lead.worktree_path), path.resolve(project));
    assert.equal(lead.error, '');
    assert.ok(fs.existsSync(lead.constitution_path));
    assert.equal(worker.worktree_path, '');
    assert.equal(worker.error, PROJECT_INSIDE_OTHER_REPO);

    // Without worktrees the worker runs in the project path like the lead.
    const plain = await prep({ ...team, id: `${teamId}-plain`, use_worktrees: false }, seatsFor(`${teamId}-plain`));
    for (const r of plain) {
      assert.equal(path.resolve(r.worktree_path), path.resolve(project));
      assert.equal(r.error, '');
    }
    assert.equal(git(outer, ['branch', '--list', 'rig/*']), '');
  });

  test(`an own repository opened with different letter case still gets a worktree (${label})`, async () => {
    const repo = makeRepo(`own-${label}`);
    const teamId = `team-own-${label}`;
    const seats = seatsFor(teamId);
    const casePath = process.platform === 'win32' ? repo.toUpperCase() : repo;
    const results = await prep({ id: teamId, name: 'Squad', project_path: casePath, use_worktrees: true }, seats);
    const worker = results.find((r) => r.seat_id === seats[1].id);
    assert.equal(worker.error, '');
    assert.equal(
      path.resolve(worker.worktree_path).toLowerCase(),
      path.resolve(repo, '.rig-worktrees', teamId, seats[1].id).toLowerCase()
    );
    assert.ok(git(repo, ['branch', '--list', 'rig/*']).includes(`rig/${teamId}/${seats[1].id}`));
  });
}

test('getProjectRepoKind tells own, nested and none apart (sync and async)', async () => {
  const repo = makeRepo('kind-repo');
  const nested = path.join(repo, 'sub');
  fs.mkdirSync(nested, { recursive: true });
  const none = path.join(tempDir, 'kind-none');
  fs.mkdirSync(none, { recursive: true });
  for (const [dir, kind] of [
    [repo, 'own'],
    [nested, 'nested'],
    [none, 'none'],
    [path.join(tempDir, 'missing-dir'), 'none'],
  ]) {
    assert.equal(getProjectRepoKind(dir), kind, dir);
    assert.equal(await getProjectRepoKindAsync(dir), kind, dir);
  }
  // A worker must not fall back to a nested project path: treat it like a repo with commits.
  assert.equal(await repoHasCommitsAsync(nested), true);
  assert.equal(await repoHasCommitsAsync(none), false);
});

test('worktree cleanup in a nested project runs no git and removes nothing', async () => {
  const outer = makeRepo('outer-cleanup');
  const project = path.join(outer, 'proj');
  const wt = path.join(project, '.rig-worktrees', 'team-x', 'seat-x');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'keep.txt'), 'x', 'utf8');
  assert.deepEqual(cleanupSeatWorktree(project, wt, { force: false }), {
    removed: false,
    reason: PROJECT_INSIDE_OTHER_REPO,
  });
  assert.equal(cleanupSeatWorktree(project, wt), false);
  assert.deepEqual(await cleanupSeatWorktreeAsync(project, wt, { force: false }), {
    removed: false,
    reason: PROJECT_INSIDE_OTHER_REPO,
  });
  assert.equal(await cleanupSeatWorktreeAsync(project, wt), false);
  assert.ok(fs.existsSync(path.join(wt, 'keep.txt')));
});

test('cleanupSeatWorktreeAsync matches the sync results in an own repository', async () => {
  const repo = makeRepo('async-cleanup');
  const teamId = 'team-acl';
  const seats = seatsFor(teamId);
  const results = await prepareTeamWorkspacesAsync(
    { id: teamId, name: 'Squad', project_path: repo, use_worktrees: true },
    seats
  );
  const wt = results.find((r) => r.seat_id === seats[1].id).worktree_path;
  assert.ok(fs.existsSync(wt));

  // Dirty worktree is kept in safe mode.
  fs.writeFileSync(path.join(wt, 'work.txt'), 'uncommitted\n', 'utf8');
  assert.deepEqual(await cleanupSeatWorktreeAsync(repo, wt, { force: false }), { removed: false, reason: 'dirty' });
  assert.ok(fs.existsSync(path.join(wt, 'work.txt')));

  // Clean worktree is removed in safe mode; the branch stays.
  fs.rmSync(path.join(wt, 'work.txt'));
  assert.deepEqual(await cleanupSeatWorktreeAsync(repo, wt, { force: false }), { removed: true });
  assert.equal(fs.existsSync(wt), false);
  assert.ok(git(repo, ['branch', '--list', `rig/${teamId}/*`]).includes(seats[1].id));

  // Bad path and missing worktree.
  assert.deepEqual(await cleanupSeatWorktreeAsync(repo, path.join(tempDir, 'elsewhere'), { force: false }), {
    removed: false,
    reason: 'invalid_path',
  });
  assert.deepEqual(await cleanupSeatWorktreeAsync(repo, wt, { force: false }), { removed: true });

  // Force mode removes a dirty worktree.
  const again = await prepareTeamWorkspacesAsync(
    { id: teamId, name: 'Squad', project_path: repo, use_worktrees: true },
    seats
  );
  const wt2 = again.find((r) => r.seat_id === seats[1].id).worktree_path;
  fs.writeFileSync(path.join(wt2, 'work.txt'), 'uncommitted\n', 'utf8');
  assert.equal(await cleanupSeatWorktreeAsync(repo, wt2), true);
  assert.equal(fs.existsSync(wt2), false);
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length, 1);
});
