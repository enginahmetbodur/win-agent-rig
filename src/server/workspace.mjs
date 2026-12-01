import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertSafeId } from './security.mjs';
import { seatConfinement } from './permission-modes.mjs';
import {
  checkInstalledClisSync,
  checkInstalledClisAsync,
  discoverCliModelsAsync,
  launchCliActionInTerminal,
} from './cli-runner.mjs';
import { getServerUrl, MAX_SUBAGENT_DEPTH } from './runtime.mjs';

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


export const PROJECT_INSIDE_OTHER_REPO = 'project is inside another repository';

function canonicalPath(p) {
  let real = path.resolve(p);
  try {
    real = fs.realpathSync.native(real);
  } catch {}
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Classifies a project folder before any other git command runs there:
 * - 'own': the folder is the top level of its own repository (or of a linked worktree);
 * - 'none': not inside any repository (or git is unavailable);
 * - 'nested': inside a repository that merely contains it. No git work may run for such a project:
 *   it would act on the containing repository (branches, worktrees, info/exclude).
 */
function* repoKindSteps(projectPath) {
  const res = yield { git: ['rev-parse', '--show-toplevel'], cwd: projectPath };
  if (!res.ok) return 'none';
  const top = res.stdout.trim();
  if (!top) return 'none';
  return canonicalPath(top) === canonicalPath(projectPath) ? 'own' : 'nested';
}

/** 'own' | 'none' | 'nested'; see repoKindSteps. */
export function getProjectRepoKind(projectPath) {
  if (!projectPath) return 'none';
  const resolved = path.resolve(String(projectPath));
  return runGitStepsSync(repoKindSteps(resolved), resolved);
}

export async function getProjectRepoKindAsync(projectPath) {
  if (!projectPath) return 'none';
  const resolved = path.resolve(String(projectPath));
  return runGitStepsAsync(repoKindSteps(resolved), resolved);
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

/** Adds the rig folders to `info/exclude`; only for a project that is its own repository. */
export async function ensureGitExcludeAsync(projectPath) {
  try {
    if ((await getProjectRepoKindAsync(projectPath)) !== 'own') return false;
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
    if (getProjectRepoKind(projectPath) !== 'own') return false;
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
 * Steps that remove a seat worktree (the seat branch stays), shared by the sync and async variants.
 * - `force: true`: `git worktree remove --force`, falling back to deleting the directory; returns
 *   true, or false on a bad path.
 * - `force: false`: never deletes uncommitted work. Returns `{ removed: true }`, or
 *   `{ removed: false, reason }` with reason `'invalid_path'`, `'dirty'` (uncommitted changes),
 *   `'status_failed'` (git could not read the worktree) or `'remove_failed'`.
 * A project inside another repository runs no git at all: an existing directory is kept
 * (`false` / reason PROJECT_INSIDE_OTHER_REPO), a missing one counts as removed.
 */
function* cleanupWorktreeSteps(projectPath, worktreePath, force) {
  const fail = (reason) => (force ? false : { removed: false, reason });
  const done = () => (force ? true : { removed: true });
  if (!projectPath || !worktreePath) return fail('invalid_path');
  const proj = path.resolve(projectPath);
  let resolvedWt;
  try {
    resolvedWt = assertInside(path.resolve(proj, '.rig-worktrees'), worktreePath);
  } catch {
    return fail('invalid_path');
  }
  const exists = fs.existsSync(resolvedWt);
  if ((yield* repoKindSteps(proj)) === 'nested') {
    return exists ? fail(PROJECT_INSIDE_OTHER_REPO) : done();
  }
  const prune = { git: ['worktree', 'prune'], cwd: proj };

  if (force) {
    if (exists && !(yield { git: ['worktree', 'remove', '--force', resolvedWt], cwd: proj }).ok) {
      if (!(yield { rm: resolvedWt }).ok) return false;
    }
    yield prune;
    return true;
  }

  if (!exists) {
    yield prune;
    return done();
  }
  // The rig's own `.rig-seats` files never count as uncommitted work.
  const status = yield {
    git: ['status', '--porcelain', '--untracked-files=normal', '--', '.', ':(exclude).rig-seats'],
    cwd: resolvedWt,
  };
  if (!status.ok) return fail('status_failed');
  if (status.stdout.trim() !== '') return fail('dirty');
  // The rig's seat files are regenerated by every prep and turn; drop them so an unexcluded
  // `.rig-seats` cannot block the removal. No --force: git itself refuses if real work appeared
  // since the status check.
  if (!(yield { rm: path.join(resolvedWt, '.rig-seats') }).ok) return fail('remove_failed');
  if (!(yield { git: ['worktree', 'remove', resolvedWt], cwd: proj }).ok) return fail('remove_failed');
  yield prune;
  return done();
}

/** Removes a seat worktree synchronously; see cleanupWorktreeSteps for the results. */
export function cleanupSeatWorktree(projectPath, worktreePath, { force = true } = {}) {
  return runGitStepsSync(cleanupWorktreeSteps(projectPath, worktreePath, force), projectPath || '.');
}

/**
 * Same results as cleanupSeatWorktree without blocking the event loop: use it for cleanup that runs
 * after the HTTP response has been sent.
 */
export async function cleanupSeatWorktreeAsync(projectPath, worktreePath, { force = true } = {}) {
  return runGitStepsAsync(cleanupWorktreeSteps(projectPath, worktreePath, force), projectPath || '.');
}

function detectMainBranch(projectPath) {
  if (!projectPath || !fs.existsSync(projectPath)) return 'main';
  if (getProjectRepoKind(projectPath) !== 'own') return 'main';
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

export const UNSPECIFIED_PLACEHOLDER_TEXT = '(not specified — infer from the repository)';

/**
 * Fills the rig's placeholders in a seat's system prompt; any other `{{UPPER_SNAKE}}` left over
 * (template values nobody set) becomes UNSPECIFIED_PLACEHOLDER_TEXT.
 */
export function resolveSeatSystemPrompt(seat, team, persistentSeats) {
  const raw = String(seat?.system_prompt || '');
  if (!raw) return '';
  const rosterSummary = (persistentSeats || [])
    .map((s) => `${s.name} (${s.cli}/${s.model || 'default'} — ${s.role})`)
    .join('; ');
  const repoPath = team?.project_path ? String(team.project_path) : '(unassigned)';
  const resolved = raw
    .replaceAll('{{TEAM_ROSTER}}', () => rosterSummary || '(empty)')
    .replaceAll('{{REPO_PATH}}', () => repoPath)
    .replaceAll('{{MAX_SUBAGENT_DEPTH}}', String(MAX_SUBAGENT_DEPTH));
  const withBranch = resolved.includes('{{MAIN_BRANCH}}')
    ? resolved.replaceAll('{{MAIN_BRANCH}}', () => detectMainBranch(team?.project_path))
    : resolved;
  return withBranch.replace(/\{\{[A-Z][A-Z0-9_]*\}\}/g, UNSPECIFIED_PLACEHOLDER_TEXT);
}

/** DB rows carry 0/1; a missing flag means allowed (the column defaults to 1). */
function seatCanSpawn(seat) {
  const flag = seat?.can_spawn_subagents;
  return !(flag === false || flag === 0 || flag === '0' || flag === 'false');
}

const SPAWN_DISABLED_NOTE =
  'Spawning sub-agents is turned off for your seat: do not open any, and ignore any "Subagents you may open" list in your instructions.';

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
function permissionModeNote(mode, cli = '') {
  if (mode === 'guarded') {
    // Only a seat that really is confined hears about it; the others read the bypass constitution.
    if (seatConfinement(cli, mode) !== 'confined') return '';
    return '## 🔒 Permission Mode: `guarded`\nYour file tools work only inside the project folder. This app\'s own data folders are off limits. Shell commands are allowed.\n\n';
  }
  if (mode !== 'workspace' && mode !== 'readonly') return '';
  return `## 🔒 Permission Mode: \`${mode}\`
Your CLI runs in the rig's \`${mode}\` permission mode, so the CLI sandbox may block shell commands, network access or MCP tools. Inline \`<rig-action>\` blocks are the guaranteed way to reach the team bus: the orchestrator reads them from your response and executes them after your turn. Use the \`rig-bus\` CLI helper or MCP tools only as a convenience when they work.

`;
}

/**
 * `options.permissionMode` is the effective mode of the turn ('guarded' | 'bypass' | 'workspace' | 'readonly');
 * without it the team's computed `effective_permission_mode` is used.
 */
export function buildSeatConstitution(team, seat, allSeats, { permissionMode = '' } = {}) {
  const modeNote = permissionModeNote(
    String(permissionMode || team?.effective_permission_mode || team?.permission_mode || 'bypass'),
    String(seat?.cli || '').toLowerCase()
  );
  const persistentSeats = (allSeats || []).filter((s) => !s.is_ephemeral);
  const leadSeat = persistentSeats.find((s) => s.is_lead) || persistentSeats[0] || seat;
  const workerSeats = persistentSeats.filter((s) => !s.is_lead);
  const cli = String(seat.cli || 'agy').toLowerCase();
  const supportsMcp = cli === 'claude';
  const supportsShell = ['agy', 'claude', 'codex'].includes(cli);
  // codex filters the environment of its shell commands, so RIG_* never reaches the helper.
  const supportsBusCli = supportsShell && cli !== 'codex';
  const resolvedSystemPrompt = resolveSeatSystemPrompt(seat, team, persistentSeats);
  const exampleSubModel = exampleSubagentModelForSeat(seat);
  const canSpawn = seatCanSpawn(seat);
  const spawnDisabledLine = canSpawn ? '' : `\n${SPAWN_DISABLED_NOTE}\n`;

  const afterTurnNote =
    'A `<rig-action>` block is executed by the orchestrator after your turn ends. To ask a question, put the block in your final message and end your turn; do not wait inside the turn. The answer arrives as a new message that starts your next turn. A `<rig-action>` block always works, in every CLI and permission mode.';
  const helperFallbackNote =
    "The helper's full path is the one shown above; never search the disk for it. If the helper prints an error, send the same request as a `<rig-action>` block in your final message instead. Never report a request as failed because the helper failed.";

  const askUserRule =
    "Use ask-user only when you need the product owner's approval or a decision only they can make; the question goes straight to them and their answer comes straight back to you. Use ask-manager when you are missing information your supervisor may have.";
  const askUserCmd =
    '{"command":"ask-user","task_id":"ACTIVE_TASK_ID","question":"Clear yes/no or choice question for the product owner?","context":"Why only they can decide","options":["Yes","No"]}';
  const askUserCliLine = `node "${RIG_BUS_BIN}" ask-user '{"task_id":"ACTIVE_TASK_ID","question":"...","options":["Yes","No"]}'\n`;

  const workerCliSection = supportsBusCli
    ? `\n### ${supportsMcp ? 'Method 2: Invoke the `rig-bus` CLI helper or MCP tool' : 'Method 2: Invoke the `rig-bus` CLI helper'}\n\`\`\`powershell\nnode "${RIG_BUS_BIN}" ask-manager '{"task_id":"ACTIVE_TASK_ID","question":"...","options":["A","B"]}'\n${askUserCliLine}node "${RIG_BUS_BIN}" submit-report '{"task_id":"ACTIVE_TASK_ID","summary":"...","status":"COMPLETED"}'\n\`\`\`\n${helperFallbackNote}\n`
    : '';

  if (seat.is_ephemeral) {
    const parentSeat =
      (allSeats || []).find((s) => s.id === seat.parent_seat_id) || leadSeat;
    const depth = Number(seat.depth) || 2;
    const canSpawnChild = canSpawn && depth < MAX_SUBAGENT_DEPTH;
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
      ? `\n**Optional — Delegate a smaller slice to a sub-agent (depth ${depth + 1}/${MAX_SUBAGENT_DEPTH} max):**\n\`\`\`xml\n<rig-action>\n{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Helper Sub-Agent","role":"Focused helper","title":"Subtask title","description":"Specific instructions..."}\n</rig-action>\n\`\`\`\n`
      : '\n4. You cannot open further sub-agents.\n';

    return `# 🔹 EPHEMERAL SUB-AGENT CONSTITUTION
You are a **temporary focused sub-agent** (depth ${depth}/${MAX_SUBAGENT_DEPTH}) spawned by **${parentSeat.name}** (\`seat_id: "${parentSeat.id}"\`) for **${team.name}**.
- **Your Seat ID:** \`${seat.id}\`
- **Your Parent Supervisor:** **${parentSeat.name}** (\`${parentSeat.id}\`)
- **Your CLI / Model:** \`${seat.cli}\` (\`${seat.model || 'default'}\`)
- **Workspace:** \`${seat.worktree_path || team.project_path}\`

## ⚠️ Ephemeral Rules
1. Complete your bounded subtask thoroughly and report ONLY to your parent agent **${parentSeat.name}** using \`submit-report\`.
2. Once you submit your report, your temporary sub-agent session closes automatically.
3. If blocked by ambiguity, use \`ask-manager\` to ask your parent agent.
- ${askUserRule}${childCmd}
${modeNote}${afterTurnNote}

\`\`\`xml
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
If only the product owner can decide:
\`\`\`xml
<rig-action>
${askUserCmd}
</rig-action>
\`\`\`
${workerCliSection}${resolvedSystemPrompt ? `\n## Additional Custom Instructions\n${resolvedSystemPrompt}\n` : ''}`;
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
    ? 'MCP tools (`assign_task`, `answer_agent`, `escalate_to_user`, `ask_user`, `get_team_status`), inline `<rig-action>` JSON blocks, or the `rig-bus.mjs` CLI helper'
    : supportsBusCli
    ? 'inline `<rig-action>` JSON blocks (fastest & primary) or the `rig-bus.mjs` CLI helper'
    : 'inline `<rig-action>` JSON blocks';

  const workerMethodDesc = supportsMcp
    ? 'inline `<rig-action>` JSON blocks, MCP tools (`ask_manager`, `submit_report`, `ask_user`), or the `rig-bus` CLI helper shown below'
    : supportsBusCli
    ? 'inline `<rig-action>` JSON blocks or the `rig-bus` CLI helper shown below'
    : 'inline `<rig-action>` JSON blocks';

  const leadCliSection = supportsBusCli
    ? `\n### ${supportsMcp ? 'Method 2: Invoke the `rig-bus` CLI helper or MCP tool' : 'Method 2: Invoke the `rig-bus` CLI helper'}\n\`\`\`powershell\nnode "${RIG_BUS_BIN}" assign-task '{"to_seat_id":"${workerSeats[0]?.id || 'worker-id'}","title":"...","description":"..."}'\nnode "${RIG_BUS_BIN}" answer-agent '{"question_id":"...","answer":"..."}'\nnode "${RIG_BUS_BIN}" escalate-user '{"question":"...","options":["Yes","No"]}'\n${askUserCliLine}\`\`\`\n${helperFallbackNote}\n`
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
   - If the question requires a **product decision or user preference**, **never guess**; escalate it to the User via **\`escalate-user\`** with its \`question_id\`. The User's answer is delivered to that worker automatically, verbatim; you get a short FYI line. Do not forward it with \`answer-agent\`.
   - ${askUserRule}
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

**To ask the User (Product Owner) your own question:**
\`\`\`xml
<rig-action>
${askUserCmd}
</rig-action>
\`\`\`

${
  canSpawn
    ? `**Optional — To spawn a focused ephemeral sub-agent (you are depth 1; sub-agents nest down to depth ${MAX_SUBAGENT_DEPTH}; closed automatically after reporting):**
\`\`\`xml
<rig-action>
{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Focused Researcher","role":"Narrow subtask specialist","model":"${exampleSubModel}","title":"Subtask Title","description":"Detailed subtask instructions..."}
</rig-action>
\`\`\`
`
    : spawnDisabledLine
}${leadCliSection}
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
1. **Report to Your Team Manager:** Do not address the User directly except with \`ask-user\` (rule 2). Send blocker questions and completion reports to your Team Manager **${leadSeat.name}** (\`${leadSeat.id}\`).
2. **Never Guess on Ambiguity — Ask Your Manager:** If a task has missing requirements, ambiguous business rules, or architectural trade-offs, use the **\`ask-manager\`** action and wait for instructions. ${askUserRule}
   - If a sub-agent of yours asks you something only your manager or the product owner can answer, pass it on with \`ask-manager\` and \`"forward_question_id":"<the sub-agent's question id>"\`; if the product owner answers it, the answer goes straight to the sub-agent.
3. **Submit a Report When Done:** When you finish your assigned task, report all changes made, modified files, and verification results to your Team Manager using **\`submit-report\`**.

${modeNote}## 🛠️ Communication Format
Use ${workerMethodDesc}:

${afterTurnNote}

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

**To Ask the Product Owner (User) Directly (approval or a decision only they can make):**
\`\`\`xml
<rig-action>
${askUserCmd}
</rig-action>
\`\`\`
${workerCliSection}
${
  canSpawn
    ? `**3. Optional — To Spawn a Focused Ephemeral Sub-Agent Under You (you are depth 1; sub-agents nest down to depth ${MAX_SUBAGENT_DEPTH}):**
\`\`\`xml
<rig-action>
{"command":"spawn-subagent","task_id":"ACTIVE_TASK_ID","name":"Sub-Agent Helper","role":"Narrow Subtask Helper","model":"${exampleSubModel}","title":"Subtask Title","description":"Focused subtask instructions..."}
</rig-action>
\`\`\`
`
    : spawnDisabledLine
}
${resolvedSystemPrompt ? `\n## Additional Custom Instructions\n${resolvedSystemPrompt}\n` : ''}`;
}

export const WORKTREE_UNAVAILABLE = 'worktree unavailable';

/**
 * True when `dirPath` is the top level of a git repository whose HEAD resolves to a commit.
 * Also true, without any further git command, for a folder nested inside another repository:
 * no worktree can be made there, and a worker must not fall back to working in that folder.
 */
export async function repoHasCommitsAsync(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  const kind = await getProjectRepoKindAsync(dirPath);
  if (kind === 'nested') return true;
  if (kind === 'none') return false;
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
export const WORKTREE_ADD_ATTEMPTS = 3;
export const WORKTREE_RETRY_DELAY_MS = 250;

export function* seatWorktreeSteps(projectPath, targetWt, branchName) {
  function* tryAdd() {
    const branchExists = (yield ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]).ok;
    return yield branchExists
      ? ['worktree', 'add', targetWt, branchName]
      : ['worktree', 'add', '-b', branchName, targetWt];
  }
  // A failed add can leave a half-made folder (a transient lock on Windows) or a stale
  // registration. Up to WORKTREE_ADD_ATTEMPTS tries; before each retry: delete the target folder,
  // prune, wait. The branch is never reset or deleted: tryAdd looks it up again, so a branch that
  // exists is checked out as it is.
  let add = yield* tryAdd();
  for (let attempt = 1; !add.ok && attempt < WORKTREE_ADD_ATTEMPTS; attempt += 1) {
    yield { rm: targetWt };
    yield ['worktree', 'prune'];
    yield { sleep: WORKTREE_RETRY_DELAY_MS };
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
  return { ok: false, stdout: '', stderr: String(err?.stderr || err?.message || '') };
}

/**
 * A step is a git argument list (run in `cwd`), `{ git: args, cwd }`, `{ rm: dir }` (recursive
 * delete) or `{ sleep: ms }` (a pause). Each step receives `{ ok, stdout, stderr }`; a step never throws.
 */
function normalizeStep(value, cwd) {
  if (Array.isArray(value)) return { git: value, cwd };
  return { ...value, cwd: value.cwd || cwd };
}

function runGitStepsSync(steps, cwd) {
  let step = steps.next();
  while (!step.done) {
    const s = normalizeStep(step.value, cwd);
    let result;
    try {
      if (s.sleep !== undefined) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.sleep);
        result = { ok: true, stdout: '', stderr: '' };
      } else if (s.rm) {
        fs.rmSync(s.rm, { recursive: true, force: true });
        result = { ok: true, stdout: '', stderr: '' };
      } else {
        const stdout = execFileSync('git', s.git, {
          cwd: s.cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        result = { ok: true, stdout: String(stdout || ''), stderr: '' };
      }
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
    const s = normalizeStep(step.value, cwd);
    let result;
    try {
      if (s.sleep !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, s.sleep));
        result = { ok: true, stdout: '', stderr: '' };
      } else if (s.rm) {
        await fs.promises.rm(s.rm, { recursive: true, force: true });
        result = { ok: true, stdout: '', stderr: '' };
      } else {
        const { stdout } = await execFileAsync('git', s.git, {
          cwd: s.cwd,
          encoding: 'utf8',
          windowsHide: true,
        });
        result = { ok: true, stdout: String(stdout || ''), stderr: '' };
      }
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

  // No git work at all for a project nested inside another repository (see repoKindSteps).
  const repoKind = getProjectRepoKind(projectPath);
  const isGitRepo = repoKind === 'own';

  if (isGitRepo) {
    ensureGitExclude(projectPath);
  }

  const results = [];
  for (const seat of seats || []) {
    const safeSeatId = assertSafeId(seat.id, 'seat_id');
    let seatDir = projectPath;
    let error = '';

    if (team.use_worktrees && !seat.is_lead && repoKind === 'nested' && !team.allow_nested_repo) {
      seatDir = '';
      error = PROJECT_INSIDE_OTHER_REPO;
    } else if (team.use_worktrees && isGitRepo && !seat.is_lead) {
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

  // No git work at all for a project nested inside another repository (see repoKindSteps).
  const repoKind = await getProjectRepoKindAsync(projectPath);
  const isGitRepo = repoKind === 'own';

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

    if (team.use_worktrees && !seat.is_lead && repoKind === 'nested' && !team.allow_nested_repo) {
      seatDir = '';
      error = PROJECT_INSIDE_OTHER_REPO;
    } else if (team.use_worktrees && isGitRepo && !seat.is_lead) {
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

/** Up to 30 `git status --porcelain` lines; empty for a folder that is not its own repository's top level. */
export function getGitStatusSummary(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    if (getProjectRepoKind(dirPath) !== 'own') return [];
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
    if ((await getProjectRepoKindAsync(dirPath)) !== 'own') return [];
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
export function assertNotUncPath(p) {
  const raw = String(p ?? '');
  if (/^[\\/]{2}/.test(raw) || /^[\\/]{2}/.test(raw ? path.resolve(raw) : '')) {
    const err = new Error('UNC network paths are not supported.');
    err.statusCode = 400;
    err.code = 'unc_path_rejected';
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
