import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  db,
  uid,
  nowIso,
  PROVIDER_MODEL_CATALOG,
  defaultModelForCli,
  getAppConfig,
  getTeamById,
  getTeamSeats,
  getSeatById,
  updateSeatState,
  getTaskById,
  getTeamTasks,
  getQuestionById,
  getTeamQuestions,
  insertMessage,
  insertActivityLog,
} from './db.mjs';
import { buildSeatConstitution, getGitStatusSummary } from './workspace.mjs';

// Active running child processes per seat_id
const activeProcesses = new Map();
// Per-seat execution queue so turns for the same seat run sequentially
const seatQueues = new Map();

let broadcastFn = () => {};
export function setBroadcaster(fn) {
  broadcastFn = fn;
}

export function broadcast(teamId, type, payload) {
  broadcastFn({
    team_id: teamId,
    type,
    payload,
    timestamp: nowIso(),
  });
}

export function emitLog(teamId, seatId, taskId, eventType, summary, rawText = '') {
  const entry = insertActivityLog({
    team_id: teamId,
    seat_id: seatId,
    task_id: taskId || '',
    event_type: eventType,
    summary,
    raw_text: rawText,
  });
  broadcast(teamId, 'ACTIVITY_LOG', entry);
  return entry;
}

export function setSeatStatus(seatId, status, currentAction, extra = {}) {
  const isBool = typeof extra === 'boolean';
  const updated = updateSeatState(seatId, {
    status,
    current_action: currentAction,
    has_session: isBool ? extra : extra.has_session,
    session_id: !isBool ? extra.session_id : undefined,
    model: !isBool ? extra.model : undefined,
  });
  if (updated) {
    broadcast(updated.team_id, 'SEAT_UPDATED', {
      ...updated,
      git_changes: getGitStatusSummary(updated.worktree_path),
    });
  }
  return updated;
}

/**
 * Enqueues a prompt turn for a specific seat (agy, claude, codex, ollama, or nvidia)
 */
export function enqueueSeatTurn(seatId, promptText, contextMeta = {}) {
  const prev = seatQueues.get(seatId) || Promise.resolve();
  const next = prev
    .then(() => runSeatTurn(seatId, promptText, contextMeta))
    .catch((err) => {
      const seat = getSeatById(seatId);
      if (seat) {
        emitLog(seat.team_id, seatId, contextMeta.taskId, 'STDERR', `Error: ${err.message}`, err.stack || '');
        setSeatStatus(seatId, 'ERROR', `Error: ${err.message.slice(0, 80)}`);
      }
    });
  seatQueues.set(seatId, next);
  return next;
}

export function stopSeatProcess(seatId) {
  const proc = activeProcesses.get(seatId);
  if (proc) {
    try {
      proc.kill('SIGTERM');
    } catch {}
    activeProcesses.delete(seatId);
    setSeatStatus(seatId, 'IDLE', 'Stopped by user');
    return true;
  }
  return false;
}

/**
 * Normalizes model IDs for CLI tools so invalid/legacy display strings never break CLI invocation
 */
function resolveCliModelArg(cliToRun, rawModel) {
  const m = String(rawModel || '').trim();
  if (!m) return '';
  if (cliToRun === 'agy') {
    if (m === 'gemini-4-argon') return 'gemini-4-argon-high';
    if (m === 'gemini-3.8-flash') return 'gemini-3.8-flash-high';
    if (m === 'claude-opus-5-5') return 'claude-opus-5-5-high';
    if (m === 'claude-sonnet-5-5') return 'claude-sonnet-5-5-high';
    return PROVIDER_MODEL_CATALOG.agy.includes(m) ? m : 'gemini-4-argon-high';
  }
  if (cliToRun === 'claude') {
    return m;
  }
  if (cliToRun === 'codex') {
    if (m === 'codex-o3' || m === 'codex-default' || m === 'default') return '';
    return m;
  }
  return m;
}

/**
 * Executes a single turn on the target CLI/provider (`agy`, `claude`, `codex`, `ollama`, or `nvidia`)
 */
async function runSeatTurn(seatId, promptText, contextMeta = {}) {
  const seat = getSeatById(seatId);
  if (!seat) throw new Error(`Seat not found: ${seatId}`);
  const team = getTeamById(seat.team_id);
  if (!team) throw new Error(`Team not found: ${seat.team_id}`);
  const allSeats = getTeamSeats(team.id);

  const workDir = fs.existsSync(seat.worktree_path) ? seat.worktree_path : team.project_path;
  if (!fs.existsSync(workDir)) {
    fs.mkdirSync(workDir, { recursive: true });
  }

  const constitution = buildSeatConstitution(team, seat, allSeats);
  const seatMetaDir = path.join(workDir, '.rig-seats', team.id, seat.id);
  fs.mkdirSync(seatMetaDir, { recursive: true });
  const mcpConfigPath = path.join(seatMetaDir, 'mcp.json');

  // If this is the first turn in this seat's session, prepend the full role & team constitution
  const isFirstTurn = !seat.has_session;
  const fullPrompt = isFirstTurn
    ? `${constitution}\n\n---\n\n# 📥 NEW MESSAGE / TASK\n${promptText}`
    : `${promptText}\n\n(Reminder: Emit your orchestration actions using a <rig-action>{...}</rig-action> JSON block or MCP tool.)`;

  setSeatStatus(
    seatId,
    'RUNNING',
    contextMeta.actionLabel || `${seat.cli.toUpperCase()} working...`
  );
  emitLog(
    team.id,
    seatId,
    contextMeta.taskId,
    'STATUS',
    `🚀 ${seat.name} (${seat.cli}) triggered: ${contextMeta.actionLabel || 'Processing new message'}`,
    promptText
  );

  const env = {
    ...process.env,
    RIG_SERVER_URL: process.env.RIG_SERVER_URL || 'http://127.0.0.1:4321',
    RIG_TEAM_ID: team.id,
    RIG_SEAT_ID: seat.id,
    RIG_TASK_ID: contextMeta.taskId || '',
    FORCE_COLOR: '0',
  };

  const appConfig = getAppConfig({ includeSecrets: true });
  const isProviderRunnable = (provId) => {
    const p = appConfig.providers?.[provId];
    if (!p || !p.enabled) return false;
    if (provId === 'nvidia' && !String(p.api_key || '').trim()) return false;
    return true;
  };

  // Build smart execution plan:
  // 1) Primary provider (existing session if available)
  // 2) If primary had an existing session that may have expired, retry primary with a fresh session
  // 3) If failover is enabled, try remaining active providers in configured priority order
  const executionPlan = [];
  executionPlan.push({
    cliToRun: seat.cli,
    useExistingSession: Boolean(seat.has_session),
    reason: 'PRIMARY',
  });
  if (seat.has_session && ['agy', 'claude', 'codex'].includes(seat.cli)) {
    executionPlan.push({
      cliToRun: seat.cli,
      useExistingSession: false,
      reason: 'SESSION_RECOVERY',
    });
  }
  if (appConfig.failover?.enabled !== false) {
    const priorityList = Array.isArray(appConfig.failover?.priority)
      ? appConfig.failover.priority
      : ['agy', 'claude', 'codex', 'nvidia', 'ollama'];
    for (const candidate of priorityList) {
      if (candidate !== seat.cli && isProviderRunnable(candidate)) {
        executionPlan.push({
          cliToRun: candidate,
          useExistingSession: false,
          reason: 'FAILOVER',
        });
      }
    }
  }

  let collectedText = '';
  let turnSucceeded = false;

  for (let attemptIdx = 0; attemptIdx < executionPlan.length; attemptIdx++) {
    const step = executionPlan[attemptIdx];
    const cliToRun = step.cliToRun;

    if (step.reason === 'SESSION_RECOVERY') {
      emitLog(
        team.id,
        seatId,
        contextMeta.taskId,
        'STATUS',
        `🔄 Session Recovery: ${seat.cli.toUpperCase()} previous session did not respond; retrying with a fresh session...`
      );
      setSeatStatus(seatId, 'RUNNING', `🔄 ${cliToRun.toUpperCase()} (Fresh Session) working...`, {
        has_session: false,
        session_id: '',
      });
    } else if (step.reason === 'FAILOVER') {
      emitLog(
        team.id,
        seatId,
        contextMeta.taskId,
        'STATUS',
        `⚡ Automatic Failover: ${seat.cli.toUpperCase()} did not respond; switching to active ${cliToRun.toUpperCase()} provider.`
      );
      setSeatStatus(seatId, 'RUNNING', `⚡ ${cliToRun.toUpperCase()} (Failover) working...`);
    }

    try {
      const attemptPrompt = step.useExistingSession
        ? fullPrompt
        : `${constitution}\n\n---\n\n# 📥 NEW MESSAGE / TASK\n${promptText}`;

      collectedText = await runSingleCliProcess({
        team,
        seat,
        cliToRun,
        useExistingSession: step.useExistingSession,
        promptToSend: attemptPrompt,
        workDir,
        mcpConfigPath,
        env,
        taskId: contextMeta.taskId,
        appConfig,
      });

      const trimmedOut = (collectedText || '').trim();
      const isUnsupportedError =
        trimmedOut.includes('no longer supported') ||
        trimmedOut.includes('Please run "agy update"');

      if (trimmedOut && !isUnsupportedError) {
        turnSucceeded = true;
        break; // Success!
      }
    } catch (err) {
      emitLog(
        team.id,
        seatId,
        contextMeta.taskId,
        'STDERR',
        `⚠️ ${cliToRun.toUpperCase()} execution error: ${err.message}`
      );
    }
  }

  // If all attempts failed on a worker seat and auto_reroute is enabled, re-route the task to another active worker seat
  if (!turnSucceeded && !seat.is_lead && appConfig.failover?.auto_reroute !== false && !contextMeta.reroutedFromSeatId) {
    const candidateSeat = allSeats.find(
      (s) =>
        !s.is_lead &&
        s.id !== seat.id &&
        s.status === 'IDLE' &&
        (isProviderRunnable(s.cli) || appConfig.failover?.enabled !== false)
    );
    if (candidateSeat) {
      const activeTask = contextMeta.taskId ? getTaskById(contextMeta.taskId) : null;
      if (activeTask) {
        const now = nowIso();
        db.prepare(`UPDATE tasks SET assigned_seat_id = ?, updated_at = ? WHERE id = ?`).run(
          candidateSeat.id,
          now,
          activeTask.id
        );
        broadcast(team.id, 'TASK_UPDATED', getTaskById(activeTask.id));
      }

      setSeatStatus(seatId, 'ERROR', `⛔ Unresponsive -> Task re-routed to ${candidateSeat.name}`, {
        has_session: false,
        session_id: '',
      });

      const rerouteSummary = `🔄 Auto Re-route: Because ${seat.name} (${seat.cli.toUpperCase()}) was unreachable or its session ended, the task was automatically re-routed to **${candidateSeat.name}** (${candidateSeat.cli.toUpperCase()}).`;
      emitLog(team.id, seatId, contextMeta.taskId, 'BUS_ACTION', rerouteSummary);

      const rerouteMsg = insertMessage({
        team_id: team.id,
        sender_type: 'SEAT',
        sender_seat_id: seat.id,
        recipient_type: 'SEAT',
        recipient_seat_id: candidateSeat.id,
        message_type: 'TASK_ASSIGN',
        content: rerouteSummary,
        metadata: {
          task_id: contextMeta.taskId || '',
          from_seat_id: seat.id,
          to_seat_id: candidateSeat.id,
        },
      });
      broadcast(team.id, 'NEW_MESSAGE', rerouteMsg);

      enqueueSeatTurn(candidateSeat.id, promptText, {
        ...contextMeta,
        reroutedFromSeatId: seat.id,
        actionLabel: `Re-routed from ${seat.name}: ${(contextMeta.actionLabel || 'Task').slice(0, 35)}`,
      });
      return;
    }
  }

  const executedActionHashes = new Set();

  // Mark seat as having an active persistent session now
  setSeatStatus(seatId, 'IDLE', 'Ready (Idle)', {
    has_session: true,
  });

  const finalResponse = (collectedText || '').trim();

  // Extract any <rig-action>{...}</rig-action> JSON blocks from collectedText
  const actionBlocks = extractRigActions(finalResponse);
  for (const act of actionBlocks) {
    const hash = JSON.stringify(act);
    if (!executedActionHashes.has(hash)) {
      executedActionHashes.add(hash);
      await processBusCommand({
        ...act,
        team_id: team.id,
        from_seat_id: seat.id,
        task_id: act.task_id || contextMeta.taskId || '',
      });
    }
  }

  // Clean display text (without raw <rig-action> XML tags for cleaner chat bubble)
  const cleanDisplay = finalResponse
    .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
    .trim();

  if (seat.is_lead && cleanDisplay) {
    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: seat.id,
      recipient_type: 'USER',
      message_type: 'CHAT',
      content: cleanDisplay,
      metadata: { cli: seat.cli, task_id: contextMeta.taskId || '' },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);
  } else if (!seat.is_lead && cleanDisplay && actionBlocks.length === 0) {
    // If a worker seat finished without emitting an explicit <rig-action> or MCP call,
    // automatically decide whether it asked a question or finished its task so the Lead Manager is always notified
    const activeTask = contextMeta.taskId ? getTaskById(contextMeta.taskId) : null;
    if (activeTask && activeTask.status === 'IN_PROGRESS') {
      const looksLikeQuestion =
        cleanDisplay.includes('?') &&
        (cleanDisplay.toLowerCase().includes('question') ||
          cleanDisplay.toLowerCase().includes('confirm') ||
          cleanDisplay.toLowerCase().includes('unclear') ||
          cleanDisplay.toLowerCase().includes('which') ||
          cleanDisplay.split('\n').slice(-3).join(' ').includes('?'));

      if (looksLikeQuestion) {
        await processBusCommand({
          command: 'ask-manager',
          team_id: team.id,
          from_seat_id: seat.id,
          task_id: activeTask.id,
          question: cleanDisplay.slice(-600),
          context: 'Question detected in worker agent output.',
        });
      } else {
        await processBusCommand({
          command: 'submit-report',
          team_id: team.id,
          from_seat_id: seat.id,
          task_id: activeTask.id,
          summary: cleanDisplay,
          changed_files: getGitStatusSummary(workDir),
        });
      }
    }
  }
}

async function runHttpProviderProcess({
  team,
  seat,
  cliToRun,
  promptToSend,
  taskId,
  appConfig,
}) {
  const cfg = appConfig || getAppConfig({ includeSecrets: true });
  const provCfg = cfg.providers?.[cliToRun] || {};
  const modelToUse =
    cliToRun === seat.cli && seat.model
      ? seat.model
      : provCfg.default_model || defaultModelForCli(cliToRun);

  const abortController = new AbortController();
  activeProcesses.set(seat.id, {
    kill: () => abortController.abort(),
  });

  try {
    if (cliToRun === 'nvidia') {
      const endpoint = String(provCfg.endpoint || 'https://integrate.api.nvidia.com/v1').replace(
        /\/+$/,
        ''
      );
      const apiKey = String(provCfg.api_key || '').trim();
      if (!apiKey) {
        throw new Error('NVIDIA NIM API Token is not configured. Please add your token in Configuration.');
      }

      setSeatStatus(seat.id, 'RUNNING', `🟩 NVIDIA NIM (${modelToUse}) working...`, {
        model: modelToUse,
      });

      const res = await fetch(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelToUse,
          messages: [{ role: 'user', content: promptToSend }],
          temperature: 0.2,
          max_tokens: 4096,
        }),
        signal: abortController.signal,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = data?.error?.message || data?.detail || `HTTP ${res.status}`;
        throw new Error(`NVIDIA NIM error: ${errMsg}`);
      }

      const choice = data?.choices?.[0]?.message || {};
      let content = String(choice.content || '');
      const reasoning = String(choice.reasoning_content || '');

      const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/i);
      const thoughtText = reasoning || (thinkMatch ? thinkMatch[1].trim() : '');
      if (thinkMatch) {
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      }

      if (thoughtText) {
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking (NVIDIA)...`);
        emitLog(
          team.id,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${thoughtText.slice(0, 240)}`,
          thoughtText
        );
      }

      if (content) {
        broadcast(team.id, 'TERMINAL_CHUNK', {
          seat_id: seat.id,
          stream: 'stdout',
          chunk: content + '\n',
        });
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary
          );
        }
      }

      return content;
    }

    if (cliToRun === 'ollama') {
      const endpoint = String(provCfg.endpoint || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      setSeatStatus(seat.id, 'RUNNING', `🦙 Ollama (${modelToUse}) working...`, {
        model: modelToUse,
      });

      // Try OpenAI-compatible /v1/chat/completions first, fallback to /api/chat
      let res = await fetch(`${endpoint}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelToUse,
          messages: [{ role: 'user', content: promptToSend }],
          stream: false,
        }),
        signal: abortController.signal,
      });

      let content = '';
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        content = String(data?.choices?.[0]?.message?.content || '');
      } else {
        res = await fetch(`${endpoint}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: modelToUse,
            messages: [{ role: 'user', content: promptToSend }],
            stream: false,
          }),
          signal: abortController.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || `Ollama connection error (HTTP ${res.status})`);
        }
        content = String(data?.message?.content || '');
      }

      const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/i);
      if (thinkMatch) {
        const thoughtText = thinkMatch[1].trim();
        content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        if (thoughtText) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'THOUGHT',
            `💭 ${thoughtText.slice(0, 240)}`,
            thoughtText
          );
        }
      }

      if (content) {
        broadcast(team.id, 'TERMINAL_CHUNK', {
          seat_id: seat.id,
          stream: 'stdout',
          chunk: content + '\n',
        });
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary
          );
        }
      }

      return content;
    }

    throw new Error(`Unknown HTTP provider: ${cliToRun}`);
  } finally {
    activeProcesses.delete(seat.id);
  }
}

async function runSingleCliProcess({
  team,
  seat,
  cliToRun,
  useExistingSession,
  promptToSend,
  workDir,
  mcpConfigPath,
  env,
  taskId,
  appConfig,
}) {
  if (cliToRun === 'ollama' || cliToRun === 'nvidia') {
    return runHttpProviderProcess({
      team,
      seat,
      cliToRun,
      promptToSend,
      taskId,
      appConfig,
    });
  }

  let collectedText = '';
  const cliModelArg = cliToRun === seat.cli ? resolveCliModelArg(cliToRun, seat.model) : '';

  await new Promise((resolve, reject) => {
    let child;

    if (cliToRun === 'agy') {
      // Antigravity CLI 1.4.8+ with stream-json and closed stdin
      const agyExe = 'C:\\Users\\abodur\\AppData\\Local\\agy\\bin\\agy.exe';
      const cmd = fs.existsSync(agyExe) ? agyExe : 'agy';
      const args = [
        '--dangerously-skip-permissions',
        '--output-format',
        'stream-json',
      ];
      if (useExistingSession && seat.session_id) {
        args.push('--conversation', seat.session_id);
      } else if (useExistingSession) {
        args.push('--continue');
      }
      if (cliModelArg) {
        args.push('--model', cliModelArg);
      }
      args.push('-p', promptToSend);

      child = spawn(cmd, args, {
        cwd: workDir,
        env,
        windowsHide: true,
      });
      // Immediately close stdin so agy never waits on stdin EOF
      child.stdin.end();
    } else if (cliToRun === 'claude') {
      // Claude Code CLI with stream-json and stdin prompt
      const cmdParts = [
        'claude',
        useExistingSession && seat.session_id
          ? `--resume "${seat.session_id}"`
          : useExistingSession
          ? '-c'
          : '',
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--dangerously-skip-permissions',
        fs.existsSync(mcpConfigPath) ? `--mcp-config "${mcpConfigPath}"` : '',
        cliModelArg ? `--model "${cliModelArg}"` : '',
      ]
        .filter(Boolean)
        .join(' ');

      child = spawn('pwsh', ['-NoProfile', '-Command', cmdParts], {
        cwd: workDir,
        env,
        windowsHide: true,
      });
      child.stdin.write(promptToSend, 'utf8');
      child.stdin.end();
    } else if (cliToRun === 'codex') {
      // OpenAI Codex CLI with --json and stdin prompt
      const resumeArg =
        useExistingSession && seat.session_id
          ? `resume "${seat.session_id}"`
          : useExistingSession
          ? 'resume --last'
          : '';
      const subCmd = resumeArg
        ? `codex exec ${resumeArg} --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -`
        : [
            'codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check',
            cliModelArg ? `-m "${cliModelArg}"` : '',
            '-',
          ]
            .filter(Boolean)
            .join(' ');

      child = spawn('pwsh', ['-NoProfile', '-Command', subCmd], {
        cwd: workDir,
        env,
        windowsHide: true,
      });
      child.stdin.write(promptToSend, 'utf8');
      child.stdin.end();
    } else {
      reject(new Error(`Unsupported CLI: ${cliToRun}`));
      return;
    }

    activeProcesses.set(seat.id, child);
    let stdoutBuffer = '';
    let agyTranscriptTimer = null;
    const seenAgySteps = new Set();

    const startAgyTranscriptTailer = (convId) => {
      if (!convId || agyTranscriptTimer) return;
      const home = process.env.USERPROFILE || 'C:\\Users\\abodur';
      const transcriptPath = path.join(
        home,
        '.gemini',
        'antigravity-cli',
        'brain',
        convId,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );

      agyTranscriptTimer = setInterval(() => {
        try {
          if (!fs.existsSync(transcriptPath)) return;
          const raw = fs.readFileSync(transcriptPath, 'utf8');
          const lines = raw.split(/\r?\n/).filter(Boolean);
          for (const l of lines) {
            const step = JSON.parse(l);
            if (seenAgySteps.has(step.step_index)) continue;
            seenAgySteps.add(step.step_index);

            if (step.type === 'PLANNER_RESPONSE') {
              if (step.thinking) {
                setSeatStatus(seat.id, 'RUNNING', `💭 Thinking: ${step.thinking.slice(0, 55)}...`);
                emitLog(
                  team.id,
                  seat.id,
                  taskId,
                  'THOUGHT',
                  `💭 ${step.thinking.slice(0, 220)}`,
                  step.thinking
                );
              }
              if (Array.isArray(step.tool_calls)) {
                for (const tc of step.tool_calls) {
                  const argsShort = JSON.stringify(tc.args || {}).slice(0, 90);
                  setSeatStatus(seat.id, 'RUNNING', `🛠️ Tool: ${tc.name}`);
                  emitLog(
                    team.id,
                    seat.id,
                    taskId,
                    'TOOL_CALL',
                    `🛠️ ${tc.name} (${argsShort})`,
                    JSON.stringify(tc, null, 2)
                  );
                }
              }
            }
          }
        } catch {}
      }, 900);
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      if (cliToRun === 'agy' && trimmed.startsWith('{')) {
        try {
          const evt = JSON.parse(trimmed);
          if (evt.event === 'init' && evt.conversation_id) {
            startAgyTranscriptTailer(evt.conversation_id);
          }
          handleAgyStreamEvent(team.id, seat, taskId, evt, (txt, replaceAll = false) => {
            if (replaceAll) {
              if (!collectedText.trim()) collectedText = txt;
            } else {
              collectedText += txt;
            }
          });
          return;
        } catch {
          // Fallthrough to plain text
        }
      }

      if (cliToRun === 'claude' && trimmed.startsWith('{')) {
        try {
          const evt = JSON.parse(trimmed);
          handleClaudeStreamEvent(team.id, seat, taskId, evt, (txt, replaceAll = false) => {
            if (replaceAll) {
              if (!collectedText.trim()) collectedText = txt;
            } else {
              collectedText += txt + '\n';
            }
          });
          return;
        } catch {
          // Fallthrough to plain text
        }
      }

      if (cliToRun === 'codex' && trimmed.startsWith('{')) {
        try {
          const evt = JSON.parse(trimmed);
          handleCodexStreamEvent(team.id, seat, taskId, evt, (txt) => {
            collectedText += txt + '\n';
          });
          return;
        } catch {
          // Fallthrough to plain text
        }
      }

      collectedText += line + '\n';
      emitLog(team.id, seat.id, taskId, 'STDOUT', line.slice(0, 220), line);
    };

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      broadcast(team.id, 'TERMINAL_CHUNK', {
        seat_id: seat.id,
        stream: 'stdout',
        chunk: str,
      });

      stdoutBuffer += str;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const l of lines) {
        handleLine(l);
      }
    });

    child.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      broadcast(team.id, 'TERMINAL_CHUNK', {
        seat_id: seat.id,
        stream: 'stderr',
        chunk: str,
      });
      const clean = str.trim();
      if (
        clean &&
        !clean.includes('ExperimentalWarning') &&
        !clean.includes('failed to refresh available models') &&
        !clean.includes('rmcp::transport::worker')
      ) {
        emitLog(team.id, seat.id, taskId, 'STDERR', clean.slice(0, 200), clean);
      }
    });

    child.on('error', (err) => {
      if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
      activeProcesses.delete(seat.id);
      reject(err);
    });

    child.on('close', (code) => {
      if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer);
      }
      activeProcesses.delete(seat.id);
      resolve(code);
    });
  });

  return collectedText;
}

function handleAgyStreamEvent(teamId, seat, taskId, evt, appendText) {
  if (evt.event === 'init') {
    const convId = evt.conversation_id || '';
    setSeatStatus(seat.id, 'RUNNING', '🚀 Antigravity session started...', {
      session_id: convId || undefined,
      model: seat.model || 'gemini-4-argon-high',
    });
  } else if (evt.event === 'step_update' && evt.step_update) {
    const su = evt.step_update;
    if (su.text_delta) {
      appendText(su.text_delta, false);
      if (su.text_delta.trim()) {
        setSeatStatus(seat.id, 'RUNNING', '✍️ Generating response (AGY)...');
      }
    }
  } else if (evt.event === 'result' && evt.result) {
    if (typeof evt.result.response === 'string' && evt.result.response.trim()) {
      appendText(evt.result.response, true);
      const cleanSummary = evt.result.response
        .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
        .trim();
      if (cleanSummary) {
        emitLog(
          teamId,
          seat.id,
          taskId,
          'RESPONSE',
          `✅ Response completed (${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''})`,
          cleanSummary
        );
      }
    }
  }
}

function handleClaudeStreamEvent(teamId, seat, taskId, evt, appendText) {
  if (evt.type === 'system' && evt.subtype === 'init') {
    setSeatStatus(seat.id, 'RUNNING', `🟣 Claude (${evt.model || 'opus'}) active...`, {
      session_id: evt.session_id || undefined,
      model: evt.model || seat.model || 'claude-opus-5-5',
    });
  } else if (evt.type === 'assistant' && evt.message?.content) {
    const detectedModel = evt.message.model || undefined;
    for (const block of evt.message.content) {
      if (block.type === 'thinking' && block.thinking) {
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking...`, { model: detectedModel });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${block.thinking.slice(0, 260)}`,
          block.thinking
        );
      } else if (block.type === 'tool_use') {
        const toolSummary = `🛠️ Tool: ${block.name}`;
        setSeatStatus(seat.id, 'RUNNING', toolSummary, { model: detectedModel });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'TOOL_CALL',
          `${toolSummary} (${JSON.stringify(block.input || {}).slice(0, 160)})`,
          JSON.stringify(block, null, 2)
        );
      } else if (block.type === 'text' && block.text) {
        appendText(block.text, false);
        setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response...`, { model: detectedModel });
        const cleanTxt = block.text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanTxt) {
          emitLog(
            teamId,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
            cleanTxt
          );
        }
      }
    }
  } else if (evt.type === 'result' && evt.result) {
    if (typeof evt.result === 'string') {
      appendText(evt.result, true);
    }
  }
}

function handleCodexStreamEvent(teamId, seat, taskId, evt, appendText) {
  if (evt.type === 'thread.started' && evt.thread_id) {
    setSeatStatus(seat.id, 'RUNNING', '🟢 Codex session started...', {
      session_id: evt.thread_id,
      model: seat.model || 'o4-mini',
    });
    return;
  }

  const item = evt.item || evt;
  const type = item.type || evt.type || '';
  if (type === 'error') return;

  if (type.includes('reasoning') || type === 'thought') {
    const text = item.text || item.summary || JSON.stringify(item);
    setSeatStatus(seat.id, 'RUNNING', `💭 Reasoning...`);
    emitLog(teamId, seat.id, taskId, 'THOUGHT', `💭 ${String(text).slice(0, 260)}`, String(text));
  } else if (type.includes('command_execution') || type.includes('tool') || item.command) {
    const cmdStr = Array.isArray(item.command) ? item.command.join(' ') : item.command || item.name || type;
    setSeatStatus(seat.id, 'RUNNING', `🛠️ Command: ${String(cmdStr).slice(0, 60)}`);
    emitLog(
      teamId,
      seat.id,
      taskId,
      'TOOL_CALL',
      `🛠️ ${String(cmdStr).slice(0, 180)}`,
      JSON.stringify(evt, null, 2)
    );
  } else if (type === 'agent_message' || type === 'message' || item.text) {
    const text = String(item.text || item.content || '');
    if (text) {
      appendText(text);
      setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response (Codex)...`);
      const cleanTxt = text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
      if (cleanTxt) {
        emitLog(
          teamId,
          seat.id,
          taskId,
          'RESPONSE',
          `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
          cleanTxt
        );
      }
    }
  }
}

function extractRigActions(text) {
  const actions = [];
  const regex = /<rig-action>([\s\S]*?)<\/rig-action>/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].trim();
    try {
      actions.push(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON inside tag
    }
  }
  return actions;
}

/**
 * Central handler for all Team-Bus orchestration actions (called via MCP, rig-bus CLI, or <rig-action> blocks)
 */
export async function processBusCommand(payload) {
  const { command, team_id, from_seat_id } = payload;
  const team = getTeamById(team_id);
  if (!team) throw new Error(`Team not found: ${team_id}`);

  const seats = getTeamSeats(team.id);
  const leadSeat = seats.find((s) => s.is_lead) || seats[0];
  const senderSeat = getSeatById(from_seat_id) || leadSeat;

  // 1. ASSIGN TASK (Lead Manager -> Worker Seat)
  if (command === 'assign-task' || command === 'assign_task') {
    const targetSeat = getSeatById(payload.to_seat_id);
    if (!targetSeat) {
      throw new Error(`Target seat not found: ${payload.to_seat_id}`);
    }

    const taskId = uid('task');
    const now = nowIso();
    db.prepare(
      `INSERT INTO tasks (id, team_id, parent_task_id, assigned_seat_id, created_by_seat_id, title, description, acceptance_criteria, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?)`
    ).run(
      taskId,
      team.id,
      payload.parent_task_id || null,
      targetSeat.id,
      senderSeat.id,
      payload.title || 'New Task',
      payload.description || '',
      payload.acceptance_criteria || '',
      now,
      now
    );

    const task = getTaskById(taskId);
    broadcast(team.id, 'TASK_UPDATED', task);

    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: targetSeat.id,
      message_type: 'TASK_ASSIGN',
      content: `📋 **Task Assigned (${targetSeat.name}):** ${task.title}\n\n${task.description}`,
      metadata: { task_id: taskId, to_seat_id: targetSeat.id },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `📋 Manager -> ${targetSeat.name} assigned task: "${task.title}"`
    );

    // Automatically wake up the worker CLI seat to execute the task
    const workerPrompt = `# 📋 NEW TASK ASSIGNED TO YOU BY TEAM MANAGER (${senderSeat.name})
- **Task ID (\`task_id\`):** \`${task.id}\`
- **Title:** ${task.title}
- **Detailed Description:**
${task.description}
${task.acceptance_criteria ? `\n- **Acceptance Criteria:**\n${task.acceptance_criteria}` : ''}

Please begin working within your area of expertise.
- If anything is ambiguous or requires clarification, do not guess; ask your manager using \`<rig-action>{"command":"ask-manager","task_id":"${task.id}","question":"...","context":"..."}</rig-action>\`.
- When you complete the task, report back to your manager using \`<rig-action>{"command":"submit-report","task_id":"${task.id}","summary":"...","changed_files":[...]}</rig-action>\`.`;

    enqueueSeatTurn(targetSeat.id, workerPrompt, {
      taskId: task.id,
      actionLabel: `Task: ${task.title.slice(0, 45)}`,
    });

    return { ok: true, task };
  }

  // 2. ASK MANAGER (Worker Seat -> Lead Manager)
  if (command === 'ask-manager' || command === 'ask_manager') {
    const questionId = uid('q');
    const now = nowIso();
    const taskId = payload.task_id || '';
    const options = Array.isArray(payload.options) ? payload.options : [];

    db.prepare(
      `INSERT INTO questions (id, team_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'PENDING_MANAGER', ?)`
    ).run(
      questionId,
      team.id,
      taskId,
      senderSeat.id,
      leadSeat.id,
      payload.question,
      payload.context || '',
      JSON.stringify(options),
      now
    );

    if (taskId) {
      db.prepare(`UPDATE tasks SET status = 'BLOCKED_MANAGER', updated_at = ? WHERE id = ?`).run(
        now,
        taskId
      );
      broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId));
    }

    setSeatStatus(senderSeat.id, 'WAITING_MANAGER', `❓ Waiting for Manager reply (${questionId})`);

    const questionObj = getQuestionById(questionId);
    broadcast(team.id, 'QUESTION_UPDATED', questionObj);

    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: leadSeat.id,
      message_type: 'QUESTION',
      content: `❓ **${senderSeat.name} asks Manager:**\n${payload.question}${
        payload.context ? `\n\n*Context:* ${payload.context}` : ''
      }`,
      metadata: { question_id: questionId, task_id: taskId },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `❓ ${senderSeat.name} asked Manager: "${payload.question.slice(0, 90)}"`
    );

    // Automatically wake up Lead Manager to evaluate the worker's question
    const managerPrompt = `# ❓ QUESTION FROM WORKER AGENT (${senderSeat.name} - \`${senderSeat.id}\`)
- **Question ID (\`question_id\`):** \`${questionId}\`
- **Related Task ID (\`task_id\`):** \`${taskId || 'None'}\`
- **Asking Specialist:** ${senderSeat.name} (${senderSeat.role}, CLI: \`${senderSeat.cli}\`)
- **Question:** ${payload.question}
- **Technical Context:** ${payload.context || 'Not specified'}
${options.length ? `- **Suggested Options:** ${options.join(' | ')}` : ''}

## Make a Decision:
1. **If you know the technical/architectural answer**, reply directly to the worker agent:
\`\`\`xml
<rig-action>
{"command":"answer-agent","question_id":"${questionId}","answer":"Your clear technical answer and instructions..."}
</rig-action>
\`\`\`
2. **If this question requires a Product Owner (User) decision**, escalate it to the User:
\`\`\`xml
<rig-action>
{"command":"escalate-user","question_id":"${questionId}","question":"${payload.question.replace(/"/g, '\\"')}","context":"${senderSeat.name} asks: ${(payload.context || '').replace(/"/g, '\\"')}","options":${JSON.stringify(options)}}
</rig-action>
\`\`\``;

    enqueueSeatTurn(leadSeat.id, managerPrompt, {
      taskId,
      actionLabel: `Evaluating question from ${senderSeat.name}`,
    });

    return { ok: true, question: questionObj };
  }

  // 3. ANSWER AGENT (Lead Manager -> Worker Seat)
  if (command === 'answer-agent' || command === 'answer_agent') {
    const q = getQuestionById(payload.question_id);
    if (!q) throw new Error(`Question not found: ${payload.question_id}`);

    const now = nowIso();
    db.prepare(
      `UPDATE questions SET manager_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ?`
    ).run(payload.answer, now, q.id);

    if (q.task_id) {
      db.prepare(`UPDATE tasks SET status = 'IN_PROGRESS', updated_at = ? WHERE id = ?`).run(
        now,
        q.task_id
      );
      broadcast(team.id, 'TASK_UPDATED', getTaskById(q.task_id));
    }

    const updatedQ = getQuestionById(q.id);
    broadcast(team.id, 'QUESTION_UPDATED', updatedQ);

    const workerSeat = getSeatById(q.from_seat_id);
    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: leadSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: q.from_seat_id,
      message_type: 'ANSWER',
      content: `💡 **Manager (${leadSeat.name}) -> ${workerSeat?.name || q.from_seat_id} Reply:**\n${payload.answer}`,
      metadata: { question_id: q.id, task_id: q.task_id },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);

    emitLog(
      team.id,
      leadSeat.id,
      q.task_id,
      'BUS_ACTION',
      `💡 Manager answered ${workerSeat?.name || q.from_seat_id}'s question`
    );

    if (workerSeat) {
      const resumePrompt = `# 💡 TEAM MANAGER (${leadSeat.name}) REPLIED TO YOUR QUESTION
- **Question ID:** \`${q.id}\`
- **Your Question:** ${q.question_text}
- **Manager's Reply & Instructions:**
${payload.answer}

Please continue working on your task (\`${q.task_id}\`) accordingly and report back when finished using \`<rig-action>{"command":"submit-report","task_id":"${q.task_id}","summary":"..."}</rig-action>\`.`;

      enqueueSeatTurn(workerSeat.id, resumePrompt, {
        taskId: q.task_id,
        actionLabel: `Resuming with Manager reply`,
      });
    }

    return { ok: true, question: updatedQ };
  }

  // 4. ESCALATE TO USER (Lead Manager -> User)
  if (command === 'escalate-user' || command === 'escalate_to_user') {
    const now = nowIso();
    let qId = payload.question_id;
    const options = Array.isArray(payload.options) ? payload.options : [];

    if (qId && getQuestionById(qId)) {
      db.prepare(
        `UPDATE questions SET escalated_to_user = 1, question_text = ?, context_text = ?, options_json = ?, status = 'ESCALATED_TO_USER' WHERE id = ?`
      ).run(
        payload.question,
        payload.context || '',
        JSON.stringify(options),
        qId
      );
    } else {
      qId = uid('q');
      db.prepare(
        `INSERT INTO questions (id, team_id, task_id, from_seat_id, to_seat_id, escalated_to_user, question_text, context_text, options_json, status, created_at)
         VALUES (?, ?, ?, ?, 'USER', 1, ?, ?, ?, 'ESCALATED_TO_USER', ?)`
      ).run(
        qId,
        team.id,
        payload.task_id || '',
        leadSeat.id,
        payload.question,
        payload.context || '',
        JSON.stringify(options),
        now
      );
    }

    const updatedQ = getQuestionById(qId);
    broadcast(team.id, 'QUESTION_UPDATED', updatedQ);
    setSeatStatus(leadSeat.id, 'WAITING_USER', `🔔 Waiting for User reply (${qId})`);

    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: leadSeat.id,
      recipient_type: 'USER',
      message_type: 'ESCALATION',
      content: `🔔 **Team Manager asks You:**\n${payload.question}${
        payload.context ? `\n\n*Context:* ${payload.context}` : ''
      }`,
      metadata: { question_id: qId, options },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);

    emitLog(
      team.id,
      leadSeat.id,
      updatedQ.task_id,
      'BUS_ACTION',
      `🔔 Manager escalated question to User: "${payload.question.slice(0, 90)}"`
    );

    return { ok: true, question: updatedQ };
  }

  // 5. SUBMIT REPORT (Worker Seat -> Lead Manager)
  if (command === 'submit-report' || command === 'submit_report') {
    const now = nowIso();
    const taskId = payload.task_id || '';
    const changedFiles = Array.isArray(payload.changed_files)
      ? payload.changed_files
      : getGitStatusSummary(senderSeat.worktree_path);

    if (taskId && getTaskById(taskId)) {
      db.prepare(
        `UPDATE tasks SET status = 'COMPLETED', report_summary = ?, changed_files = ?, updated_at = ? WHERE id = ?`
      ).run(payload.summary || '', JSON.stringify(changedFiles), now, taskId);
      broadcast(team.id, 'TASK_UPDATED', getTaskById(taskId));
    }

    setSeatStatus(senderSeat.id, 'IDLE', '✅ Task completed and reported');

    const msg = insertMessage({
      team_id: team.id,
      sender_type: 'SEAT',
      sender_seat_id: senderSeat.id,
      recipient_type: 'SEAT',
      recipient_seat_id: leadSeat.id,
      message_type: 'REPORT',
      content: `✅ **${senderSeat.name} Submitted Report:**\n${payload.summary}`,
      metadata: { task_id: taskId, changed_files: changedFiles },
    });
    broadcast(team.id, 'NEW_MESSAGE', msg);

    emitLog(
      team.id,
      senderSeat.id,
      taskId,
      'BUS_ACTION',
      `✅ ${senderSeat.name} submitted completion report to Manager`
    );

    // Notify Lead Manager to review the worker's report
    const taskObj = taskId ? getTaskById(taskId) : null;
    const reviewPrompt = `# ✅ WORKER AGENT (${senderSeat.name} - \`${senderSeat.id}\`) SUBMITTED A COMPLETION REPORT
- **Task ID:** \`${taskId || 'General'}\`
- **Task Title:** ${taskObj?.title || 'Not specified'}
- **Specialist:** ${senderSeat.name} (${senderSeat.role}, CLI: \`${senderSeat.cli}\`)
- **Modified Files:** ${changedFiles.length ? changedFiles.join(', ') : 'None / Not specified'}
- **Report Summary:**
${payload.summary}

## Next Steps:
1. If there is a follow-up or dependent task for another specialist seat (e.g., Frontend, Backend, or QA/Review), assign it via \`<rig-action>{"command":"assign-task",...}</rig-action>\`.
2. If all tasks for the user's goal are complete, provide a clear final summary to the User (Product Owner).`;

    enqueueSeatTurn(leadSeat.id, reviewPrompt, {
      taskId,
      actionLabel: `Reviewing report from ${senderSeat.name}`,
    });

    return { ok: true };
  }

  // 6. STATUS QUERY
  if (command === 'status') {
    return {
      ok: true,
      team,
      seats: getTeamSeats(team.id),
      tasks: getTeamTasks(team.id),
      questions: getTeamQuestions(team.id),
    };
  }

  throw new Error(`Unknown bus command: ${command}`);
}

/**
 * Handles when the User answers an escalated question in the Web Dashboard
 */
export async function handleUserQuestionAnswer(questionId, userAnswer) {
  const q = getQuestionById(questionId);
  if (!q) throw new Error(`Question not found: ${questionId}`);
  const team = getTeamById(q.team_id);
  const seats = getTeamSeats(team.id);
  const leadSeat = seats.find((s) => s.is_lead) || seats[0];

  const now = nowIso();
  db.prepare(
    `UPDATE questions SET user_answer = ?, status = 'ANSWERED', answered_at = ? WHERE id = ?`
  ).run(userAnswer, now, q.id);

  const updatedQ = getQuestionById(q.id);
  broadcast(team.id, 'QUESTION_UPDATED', updatedQ);

  const msg = insertMessage({
    team_id: team.id,
    sender_type: 'USER',
    recipient_type: 'SEAT',
    recipient_seat_id: leadSeat.id,
    message_type: 'ANSWER',
    content: `👤 **User Answer (${q.id}):**\n${userAnswer}`,
    metadata: { question_id: q.id },
  });
  broadcast(team.id, 'NEW_MESSAGE', msg);

  const originSeat = getSeatById(q.from_seat_id);

  // Wake up Lead Manager so it can route the user's answer to the waiting worker (or act on it)
  const promptForLead = `# 👤 USER ANSWERED ESCALATED QUESTION
- **Question ID (\`question_id\`):** \`${q.id}\`
- **Question:** ${q.question_text}
- **Originally Asked By:** ${originSeat ? `${originSeat.name} (\`${originSeat.id}\`)` : leadSeat.name}
- **Product Owner's (User) Answer:**
${userAnswer}

${
  originSeat && originSeat.id !== leadSeat.id
    ? `Please forward this decision to **${originSeat.name}** (\`${originSeat.id}\`) by emitting:\n\`\`\`xml\n<rig-action>\n{"command":"answer-agent","question_id":"${q.id}","answer":"..."}\n</rig-action>\n\`\`\``
    : `Please proceed with task delegation or execution according to the User's answer.`
}`;

  enqueueSeatTurn(leadSeat.id, promptForLead, {
    taskId: q.task_id,
    actionLabel: `Forwarding user decision to team`,
  });

  return updatedQ;
}
