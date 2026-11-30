import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertSafeId } from './security.mjs';
import {
  checkInstalledClisSync,
  checkInstalledClisAsync,
  discoverCliModelsAsync,
  launchCliActionInTerminal,
} from './cli-runner.mjs';
import { getServerUrl } from './runtime.mjs';

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const RIG_BUS_BIN = path.join(ROOT_DIR, 'bin', 'rig-bus.mjs').replace(/\\/g, '/');
const MCP_SERVER_BIN = path.join(ROOT_DIR, 'src', 'mcp', 'team-bus-mcp.mjs').replace(/\\/g, '/');

export function checkInstalledClis(appConfig = null) {
  return checkInstalledClisSync(appConfig);
}

export { checkInstalledClisAsync, discoverCliModelsAsync, launchCliActionInTerminal };

/**
 * Returns path.resolve(target) when it lies strictly inside path.resolve(base); throws otherwise
 * (the base itself, a sibling, a `..` escape or another drive). Used before every write under
 * `.rig-seats` / `.rig-worktrees`.
 */
export function assertInside(base, target) {
  const resolvedBase = path.resolve(String(base ?? ''));
  const resolvedTarget = path.resolve(String(target ?? ''));
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace: ${resolvedTarget} is not inside ${resolvedBase}`);
  }
  return resolvedTarget;
}

/**
 * Writes `<seatMetaDir>/mcp.json`. `token` is the per-turn seat token (`rst_…`) written by
 * runSeatTurn; workspace prep passes none, so the file it writes holds an empty token.
 */
export function writeSeatMcpConfig(seatMetaDir, { teamId, seatId, projectId = '', token = '' }) {
  fs.mkdirSync(seatMetaDir, { recursive: true });
  const mcpConfig = {
    mcpServers: {
      'team-bus': {
        command: 'node',
        args: [MCP_SERVER_BIN],
        env: {
          RIG_SERVER_URL: getServerUrl(),
          RIG_TEAM_ID: teamId,
          RIG_SEAT_ID: seatId,
          RIG_PROJECT_ID: projectId || '',
          RIG_BUS_TOKEN: token || '',
        },
      },
    },
  };
  const mcpConfigPath = assertInside(seatMetaDir, path.join(seatMetaDir, 'mcp.json'));
  fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
  return { mcpConfig, mcpConfigPath };
}

export async function ensureGitExcludeAsync(projectPath) {
  try {
    const resolvedProj = path.resolve(projectPath);
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-common-dir'], {
      cwd: resolvedProj,
      encoding: 'utf8',
      windowsHide: true,
    });
    const commonDirRaw = String(stdout || '').trim();
    if (!commonDirRaw) return false;
    const gitCommonDir = path.isAbsolute(commonDirRaw)
      ? commonDirRaw
      : path.resolve(resolvedProj, commonDirRaw);
    const infoDir = path.join(gitCommonDir, 'info');
    await fs.promises.mkdir(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, 'exclude');

    let content = '';
    try {
      content = await fs.promises.readFile(excludePath, 'utf8');
    } catch {}
    const existingLines = new Set(
      content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    );
    const needed = ['.rig-worktrees/', '.rig-seats/'].filter(
      (entry) => !existingLines.has(entry)
    );
    if (needed.length > 0) {
      const prefix = content && !content.endsWith('\n') ? '\n' : '';
      await fs.promises.appendFile(excludePath, `${prefix}${needed.join('\n')}\n`, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

export function ensureGitExclude(projectPath) {
  try {
    const resolvedProj = path.resolve(projectPath);
    const commonDirRaw = execFileSync(
      'git',
      ['rev-parse', '--git-common-dir'],
      {
        cwd: resolvedProj,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
    if (!commonDirRaw) return false;
    const gitCommonDir = path.isAbsolute(commonDirRaw)
      ? commonDirRaw
      : path.resolve(resolvedProj, commonDirRaw);
    const infoDir = path.join(gitCommonDir, 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, 'exclude');

    let content = '';
    if (fs.existsSync(excludePath)) {
      content = fs.readFileSync(excludePath, 'utf8');
    }
    const existingLines = new Set(
      content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    );
    const needed = ['.rig-worktrees/', '.rig-seats/'].filter(
      (entry) => !existingLines.has(entry)
    );
    if (needed.length > 0) {
      const prefix = content && !content.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}${needed.join('\n')}\n`, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the worktree has uncommitted changes (modified, staged or untracked files). The rig's
 * own `.rig-seats` files never count. Throws when git cannot read the status.
 */
function worktreeIsDirty(worktreePath) {
  const out = execFileSync(
    'git',
    ['status', '--porcelain', '--untracked-files=normal', '--', '.', ':(exclude).rig-seats'],
    { cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );
  return String(out || '').trim() !== '';
}

/**
 * Removes a seat worktree (the seat branch stays).
 * - Default (`force: true`): `git worktree remove --force`, falling back to deleting the directory;
 *   returns true, or false on a bad path.
 * - `force: false`: never deletes uncommitted work. Returns `{ removed: true }`, or
 *   `{ removed: false, reason }` with reason `'dirty'` (uncommitted changes),
 *   `'status_failed'` (git could not read the worktree) or `'remove_failed'`.
 */
export function cleanupSeatWorktree(projectPath, worktreePath, { force = true } = {}) {
  if (!force) return cleanupSeatWorktreeSafe(projectPath, worktreePath);
  try {
    if (!projectPath || !worktreePath) return false;
    const resolvedWt = assertInside(path.resolve(projectPath, '.rig-worktrees'), worktreePath);
    if (fs.existsSync(resolvedWt)) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', resolvedWt], {
          cwd: path.resolve(projectPath),
          stdio: 'pipe',
          windowsHide: true,
        });
      } catch {
        fs.rmSync(resolvedWt, { recursive: true, force: true });
      }
    }
    pruneWorktrees(projectPath);
    return true;
  } catch {
    return false;
  }
}

function pruneWorktrees(projectPath) {
  try {
    execFileSync('git', ['worktree', 'prune'], {
      cwd: path.resolve(projectPath),
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {}
}

function cleanupSeatWorktreeSafe(projectPath, worktreePath) {
  if (!projectPath || !worktreePath) return { removed: false, reason: 'invalid_path' };
  let resolvedWt;
  try {
    resolvedWt = assertInside(path.resolve(projectPath, '.rig-worktrees'), worktreePath);
  } catch {
    return { removed: false, reason: 'invalid_path' };
  }
  if (!fs.existsSync(resolvedWt)) {
    pruneWorktrees(projectPath);
    return { removed: true };
  }
  let dirty;
  try {
    dirty = worktreeIsDirty(resolvedWt);
  } catch {
    return { removed: false, reason: 'status_failed' };
  }
  if (dirty) return { removed: false, reason: 'dirty' };
  try {
    // The rig's seat files are regenerated by every prep and turn; drop them so an unexcluded
    // `.rig-seats` cannot block the removal. No --force: git itself refuses if real work appeared
    // since the status check.
    fs.rmSync(path.join(resolvedWt, '.rig-seats'), { recursive: true, force: true });
    execFileSync('git', ['worktree', 'remove', resolvedWt], {
      cwd: path.resolve(projectPath),
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch {
    return { removed: false, reason: 'remove_failed' };
  }
  pruneWorktrees(projectPath);
  return { removed: true };
}

function detectMainBranch(projectPath) {
  if (!projectPath || !fs.existsSync(projectPath)) return 'main';
  try {
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: projectPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return branch || 'main';
  } catch {
    return 'main';
  }
}

function resolveSeatSystemPrompt(seat, team, persistentSeats) {
  const raw = String(seat?.system_prompt || '');
  if (!raw) return '';
  const rosterSummary = (persistentSeats || [])
    .map((s) => `${s.name} (${s.cli}/${s.model || 'default'} — ${s.role})`)
    .join('; ');
  const repoPath = team?.project_path ? String(team.project_path) : '(unassigned)';
  const mainBranch = detectMainBranch(team?.project_path);
  return raw
    .replaceAll('{{TEAM_ROSTER}}', rosterSummary || '(empty)')
    .replaceAll('{{REPO_PATH}}', repoPath)
    .replaceAll('{{MAIN_BRANCH}}', mainBranch);
}

function exampleSubagentModelForSeat(seat) {
  const cli = String(seat?.cli || 'agy').toLowerCase();
  if (cli === 'agy') return 'gemini-4-hydrogen-high';
  if (cli === 'codex') return 'gpt-6-luna';
  if (cli === 'claude') return seat?.is_lead ? 'claude-sonnet-5-5' : 'claude-haiku-5-5';
  return seat?.model || 'default';
}

/**
 * The note sandboxed modes add to every constitution: there the CLI may block shell, network and
 * MCP, so the parsed <rig-action> blocks are the only bus path that always works. Empty in bypass
 * mode, which keeps the bypass constitution unchanged.
 */
function permissionModeNote(mode) {
  if (mode !== 'workspace' && mode !== 'readonly') return '';
  return `## 🔒 Permission Mode: \`${mode}\`
Your CLI runs in the rig's \`${mode}\` permission mode, so the CLI sandbox may block shell commands, network access or MCP tools. Inline \`<rig-action>\` blocks are the guaranteed way to reach the team bus: the orchestrator reads them from your response and executes them after your turn. Use the \`rig-bus\` CLI helper or MCP tools only as a convenience when they work.

`;
}

/**
 * `options.permissionMode` is the effective mode of the turn ('bypass' | 'workspace' | 'readonly');
 * without it the team's computed `effective_permission_mode` is used.
 */
export function buildSeatConstitution(team, seat, allSeats, { permissionMode = '' } = {}) {
  const modeNote = permissionModeNote(
    String(permissionMode || team?.effective_permission_mode || team?.permission_mode || 'bypass')
  );
  const persistentSeats = (allSeats || []).filter((s) => !s.is_ephemeral);
  const leadSeat = persistentSeats.find((s) => s.is_lead) || persistentSeats[0] || seat;
  const workerSeats = persistentSeats.filter((s) => !s.is_lead);
  const cli = String(seat.cli || 'agy').toLowerCase();
  const supportsMcp = cli === 'claude';
  const supportsShell = ['agy', 'claude', 'codex'].includes(cli);
  const resolvedSystemPrompt = resolveSeatSystemPrompt(seat, team, persistentSeats);
  const exampleSubModel = exampleSubagentModelForSeat(seat);

  if (seat.is_ephemeral) {
    const parentSeat =
      (allSeats || []).find((s) => s.id === seat.parent_seat_id) || leadSeat;
    const canSpawnChild = (Number(seat.depth) || 2) < 3;
    const reportCmd = JSON.stringify({
      command: 'submit-report',
      task_id: 'ACTIVE_TASK_ID',
      summary: 'Detailed findings / changes and verification results...',
      changed_files: [],
    });
    const askCmd = JSON.stringify({
      command: 'ask-manager',
      task_id: 'ACTIVE_TASK_ID',
      question: 'Concise blocker question for parent agent...',
      context: 'What you checked so far...',
    });
    const childCmd = canSpawnChild
      ? `\n**Optional — Delegate a smaller slice to a sub-agent (depth ${(Number(seat.depth) || 2) + 1}/3 max):**\n\`\`\`xml\n<rig-action>\n{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Helper Sub-Agent","role":"Focused helper","title":"Subtask title","description":"Specific instructions..."}\n</rig-action>\n\`\`\`\n`
      : '';

    return `# 🔹 EPHEMERAL SUB-AGENT CONSTITUTION
You are a **temporary focused sub-agent** (depth ${Number(seat.depth) || 2}/3) spawned by **${parentSeat.name}** (\`seat_id: "${parentSeat.id}"\`) for **${team.name}**.
- **Your Seat ID:** \`${seat.id}\`
- **Your Parent Supervisor:** **${parentSeat.name}** (\`${parentSeat.id}\`)
- **Your CLI / Model:** \`${seat.cli}\` (\`${seat.model || 'default'}\`)
- **Workspace:** \`${seat.worktree_path || team.project_path}\`

## ⚠️ Ephemeral Rules
1. Complete your bounded subtask thoroughly and report ONLY to your parent agent **${parentSeat.name}** using \`submit-report\`.
2. Once you submit your report, your temporary sub-agent session closes automatically.
3. If blocked by ambiguity, use \`ask-manager\` to ask your parent agent.${childCmd}
${modeNote}\`\`\`xml
<rig-action>
${reportCmd}
</rig-action>
\`\`\`
If blocked:
\`\`\`xml
<rig-action>
${askCmd}
</rig-action>
\`\`\`
${seat.system_prompt ? `\n## Additional Custom Instructions\n${seat.system_prompt}\n` : ''}`;
  }

  const teamRoster = persistentSeats
    .map((s) => {
      const branchInfo =
        !s.is_lead && team.use_worktrees
          ? `, Branch: \`rig/${team.id}/${s.id}\`, Worktree: \`${s.worktree_path}\``
          : '';
      return `- **${s.name}** (\`seat_id: "${s.id}"\`, CLI: \`${s.cli}\`, Model: \`${s.model || 'default'}\`, Role: ${s.role}${branchInfo}${
        s.is_lead ? ' [TEAM MANAGER / LEAD]' : ''
      })`;
    })
    .join('\n');

  const leadMethodDesc = supportsMcp
    ? 'MCP tools (`assign_task`, `answer_agent`, `escalate_to_user`, `get_team_status`), inline `<rig-action>` JSON blocks, or the `rig-bus.mjs` CLI helper'
    : supportsShell
    ? 'inline `<rig-action>` JSON blocks (fastest & primary) or the `rig-bus.mjs` CLI helper'
    : 'inline `<rig-action>` JSON blocks';

  const workerMethodDesc = supportsMcp
    ? 'inline `<rig-action>` JSON blocks, MCP tools (`ask_manager`, `submit_report`), or `rig-bus.mjs`'
    : supportsShell
    ? 'inline `<rig-action>` JSON blocks or `rig-bus.mjs`'
    : 'inline `<rig-action>` JSON blocks';

  const leadCliSection = supportsShell
    ? `\n### ${supportsMcp ? 'Method 2: Invoke the `rig-bus` CLI helper or MCP tool' : 'Method 2: Invoke the `rig-bus` CLI helper'}\n\`\`\`powershell\nnode "${RIG_BUS_BIN}" assign-task '{"to_seat_id":"${workerSeats[0]?.id || 'worker-id'}","title":"...","description":"..."}'\nnode "${RIG_BUS_BIN}" answer-agent '{"question_id":"...","answer":"..."}'\nnode "${RIG_BUS_BIN}" escalate-user '{"question":"...","options":["Yes","No"]}'\n\`\`\`\n`
    : '';

  if (seat.is_lead) {
    return `# 🧠 TEAM MANAGER (LEAD AGENT) CONSTITUTION
You are the **Team Manager (Engineering Manager / Lead Agent)** for **${team.name}**.
- **Your Seat ID:** \`${seat.id}\`
- **Your Name / Role:** ${seat.name} (${seat.role})
- **Your CLI / Model:** \`${seat.cli}\` (\`${seat.model || 'default'}\`)
- **Project Directory:** \`${team.project_path}\`

## 👥 Persistent Multi-CLI Squad Under Your Command
${teamRoster}

## 📋 Core Management Rules (Strictly Enforced)
1. **Single Point of Contact:** The User (Product Owner) communicates with you. You analyze the goal, break it into well-scoped tasks, and delegate them across your specialist worker seats (\`${workerSeats.map((w) => w.id).join('`, `')}\`) according to their specialties.
2. **Coordinate Instead of Writing Everything Yourself:** Delegate implementation, architecture research, UI components, and QA reviews to the appropriate specialist seats.
3. **Manage Worker Questions:** When a worker seat encounters ambiguity, it will ask you a question via \`ask-manager\`.
   - If the question is **technical/architectural** and can be answered from codebase context, answer the worker directly via **\`answer-agent\`**.
   - If the question requires a **product decision or user preference**, **never guess**; escalate it to the User via **\`escalate-user\`**. Once the User replies, forward the decision to the waiting worker.
4. **Verify & Merge Worker Branches:** When worker seats work in isolated git worktrees (\`rig/${team.id}/<seat_id>\`) and submit completion reports (\`submit-report\`), inspect their diff/branch (\`git diff HEAD..rig/${team.id}/<seat_id>\`), optionally assign a QA review task (including \`"review_of_task_id"\` when reviewing an existing task), and merge verified work into the main project directory before presenting a final summary to the User.

${modeNote}## 🛠️ How to Invoke Orchestration Actions
Use ${leadMethodDesc}:

### Method 1: Emit a \`<rig-action>\` JSON block in your response (Fastest & Most Reliable)
The orchestrator automatically parses and executes \`<rig-action>\` blocks:

**To assign a task to a worker seat:**
\`\`\`xml
<rig-action>
{"command":"assign-task","to_seat_id":"${workerSeats[0]?.id || 'worker-id'}","title":"Task Title","description":"Detailed technical instructions...","acceptance_criteria":"Acceptance criteria..."}
</rig-action>
\`\`\`
*(Optional for QA/Review tasks: include \`"review_of_task_id":"task-xxxx"\` to link the review arc on the graph.)*

**To answer a worker's question:**
\`\`\`xml
<rig-action>
{"command":"answer-agent","question_id":"q-xxxx","answer":"Clear technical answer and instructions..."}
</rig-action>
\`\`\`

**To escalate a question to the User (Product Owner):**
\`\`\`xml
<rig-action>
{"command":"escalate-user","question_id":"q-xxxx","question":"Clear question for the User?","context":"Brief summary of why this decision is needed","options":["Option 1","Option 2"]}
</rig-action>
\`\`\`

**Optional — To spawn a focused ephemeral sub-agent (depth max 3, closed automatically after reporting):**
\`\`\`xml
<rig-action>
{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Focused Researcher","role":"Narrow subtask specialist","model":"${exampleSubModel}","title":"Subtask Title","description":"Detailed subtask instructions..."}
</rig-action>
\`\`\`
${leadCliSection}
${resolvedSystemPrompt ? `\n## Additional Custom Instructions\n${resolvedSystemPrompt}\n` : ''}`;
  }

  // Worker Seat Constitution
  return `# 🛠️ PERSISTENT SQUAD SPECIALIST (WORKER AGENT) CONSTITUTION
You are a specialist agent in the persistent engineering squad for **${team.name}**.
- **Your Seat ID:** \`${seat.id}\`
- **Your Name / Specialty:** ${seat.name} (${seat.role})
- **Your CLI / Model:** \`${seat.cli}\` (\`${seat.model || 'default'}\`)
- **Your Team Manager (Lead):** **${leadSeat.name}** (\`seat_id: "${leadSeat.id}"\`, CLI: \`${leadSeat.cli}\`)

## 👥 Squad Roster
${teamRoster}

## ⚠️ Execution & Reporting Rules (Strictly Enforced)
1. **Report Only to Your Team Manager:** Do not address the User directly. Send all blocker questions and completion reports to your Team Manager **${leadSeat.name}** (\`${leadSeat.id}\`).
2. **Never Guess on Ambiguity — Ask Your Manager:** If a task has missing requirements, ambiguous business rules, or architectural trade-offs, use the **\`ask-manager\`** action and wait for instructions.
3. **Submit a Report When Done:** When you finish your assigned task, report all changes made, modified files, and verification results to your Team Manager using **\`submit-report\`**.

${modeNote}## 🛠️ Communication Format
Use ${workerMethodDesc}:

**1. To Ask Your Team Manager a Question (Blocker / Ambiguity):**
\`\`\`xml
<rig-action>
{"command":"ask-manager","task_id":"ACTIVE_TASK_ID","question":"Clear question for the Team Manager?","context":"Files inspected and ambiguity encountered...","options":["Alternative A","Alternative B"]}
</rig-action>
\`\`\`

**2. To Submit a Task Completion Report to Your Team Manager:**
\`\`\`xml
<rig-action>
{"command":"submit-report","task_id":"ACTIVE_TASK_ID","summary":"Detailed summary of implementation and verification tests...","changed_files":["src/index.ts"]}
</rig-action>
\`\`\`

**3. Optional — To Spawn a Focused Ephemeral Sub-Agent Under You (max depth 3):**
\`\`\`xml
<rig-action>
{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Sub-Agent Helper","role":"Narrow Subtask Helper","model":"${exampleSubModel}","title":"Subtask Title","description":"Focused subtask instructions..."}
</rig-action>
\`\`\`

${resolvedSystemPrompt ? `\n## Additional Custom Instructions\n${resolvedSystemPrompt}\n` : ''}`;
}

export const WORKTREE_UNAVAILABLE = 'worktree unavailable';

/** True when `dirPath` is inside a git repository whose HEAD resolves to a commit. */
export async function repoHasCommitsAsync(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  try {
    await execFileAsync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: dirPath,
      encoding: 'utf8',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Steps that give a worker seat its own git worktree, shared by the sync and async prep paths.
 * Yields git argument lists, receives `{ok, stderr}` for each, returns `{dir, error}`.
 * - The seat branch already exists: check it out as it is. Never reset it (`-B`), it may hold
 *   unmerged work from an earlier run.
 * - Otherwise create the branch from HEAD.
 * - If the add fails in a repo with commits, return no directory: the seat must never silently
 *   work in the user's real tree. Only a repo without commits falls back to projectPath.
 */
function* seatWorktreeSteps(projectPath, targetWt, branchName) {
  function* tryAdd() {
    const branchExists = (yield ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]).ok;
    return yield branchExists
      ? ['worktree', 'add', targetWt, branchName]
      : ['worktree', 'add', '-b', branchName, targetWt];
  }
  let add = yield* tryAdd();
  if (!add.ok && !fs.existsSync(targetWt)) {
    // The directory is gone but git may still hold a stale registration for it (deleted by hand):
    // prune drops only records of missing directories, then retry once.
    yield ['worktree', 'prune'];
    add = yield* tryAdd();
  }
  if (add.ok) return { dir: targetWt, error: '' };
  const hasCommits = (yield ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
  if (!hasCommits) return { dir: projectPath, error: '' };
  const reason =
    String(add.stderr || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || 'git worktree add failed';
  return { dir: '', error: `${WORKTREE_UNAVAILABLE}: ${reason}` };
}

function gitFailure(err) {
  return { ok: false, stderr: String(err?.stderr || err?.message || '') };
}

function runGitStepsSync(steps, cwd) {
  let step = steps.next();
  while (!step.done) {
    let result;
    try {
      execFileSync('git', step.value, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      result = { ok: true, stderr: '' };
    } catch (err) {
      result = gitFailure(err);
    }
    step = steps.next(result);
  }
  return step.value;
}

async function runGitStepsAsync(steps, cwd) {
  let step = steps.next();
  while (!step.done) {
    let result;
    try {
      await execFileAsync('git', step.value, { cwd, encoding: 'utf8', windowsHide: true });
      result = { ok: true, stderr: '' };
    } catch (err) {
      result = gitFailure(err);
    }
    step = steps.next(result);
  }
  return step.value;
}

function seatWorktreeTarget(projectPath, safeTeamId, safeSeatId) {
  const wtRoot = path.join(projectPath, '.rig-worktrees');
  const wtBase = assertInside(wtRoot, path.join(wtRoot, safeTeamId));
  return {
    wtBase,
    targetWt: assertInside(wtBase, path.join(wtBase, safeSeatId)),
    branchName: `rig/${safeTeamId}/${safeSeatId}`,
  };
}

// Writes seat-specific instruction files inside <seatDir>/.rig-seats/<team_id>/<seat_id>
// without touching tracked repository files (CLAUDE.md / AGENTS.md / GEMINI.md / .mcp.json).
function writeSeatFiles(seatDir, team, seat, seats, { safeTeamId, safeSeatId, projectId, permissionMode }) {
  const rigSeatsRoot = path.join(seatDir, '.rig-seats');
  const seatMetaDir = assertInside(rigSeatsRoot, path.join(rigSeatsRoot, safeTeamId, safeSeatId));
  fs.mkdirSync(seatMetaDir, { recursive: true });

  const constitutionPath = assertInside(seatMetaDir, path.join(seatMetaDir, 'CONSTITUTION.md'));
  fs.writeFileSync(constitutionPath, buildSeatConstitution(team, seat, seats, { permissionMode }), 'utf8');

  const { mcpConfigPath } = writeSeatMcpConfig(seatMetaDir, {
    teamId: safeTeamId,
    seatId: safeSeatId,
    projectId,
  });
  return { constitution_path: constitutionPath, mcp_config_path: mcpConfigPath };
}

function seatPrepResult(seat, seatDir, error, files) {
  if (!seatDir) {
    return { seat_id: seat.id, worktree_path: '', constitution_path: '', mcp_config_path: '', error };
  }
  return { seat_id: seat.id, worktree_path: seatDir, ...files, error: '' };
}

/**
 * Prepares every seat's working directory. Each result is
 * `{seat_id, worktree_path, constitution_path, mcp_config_path, error}`; a worker seat whose
 * worktree cannot be created gets `worktree_path: ''` and `error: 'worktree unavailable: …'`.
 */
export function prepareTeamWorkspaces(team, seats, options = {}) {
  const projectPath = path.resolve(team.project_path);
  if (!fs.existsSync(projectPath)) {
    fs.mkdirSync(projectPath, { recursive: true });
  }

  const safeTeamId = assertSafeId(team.id, 'team_id');
  const projectId = options.projectId || '';
  // Prep never writes a bus token (options.token is ignored): each turn writes its own seat token.
  const permissionMode = options.permissionMode || '';

  let isGitRepo = false;
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: projectPath,
      stdio: 'ignore',
      windowsHide: true,
    });
    isGitRepo = true;
  } catch {
    isGitRepo = false;
  }

  if (isGitRepo) {
    ensureGitExclude(projectPath);
  }

  const results = [];
  for (const seat of seats || []) {
    const safeSeatId = assertSafeId(seat.id, 'seat_id');
    let seatDir = projectPath;
    let error = '';

    if (team.use_worktrees && isGitRepo && !seat.is_lead) {
      const { wtBase, targetWt, branchName } = seatWorktreeTarget(projectPath, safeTeamId, safeSeatId);
      if (fs.existsSync(targetWt)) {
        seatDir = targetWt;
      } else {
        fs.mkdirSync(wtBase, { recursive: true });
        ({ dir: seatDir, error } = runGitStepsSync(
          seatWorktreeSteps(projectPath, targetWt, branchName),
          projectPath
        ));
      }
    }

    const files = seatDir
      ? writeSeatFiles(seatDir, team, seat, seats, { safeTeamId, safeSeatId, projectId, permissionMode })
      : null;
    results.push(seatPrepResult(seat, seatDir, error, files));
  }

  return results;
}

export async function prepareTeamWorkspacesAsync(team, seats, options = {}) {
  if (!team?.project_path) return [];
  const projectPath = path.resolve(team.project_path);
  await fs.promises.mkdir(projectPath, { recursive: true });

  const safeTeamId = assertSafeId(team.id, 'team_id');
  const projectId = options.projectId || '';
  // Prep never writes a bus token (options.token is ignored): each turn writes its own seat token.
  const permissionMode = options.permissionMode || '';

  let isGitRepo = false;
  try {
    await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: projectPath,
      encoding: 'utf8',
      windowsHide: true,
    });
    isGitRepo = true;
  } catch {
    isGitRepo = false;
  }

  if (isGitRepo) {
    await ensureGitExcludeAsync(projectPath);
  }

  // `options.onlySeatIds` limits the prep to those seats; `seats` stays the full roster for the
  // seat instruction files.
  const only = Array.isArray(options.onlySeatIds) ? new Set(options.onlySeatIds) : null;
  const targets = only ? (seats || []).filter((s) => only.has(s.id)) : seats || [];

  // Seats are prepared one after another: concurrent `git worktree add` calls in one repository
  // can collide on git's lock files, and a failed add is now a seat error instead of a fallback.
  const results = [];
  for (const seat of targets) {
    const safeSeatId = assertSafeId(seat.id, 'seat_id');
    let seatDir = projectPath;
    let error = '';

    if (team.use_worktrees && isGitRepo && !seat.is_lead) {
      const { wtBase, targetWt, branchName } = seatWorktreeTarget(projectPath, safeTeamId, safeSeatId);
      if (fs.existsSync(targetWt)) {
        seatDir = targetWt;
      } else {
        await fs.promises.mkdir(wtBase, { recursive: true });
        ({ dir: seatDir, error } = await runGitStepsAsync(
          seatWorktreeSteps(projectPath, targetWt, branchName),
          projectPath
        ));
      }
    }

    const files = seatDir
      ? writeSeatFiles(seatDir, team, seat, seats, { safeTeamId, safeSeatId, projectId, permissionMode })
      : null;
    results.push(seatPrepResult(seat, seatDir, error, files));
  }

  return results;
}

export function getGitStatusSummary(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: dirPath,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 30);
  } catch {
    return [];
  }
}

export async function getGitStatusSummaryAsync(dirPath) {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return [];
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: dirPath,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    return String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 30);
  } catch {
    return [];
  }
}

export function listAvailableProjectDirs() {
  const home = os.homedir();
  const roots = [
    path.join(home, 'source', 'repos'),
    path.join(home, 'Projects'),
    path.join(home, 'Desktop'),
  ];
  const dirs = [];

  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    try {
      const entries = fs.readdirSync(r, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && !e.name.startsWith('.')) {
          const full = path.join(r, e.name);
          dirs.push({
            name: e.name,
            path: full,
            is_git: fs.existsSync(path.join(full, '.git')),
          });
        }
      }
    } catch {}
  }

  return dirs;
}

async function checkDriveAccessible(driveRoot, timeoutMs = 250) {
  try {
    await Promise.race([
      fs.promises.access(driveRoot),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), timeoutMs)
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rejects UNC paths (`\\server\share`, `//server/share`, `\\?\…`): opening one makes Windows
 * contact a remote host (and send NTLM credentials). The error carries statusCode 400 for the route.
 */
function assertNotUncPath(p) {
  const raw = String(p ?? '');
  if (/^[\\/]{2}/.test(raw) || /^[\\/]{2}/.test(raw ? path.resolve(raw) : '')) {
    const err = new Error('UNC network paths are not supported.');
    err.statusCode = 400;
    err.code = 'UNC_PATH_REJECTED';
    throw err;
  }
}

export async function browseDirectoryAsync(requestedPath = '') {
  assertNotUncPath(requestedPath);
  const home = os.homedir();
  const defaultPath = fs.existsSync(path.join(home, 'source', 'repos'))
    ? path.join(home, 'source', 'repos')
    : home;

  let currentPath = requestedPath ? path.resolve(requestedPath) : defaultPath;
  try {
    const stat = await fs.promises.stat(currentPath);
    if (!stat.isDirectory()) currentPath = defaultPath;
  } catch {
    currentPath = defaultPath;
  }

  // Detect available drives asynchronously with a 250ms per-drive timeout so offline SMB shares never hang
  let drives = [];
  if (process.platform === 'win32') {
    const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const checks = await Promise.all(
      letters.map(async (letter) => {
        const driveRoot = `${letter}:\\`;
        return (await checkDriveAccessible(driveRoot, 250)) ? driveRoot : null;
      })
    );
    drives = checks.filter(Boolean);
  }

  const shortcuts = [
    { label: '⭐ source\\repos', path: path.join(home, 'source', 'repos') },
    { label: '🏠 User Home', path: home },
    { label: '🖥️ Desktop', path: path.join(home, 'Desktop') },
    { label: '📄 Documents', path: path.join(home, 'Documents') },
  ].filter((s) => fs.existsSync(s.path));

  const parsed = path.parse(currentPath);
  const parentPath = currentPath !== parsed.root ? path.dirname(currentPath) : null;

  const directories = [];
  try {
    const entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('$') || entry.name === 'System Volume Information') continue;
      const fullPath = path.join(currentPath, entry.name);
      let isGit = false;
      try {
        isGit = fs.existsSync(path.join(fullPath, '.git'));
      } catch {}
      directories.push({
        name: entry.name,
        path: fullPath,
        is_git: isGit,
        is_hidden: entry.name.startsWith('.'),
      });
    }
  } catch {
    // Permission denied on some system folders
  }

  directories.sort((a, b) => {
    if (a.is_hidden !== b.is_hidden) return a.is_hidden ? 1 : -1;
    if (a.is_git !== b.is_git) return a.is_git ? -1 : 1;
    return a.name.localeCompare(b.name, 'en');
  });

  return {
    current_path: currentPath,
    parent_path: parentPath,
    is_git: fs.existsSync(path.join(currentPath, '.git')),
    drives,
    shortcuts,
    directories,
  };
}

export function browseDirectory(requestedPath = '') {
  assertNotUncPath(requestedPath);
  const home = os.homedir();
  const defaultPath = fs.existsSync(path.join(home, 'source', 'repos'))
    ? path.join(home, 'source', 'repos')
    : home;

  let currentPath = requestedPath ? path.resolve(requestedPath) : defaultPath;
  if (!fs.existsSync(currentPath) || !fs.statSync(currentPath).isDirectory()) {
    currentPath = defaultPath;
  }

  const drives = [];
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const driveRoot = `${letter}:\\`;
    if (fs.existsSync(driveRoot)) {
      drives.push(driveRoot);
    }
  }

  const shortcuts = [
    { label: '⭐ source\\repos', path: path.join(home, 'source', 'repos') },
    { label: '🏠 User Home', path: home },
    { label: '🖥️ Desktop', path: path.join(home, 'Desktop') },
    { label: '📄 Documents', path: path.join(home, 'Documents') },
  ].filter((s) => fs.existsSync(s.path));

  const parsed = path.parse(currentPath);
  const parentPath = currentPath !== parsed.root ? path.dirname(currentPath) : null;

  const directories = [];
  try {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('$') || entry.name === 'System Volume Information') continue;
      const fullPath = path.join(currentPath, entry.name);
      let isGit = false;
      try {
        isGit = fs.existsSync(path.join(fullPath, '.git'));
      } catch {}
      directories.push({
        name: entry.name,
        path: fullPath,
        is_git: isGit,
        is_hidden: entry.name.startsWith('.'),
      });
    }
  } catch {}

  directories.sort((a, b) => {
    if (a.is_hidden !== b.is_hidden) return a.is_hidden ? 1 : -1;
    if (a.is_git !== b.is_git) return a.is_git ? -1 : 1;
    return a.name.localeCompare(b.name, 'en');
  });

  return {
    current_path: currentPath,
    parent_path: parentPath,
    is_git: fs.existsSync(path.join(currentPath, '.git')),
    drives,
    shortcuts,
    directories,
  };
}

export function createNewFolder(parentPath, folderName) {
  assertNotUncPath(parentPath);
  const cleanName = String(folderName || '').trim();
  if (!cleanName || /[<>:"/\\|?*]/.test(cleanName)) {
    throw new Error('Invalid folder name.');
  }
  const target = path.join(path.resolve(parentPath), cleanName);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(target, { recursive: true });
  }
  return target;
}
