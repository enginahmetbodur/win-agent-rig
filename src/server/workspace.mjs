import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const RIG_BUS_BIN = path.join(ROOT_DIR, 'bin', 'rig-bus.mjs').replace(/\\/g, '/');
const MCP_SERVER_BIN = path.join(ROOT_DIR, 'src', 'mcp', 'team-bus-mcp.mjs').replace(/\\/g, '/');

export function checkInstalledClis(appConfig = null) {
  const clis = ['agy', 'claude', 'codex'];
  const result = {};

  for (const name of clis) {
    try {
      const check = spawnSync(
        'pwsh',
        ['-NoProfile', '-Command', `(Get-Command ${name} -ErrorAction Stop).Source`],
        { encoding: 'utf8', timeout: 4000 }
      );
      const foundPath = (check.stdout || '').trim().split(/\r?\n/)[0];
      result[name] = {
        installed: Boolean(foundPath && check.status === 0),
        path: foundPath || null,
      };
    } catch {
      result[name] = { installed: false, path: null };
    }
  }

  if (appConfig?.providers) {
    const ollamaCfg = appConfig.providers.ollama || {};
    const nvidiaCfg = appConfig.providers.nvidia || {};
    result.ollama = {
      installed: Boolean(ollamaCfg.enabled),
      path: ollamaCfg.endpoint || 'http://127.0.0.1:11434',
    };
    result.nvidia = {
      installed: Boolean(nvidiaCfg.enabled && (nvidiaCfg.api_key_set || nvidiaCfg.api_key)),
      path: nvidiaCfg.endpoint || 'https://integrate.api.nvidia.com/v1',
    };
  }
  return result;
}

export function buildSeatConstitution(team, seat, allSeats) {
  const leadSeat = allSeats.find((s) => s.is_lead) || seat;
  const workerSeats = allSeats.filter((s) => !s.is_lead);

  const teamRoster = allSeats
    .map(
      (s) =>
        `- **${s.name}** (\`seat_id: "${s.id}"\`, CLI: \`${s.cli}\`, Model: \`${s.model || 'default'}\`, Role: ${s.role}${
          s.is_lead ? ' [TEAM MANAGER / LEAD]' : ''
        })`
    )
    .join('\n');

  if (seat.is_lead) {
    return `# 🧠 TEAM MANAGER (LEAD AGENT) CONSTITUTION
You are the **Team Manager (Engineering Manager / Lead Agent)** for **${team.name}**.
- **Your Seat ID:** \`${seat.id}\`
- **Your Name / Role:** ${seat.name} (${seat.role})
- **Your CLI / Model:** \`${seat.cli}\` (\`${seat.model || 'default'}\`)
- **Project Directory:** \`${team.project_path}\`

## 👥 Persistent Multi-CLI Squad Under Your Command (AGY + Claude + Codex)
${teamRoster}

## 📋 Core Management Rules (Strictly Enforced)
1. **Single Point of Contact:** The User (Product Owner) communicates with you. You analyze the goal, break it into well-scoped tasks, and delegate them across your specialist worker seats (\`${workerSeats.map((w) => w.id).join('`, `')}\`) — leveraging **Antigravity (\`agy\`)**, **Claude Code (\`claude\`)**, and **OpenAI Codex (\`codex\`)** according to their specialties.
2. **Coordinate Instead of Writing Everything Yourself:** Delegate implementation, architecture research, UI components, and QA reviews to the appropriate specialist seats.
3. **Manage Worker Questions:** When a worker seat encounters ambiguity, it will ask you a question via \`ask-manager\`.
   - If the question is **technical/architectural** and can be answered from codebase context, answer the worker directly via **\`answer-agent\`**.
   - If the question requires a **product decision or user preference**, **never guess**; escalate it to the User via **\`escalate-user\`**. Once the User replies, forward the decision to the waiting worker.
4. **Verify Completion Reports:** When worker seats finish their tasks and submit reports (\`submit-report\`), verify the results (and optionally assign a QA review seat) before presenting a clear summary to the User.

## 🛠️ How to Invoke Orchestration Actions
Both MCP tools (\`assign_task\`, \`answer_agent\`, \`escalate_to_user\`, \`get_team_status\`) and inline \`<rig-action>\` JSON blocks are active. Use either method below:

### Method 1: Emit a \`<rig-action>\` JSON block in your response (Fastest & Most Reliable)
The orchestrator automatically parses and executes \`<rig-action>\` blocks:

**To assign a task to a worker seat:**
\`\`\`xml
<rig-action>
{"command":"assign-task","to_seat_id":"${workerSeats[0]?.id || 'worker-id'}","title":"Task Title","description":"Detailed technical instructions...","acceptance_criteria":"Acceptance criteria..."}
</rig-action>
\`\`\`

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

### Method 2: Invoke the \`rig-bus\` CLI helper or MCP tool
\`\`\`powershell
node "${RIG_BUS_BIN}" assign-task '{"to_seat_id":"${workerSeats[0]?.id || 'worker-id'}","title":"...","description":"..."}'
node "${RIG_BUS_BIN}" answer-agent '{"question_id":"...","answer":"..."}'
node "${RIG_BUS_BIN}" escalate-user '{"question":"...","options":["Yes","No"]}'
\`\`\`

${seat.system_prompt ? `\n## Additional Custom Instructions\n${seat.system_prompt}\n` : ''}`;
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

## 🛠️ Communication Format (\`<rig-action>\` or CLI/MCP)
Include one of the following \`<rig-action>\` JSON blocks in your response (or call the MCP / \`rig-bus.mjs\` tool):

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

${seat.system_prompt ? `\n## Additional Custom Instructions\n${seat.system_prompt}\n` : ''}`;
}

export function prepareTeamWorkspaces(team, seats) {
  const projectPath = path.resolve(team.project_path);
  if (!fs.existsSync(projectPath)) {
    fs.mkdirSync(projectPath, { recursive: true });
  }

  // Check if projectPath is a git repo
  let isGitRepo = false;
  try {
    execSync('git rev-parse --is-inside-work-tree', {
      cwd: projectPath,
      stdio: 'ignore',
    });
    isGitRepo = true;
  } catch {
    isGitRepo = false;
  }

  const results = [];

  for (const seat of seats) {
    let seatDir = projectPath;

    if (team.use_worktrees && isGitRepo && !seat.is_lead) {
      const wtBase = path.join(projectPath, '.rig-worktrees', team.id);
      if (!fs.existsSync(wtBase)) {
        fs.mkdirSync(wtBase, { recursive: true });
      }
      const targetWt = path.join(wtBase, seat.id);
      const branchName = `rig/${team.id}/${seat.id}`;

      if (!fs.existsSync(targetWt)) {
        try {
          execSync(`git worktree add -B "${branchName}" "${targetWt}"`, {
            cwd: projectPath,
            stdio: 'pipe',
          });
          seatDir = targetWt;
        } catch {
          // Fallback to projectPath if repo has no commits yet
          seatDir = projectPath;
        }
      } else {
        seatDir = targetWt;
      }
    }

    // Write seat-specific instruction files inside a dedicated .rig-seats/<team_id>/<seat_id> folder
    // so multiple projects/teams never overwrite each other's constitution
    const seatMetaDir = path.join(seatDir, '.rig-seats', team.id, seat.id);
    fs.mkdirSync(seatMetaDir, { recursive: true });

    const constitution = buildSeatConstitution(team, seat, seats);
    const constitutionPath = path.join(seatMetaDir, 'CONSTITUTION.md');
    fs.writeFileSync(constitutionPath, constitution, 'utf8');

    // Write MCP config for this seat
    const mcpConfig = {
      mcpServers: {
        'team-bus': {
          command: 'node',
          args: [MCP_SERVER_BIN],
          env: {
            RIG_SERVER_URL: process.env.RIG_SERVER_URL || 'http://127.0.0.1:4321',
            RIG_TEAM_ID: team.id,
            RIG_SEAT_ID: seat.id,
          },
        },
      },
    };
    const mcpConfigPath = path.join(seatMetaDir, 'mcp.json');
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

    // If the seat has its own isolated worktree, also place CLAUDE.md / AGENTS.md / GEMINI.md at worktree root
    if (seatDir !== projectPath) {
      fs.writeFileSync(path.join(seatDir, 'CLAUDE.md'), constitution, 'utf8');
      fs.writeFileSync(path.join(seatDir, 'AGENTS.md'), constitution, 'utf8');
      fs.writeFileSync(path.join(seatDir, 'GEMINI.md'), constitution, 'utf8');
      fs.writeFileSync(path.join(seatDir, '.mcp.json'), JSON.stringify(mcpConfig, null, 2), 'utf8');
    }

    results.push({
      seat_id: seat.id,
      worktree_path: seatDir,
      constitution_path: constitutionPath,
      mcp_config_path: mcpConfigPath,
    });
  }

  return results;
}

export function getGitStatusSummary(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    const out = execSync('git status --porcelain', {
      cwd: dirPath,
      encoding: 'utf8',
      timeout: 3000,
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

export function listAvailableProjectDirs() {
  const home = process.env.USERPROFILE || 'C:\\Users\\abodur';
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

export function browseDirectory(requestedPath = '') {
  const home = process.env.USERPROFILE || 'C:\\Users\\abodur';
  const defaultPath = fs.existsSync(path.join(home, 'source', 'repos'))
    ? path.join(home, 'source', 'repos')
    : home;

  let currentPath = requestedPath ? path.resolve(requestedPath) : defaultPath;
  if (!fs.existsSync(currentPath) || !fs.statSync(currentPath).isDirectory()) {
    currentPath = defaultPath;
  }

  // Detect available drives (A-Z)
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

export function createNewFolder(parentPath, folderName) {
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
