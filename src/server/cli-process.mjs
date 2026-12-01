/**
 * CLI / HTTP provider process execution: model normalisation, spawn argv, stream parsers,
 * and <rig-action> extraction. Takes shared state from runtime.mjs only.
 */

import {
  spawn,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  uid,
  PROVIDER_MODEL_CATALOG,
  AGY_MODEL_ALIASES,
  defaultModelForCli,
  getAppConfig,
  getTeamMessages,
} from './db.mjs';
import {
  assertSafeModel,
  assertSafeSessionId,
} from './security.mjs';
import {
  resolveWindowsCliSpawn,
  killProcessTree,
  assertRealCliAllowed,
} from './cli-runner.mjs';
import {
  turnKey,
  activeProcesses,
  broadcast,
  emitLog,
  setSeatStatus,
  trackPendingKill,
} from './runtime.mjs';
import { assertInside } from './workspace.mjs';
import { PERMISSION_MODES, seatConfinement } from './permission-modes.mjs';

const noop = () => {};

const AGY_FAILURE_MAX_LENGTH = 400;
const AGY_FAILURE_PATTERNS = [
  /no longer supported/i,
  /please run "?agy update"?/i,
  /failed to start conversation/i,
];

/**
 * agy reports some of its own failures as a normal exit-0 `result`. Only a short text that matches
 * one of those messages counts; a long answer that merely mentions the phrase is agent output.
 * Applies to agy `result.response` only — never to claude/codex text, never to login phrases.
 */
export function isAgyCliFailureText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length > AGY_FAILURE_MAX_LENGTH) return false;
  return AGY_FAILURE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * agy in a restricted permission mode auto-denies tools it cannot prompt for in headless mode and
 * says so with this line. That is the mode working as configured, not a provider failure.
 */
export function isPermissionModeDenial(text) {
  return /permission that headless mode cannot prompt for/i.test(String(text ?? ''));
}

// Non-fatal codex stream error events are logged with at most this many characters.
const CODEX_WARNING_LOG_MAX = 300;

// After the child exits, wait this long for 'close' (all stdio closed) before giving up on the
// pipes: a grandchild that inherited stdout must not hold the turn open.
const CLOSE_GRACE_AFTER_EXIT_MS = 2000;

// S16: the agent answer kept in memory per attempt stops growing here (measured in UTF-16 string
// length, not bytes). The marker is appended once when the cap is hit.
export const COLLECTED_TEXT_CAP = 4 * 1024 * 1024;
export const COLLECTED_TEXT_TRUNCATION_MARK = '\n[output truncated at 4 MB]\n';

// A stdout line is split on newlines only. One longer than this (UTF-16 string length) is dropped
// as a whole and the reader resynchronises at the next newline.
export const MAX_STREAM_LINE_CHARS = 8 * 1024 * 1024;
// What one tool event stores as its activity-log detail (the full event can be megabytes).
const TOOL_EVENT_DETAIL_MAX = 100_000;
const truncateDetail = (text) =>
  text.length > TOOL_EVENT_DETAIL_MAX ? `${text.slice(0, TOOL_EVENT_DETAIL_MAX)}\n[detail truncated]` : text;

const INVALID_MODEL_NAMES = new Set([
  '<synthetic>',
  'synthetic',
  'unknown',
  'none',
  'null',
  'undefined',
]);

export function isValidRealModel(modelName) {
  if (!modelName || typeof modelName !== 'string') return false;
  const trimmed = modelName.trim();
  if (!trimmed) return false;
  if (INVALID_MODEL_NAMES.has(trimmed.toLowerCase())) return false;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return false;
  return true;
}

export function isCliErrorOutput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower.includes('no longer supported') ||
    lower.includes('please run "agy update"') ||
    lower.includes('failed to authenticate') ||
    lower.includes('oauth session expired') ||
    lower.includes('oauth token has expired') ||
    lower.includes('authentication_error') ||
    lower.includes('not logged in') ||
    lower.includes('please log in') ||
    lower.includes('please run claude auth login') ||
    lower.includes('please run codex login') ||
    lower.includes('failed to start conversation: backend returned an empty conversation id') ||
    /api error:\s*401\b/i.test(trimmed) ||
    /^error:\s*failed to start conversation/i.test(trimmed)
  );
}

/**
 * Normalizes model IDs for CLI tools so invalid/legacy display strings never break CLI invocation
 */
function resolveCliModelArg(cliToRun, rawModel) {
  const m = String(rawModel || '').trim();
  if (!m) return '';
  if (cliToRun === 'agy') {
    if (Object.hasOwn(AGY_MODEL_ALIASES, m)) return AGY_MODEL_ALIASES[m];
    return PROVIDER_MODEL_CATALOG.agy.includes(m) ? m : 'gemini-4-neon-high';
  }
  if (cliToRun === 'codex') {
    if (m === 'codex-o3' || m === 'codex-default' || m === 'default') return '';
    return assertSafeModel(m);
  }
  return assertSafeModel(m);
}

export { PERMISSION_MODES, seatConfinement };

/** Returns `mode` when it is one of PERMISSION_MODES (exact, lowercase); anything else → 'bypass'. */
export function normalizePermissionMode(mode) {
  return PERMISSION_MODES.includes(mode) ? mode : 'bypass';
}

// Claude: acceptEdits keeps the file tools inside the working folder; Bash / PowerShell are allowed
// explicitly (measured: the agent can then commit and run build commands) and so is the team bus.
const CLAUDE_CONFINED_FLAGS = Object.freeze([
  '--permission-mode',
  'acceptEdits',
  '--permission-prompts',
  'none',
  '--allowedTools',
  'Bash',
  'PowerShell',
  'mcp__team-bus',
]);

// G1 flag table (backend-contract.md). Each list replaces the CLI's bypass flag at the same position.
const PERMISSION_FLAGS = Object.freeze({
  claude: {
    bypass: ['--dangerously-skip-permissions'],
    guarded: CLAUDE_CONFINED_FLAGS,
    workspace: CLAUDE_CONFINED_FLAGS,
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
      // Deny rules override allow rules from the user's own Claude settings; dontAsk alone keeps them.
      '--disallowedTools',
      'Write',
      'Edit',
      'MultiEdit',
      'NotebookEdit',
      'Bash',
      'PowerShell',
    ],
  },
  // `-c` overrides rather than `-s`: `codex exec resume` does not accept `-s/--sandbox`.
  codex: {
    bypass: ['--dangerously-bypass-approvals-and-sandbox'],
    // Not confined (measured), so the same flags as bypass.
    guarded: ['--dangerously-bypass-approvals-and-sandbox'],
    // No `sandbox_workspace_write.network_access=true`: it breaks the shell on machines where the
    // Codex sandbox must change the firewall ("setup helper exited with status 1").
    workspace: ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"'],
    readonly: ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"'],
  },
  agy: {
    bypass: ['--dangerously-skip-permissions'],
    // agy can only work unconfined, so guarded = bypass. workspace / readonly keep their flags but
    // the orchestrator refuses those turns before spawning (see seatConfinement).
    guarded: ['--dangerously-skip-permissions'],
    workspace: ['--mode', 'accept-edits', '--sandbox'],
    readonly: ['--mode', 'plan', '--sandbox'],
  },
});

/**
 * Claude permission-rule path form: `//c/some/folder` (two slashes, lower-case drive letter,
 * forward slashes, no trailing slash). A non-Windows path `/srv/x` becomes `//srv/x`.
 */
export function toClaudePermissionPath(winPath) {
  let p = String(winPath ?? '').trim().replace(/\\/g, '/');
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(p);
  if (drive) {
    p = `//${drive[1].toLowerCase()}/${p.slice(drive[0].length)}`;
  } else if (p.startsWith('//')) {
    // UNC (`\\server\share`): already two slashes.
  } else if (p.startsWith('/')) {
    p = `/${p}`;
  }
  const lead = p.startsWith('//') ? '//' : '';
  const body = p.slice(lead.length).replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return lead + body;
}

// Comparable form for the "is the project inside this folder" test.
function comparablePath(p, caseInsensitive) {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return caseInsensitive ? s.toLowerCase() : s;
}

/**
 * Deny rules for claude's file tools (Read / Edit / Write). Pure.
 *  - `protectedDirs`: Read, Edit and Write are denied (the app's data folders).
 *  - `writeProtectedDirs`: only Edit and Write are denied (the app's own code).
 * A folder is skipped when `projectPath` equals it or lies inside it, so a project that lives in a
 * protected folder is not locked out of its own files (compared case-insensitively on Windows).
 * Measured with claude 2.1.332 in acceptEdits mode: `Read(//c/some/dir/**)` also stops `cat` /
 * `Get-Content` on files in that folder but not a script run in the shell. NOT measured: whether
 * the CLI honours these rules under `--dangerously-skip-permissions` (bypass); they are sent anyway.
 */
export function claudeDenyRules({
  protectedDirs = [],
  writeProtectedDirs = [],
  projectPath = '',
  platform = process.platform,
} = {}) {
  const winLike = (p) => platform === 'win32' || /^[A-Za-z]:[\\/]/.test(String(p ?? ''));
  const project = String(projectPath || '').trim();
  const outside = (dir) => {
    if (!project) return true;
    const ci = winLike(dir) || winLike(project);
    const d = comparablePath(dir, ci);
    const pr = comparablePath(project, ci);
    return !(pr === d || pr.startsWith(`${d}/`));
  };
  const rules = [];
  const seen = new Set();
  const add = (tool, dir) => {
    const rule = `${tool}(${toClaudePermissionPath(dir)}/**)`;
    if (!seen.has(rule)) {
      seen.add(rule);
      rules.push(rule);
    }
  };
  for (const dir of protectedDirs) {
    if (!dir || !outside(dir)) continue;
    for (const tool of ['Read', 'Edit', 'Write']) add(tool, dir);
  }
  for (const dir of writeProtectedDirs) {
    if (!dir || !outside(dir)) continue;
    for (const tool of ['Edit', 'Write']) add(tool, dir);
  }
  return rules;
}

/**
 * Builds the argv array (without the executable) for a native CLI spawn. Pure: no I/O, no globals.
 *
 * @param {'agy'|'claude'|'codex'} cli
 * @param {object} [opts]
 * @param {string[]} [opts.prefixArgs=[]] Args from the resolved spawn target (e.g. the .js entry of an npm shim).
 * @param {boolean} [opts.useExistingSession=false] Resume the seat's previous session; ignored
 *   (new session) when `sessionId` is empty.
 * @param {string} [opts.sessionId=''] Validated session/conversation id; only used when resuming.
 * @param {string} [opts.model=''] Normalised CLI model argument; omitted when empty.
 * @param {string} [opts.mcpConfigPath=''] claude only: MCP config path; pass '' when the file does not exist.
 * @param {string} [opts.promptArg=''] agy only: prompt text (or overflow-file instruction) passed as `-p <text>`.
 * @param {'guarded'|'bypass'|'workspace'|'readonly'} [opts.mode='bypass'] Permission mode (G1 flag table);
 *   any other value behaves as 'bypass', whose argv is unchanged from before permission modes.
 * @param {string[]} [opts.denyRules=[]] claude only, every mode: file-tool deny rules (claudeDenyRules),
 *   merged into the single `--disallowedTools` list.
 * @param {string[]} [opts.extraDirs=[]] claude only, guarded / workspace: each becomes `--add-dir <dir>`.
 * @returns {string[]}
 */
export function buildCliArgs(cli, opts = {}) {
  const {
    prefixArgs = [],
    useExistingSession = false,
    sessionId = '',
    model = '',
    mcpConfigPath = '',
    promptArg = '',
    mode = 'bypass',
    denyRules = [],
    extraDirs = [],
  } = opts;
  const normalizedMode = normalizePermissionMode(mode);
  let permissionFlags = PERMISSION_FLAGS[cli]?.[normalizedMode] || [];
  if (cli === 'claude' && Array.isArray(denyRules) && denyRules.length > 0) {
    // One --disallowedTools option only: readonly already ends with its own list, so append there.
    permissionFlags = permissionFlags.includes('--disallowedTools')
      ? [...permissionFlags, ...denyRules]
      : [...permissionFlags, '--disallowedTools', ...denyRules];
  }
  // S15: a resume needs a session id. Without one this is a new session: `-c`, `--continue` and
  // `--last` would pick up whatever session ran last in the cwd, which may not be this seat's.
  const resume = Boolean(useExistingSession && sessionId);

  if (cli === 'agy') {
    const args = [
      ...prefixArgs,
      ...permissionFlags,
      '--output-format',
      'stream-json',
    ];
    if (resume) {
      args.push('--conversation', sessionId);
    }
    if (model) {
      args.push('--model', model);
    }
    args.push('-p', promptArg);
    return args;
  }

  if (cli === 'claude') {
    const args = [...prefixArgs];
    if (resume) {
      args.push('--resume', sessionId);
    }
    args.push('-p', '--output-format', 'stream-json', '--verbose', ...permissionFlags);
    if (normalizedMode === 'guarded' || normalizedMode === 'workspace') {
      for (const dir of Array.isArray(extraDirs) ? extraDirs : []) {
        if (typeof dir === 'string' && dir) args.push('--add-dir', dir);
      }
    }
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath);
    }
    if (model) {
      args.push('--model', model);
    }
    return args;
  }

  if (cli === 'codex') {
    // Official syntax: codex exec [OPTIONS] [PROMPT] OR codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]
    const args = [...prefixArgs, 'exec'];
    if (resume) {
      args.push('resume');
    }
    args.push('--json', ...permissionFlags, '--skip-git-repo-check');
    if (model) {
      args.push('-m', model);
    }
    if (resume) {
      args.push(sessionId);
    }
    args.push('-');
    return args;
  }

  throw new Error(`Unsupported CLI: ${cli}`);
}

let cliResolverOverride = null;

/**
 * Test seam: `map` is `{ [cli]: { command, prefixArgs } }`; entries override the real resolver.
 * Pass `null` (or any non-object) to clear.
 */
export function setCliResolverForTest(map) {
  cliResolverOverride = map && typeof map === 'object' ? map : null;
}

/**
 * Resolves the spawn target for a native CLI, honouring the test override when set.
 */
export function resolveCliForSpawn(cli) {
  if (cliResolverOverride && Object.hasOwn(cliResolverOverride, cli) && cliResolverOverride[cli]) {
    return cliResolverOverride[cli];
  }
  // Under node:test only an installed override may be spawned (RIG_ALLOW_REAL_CLI=1 opts out).
  assertRealCliAllowed();
  return resolveWindowsCliSpawn(cli);
}

export function buildHttpMessages({
  teamId,
  projectId = '',
  seat,
  constitution = '',
  promptText = '',
  isFailover = false,
}) {
  const sysContent = isFailover
    ? `${constitution}\n\n[FAILOVER NOTICE: Running on tool-less HTTP provider — no local filesystem or shell tools are available. Do not claim edits you could not execute; ask your manager if file edits are required.]`
    : constitution;

  const messages = [];
  if (sysContent) {
    messages.push({ role: 'system', content: sysContent });
  }

  const recent = getTeamMessages(teamId, 40, projectId)
    .filter(
      (m) =>
        m.sender_seat_id === seat.id ||
        m.recipient_seat_id === seat.id ||
        (seat.is_lead && m.sender_type !== 'SYSTEM' && (m.sender_type === 'USER' || m.recipient_type === 'USER'))
    )
    .slice(-12);

  let charBudget = 16000;
  const historyMsgs = [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    const content = String(m.content || '').trim();
    if (!content) continue;
    if (content.length > charBudget && historyMsgs.length > 0) break;
    charBudget -= content.length;
    historyMsgs.unshift({
      role: m.sender_seat_id === seat.id ? 'assistant' : 'user',
      content,
    });
  }

  // Avoid duplicating the current prompt if it was just saved into `messages` (e.g. /chat)
  if (
    historyMsgs.length > 0 &&
    historyMsgs[historyMsgs.length - 1].role === 'user' &&
    historyMsgs[historyMsgs.length - 1].content === String(promptText || '').trim()
  ) {
    historyMsgs.pop();
  }

  messages.push(...historyMsgs);
  if (promptText) {
    messages.push({ role: 'user', content: promptText });
  }
  return messages;
}

async function runHttpProviderProcess({
  team,
  seat,
  projectId = '',
  cliToRun,
  isFailover = false,
  constitution = '',
  rawPromptText = '',
  promptToSend,
  taskId,
  appConfig,
  signal,
}) {
  const cfg = appConfig || getAppConfig({ includeSecrets: true });
  const provCfg = cfg.providers?.[cliToRun] || {};
  const modelToUse =
    cliToRun === seat.cli && seat.model
      ? seat.model
      : provCfg.default_model || defaultModelForCli(cliToRun);

  const messages = buildHttpMessages({
    teamId: team.id,
    projectId,
    seat,
    constitution,
    promptText: rawPromptText || promptToSend,
    isFailover,
  });

  const abortController = new AbortController();
  const onAbort = () => {
    try {
      abortController.abort(signal?.reason || new Error('Aborted'));
    } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const procKey = turnKey(seat.id, projectId);
  activeProcesses.set(procKey, {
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
        projectId,
        phase: 'TASK',
        ...(isFailover ? {} : { model: modelToUse }),
      });

      const res = await fetch(`${endpoint}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelToUse,
          messages,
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
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking (NVIDIA)...`, {
          projectId,
          phase: 'THOUGHT',
        });
        emitLog(
          team.id,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${thoughtText.slice(0, 240)}`,
          thoughtText,
          projectId
        );
      }

      if (content) {
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: content + '\n',
          },
          projectId
        );
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary,
            projectId
          );
        }
      }

      return content;
    }

    if (cliToRun === 'ollama') {
      const endpoint = String(provCfg.endpoint || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      setSeatStatus(seat.id, 'RUNNING', `🦙 Ollama (${modelToUse}) working...`, {
        projectId,
        phase: 'TASK',
        ...(isFailover ? {} : { model: modelToUse }),
      });

      // Try OpenAI-compatible /v1/chat/completions first, fallback to /api/chat
      let res = await fetch(`${endpoint}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelToUse,
          messages,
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
            messages,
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
            thoughtText,
            projectId
          );
        }
      }

      if (content) {
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: content + '\n',
          },
          projectId
        );
        const cleanSummary = content.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanSummary) {
          emitLog(
            team.id,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanSummary.slice(0, 240)}${cleanSummary.length > 240 ? '...' : ''}`,
            cleanSummary,
            projectId
          );
        }
      }

      return content;
    }

    throw new Error(`Unknown HTTP provider: ${cliToRun}`);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    activeProcesses.delete(procKey);
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** An all-null usage record: what a CLI that reports nothing contributes. */
export function emptyUsage() {
  return { input_tokens: null, output_tokens: null, cached_tokens: null, cost_usd: null };
}

/** Null-aware sum of usage records: a field stays null until some record reports it. */
export function addUsage(a, b) {
  const out = emptyUsage();
  for (const k of Object.keys(out)) {
    const x = num(a?.[k]);
    const y = num(b?.[k]);
    out[k] = x === null && y === null ? null : (x || 0) + (y || 0);
  }
  return out;
}

/**
 * Usage of one stream event, normalised across the CLIs. input_tokens never includes cached reads
 * (cached_tokens holds those), so input + cached is the whole prompt.
 *   claude result : usage.input_tokens + usage.cache_creation_input_tokens, cache_read_input_tokens,
 *                   usage.output_tokens, total_cost_usd
 *   codex turn.completed : usage.input_tokens - usage.cached_input_tokens (codex counts cached reads
 *                   inside input_tokens), usage.cached_input_tokens, usage.output_tokens; no cost
 *   agy result    : usage.input_tokens, usage.cache_read_tokens, usage.output_tokens; no cost
 * Returns null when the event carries no usage object.
 */
export function usageFromEvent(cli, evt) {
  const u = cli === 'agy' ? evt?.result?.usage : evt?.usage;
  if (!u || typeof u !== 'object') return null;
  if (cli === 'claude') {
    const input = num(u.input_tokens);
    const created = num(u.cache_creation_input_tokens);
    return {
      input_tokens: input === null && created === null ? null : (input || 0) + (created || 0),
      output_tokens: num(u.output_tokens),
      cached_tokens: num(u.cache_read_input_tokens),
      cost_usd: num(evt.total_cost_usd),
    };
  }
  if (cli === 'codex') {
    const input = num(u.input_tokens);
    const cached = num(u.cached_input_tokens);
    return {
      input_tokens: input === null ? null : Math.max(0, input - (cached || 0)),
      output_tokens: num(u.output_tokens),
      cached_tokens: cached,
      cost_usd: null,
    };
  }
  return {
    input_tokens: num(u.input_tokens),
    output_tokens: num(u.output_tokens),
    cached_tokens: num(u.cache_read_tokens),
    cost_usd: null,
  };
}

export async function runSingleCliProcess({
  team,
  seat,
  projectId = '',
  cliToRun,
  useExistingSession,
  isFailover = false,
  constitution = '',
  rawPromptText = '',
  promptToSend,
  workDir,
  seatMetaDir,
  mcpConfigPath,
  env,
  taskId,
  turnId = '',
  appConfig,
  signal,
  // 'bypass' | 'workspace' | 'readonly' (team mode, resolved by the caller); anything else → bypass.
  permissionMode = 'bypass',
  // claude only: file-tool deny rules (every mode) and extra folders (guarded / workspace).
  denyRules = [],
  extraDirs = [],
  // Idle timeout (S8 c): abort when no stdout/stderr chunk arrives for this long. 0 = off.
  idleTimeoutMs = 0,
  // Called once when the attempt ends (also when it throws) with the usage summed over its stream
  // events: { input_tokens, output_tokens, cached_tokens, cost_usd }, each a number or null. The
  // return value stays the reply text. The HTTP providers report no usage (they never call it).
  onUsage = null,
}) {
  if (cliToRun === 'ollama' || cliToRun === 'nvidia') {
    return runHttpProviderProcess({
      team,
      seat,
      projectId,
      cliToRun,
      isFailover,
      constitution,
      rawPromptText,
      promptToSend,
      taskId,
      appConfig,
      signal,
    });
  }

  let collectedText = '';
  let collectedTruncated = false;
  // Every write to collectedText goes through here so it never grows past COLLECTED_TEXT_CAP.
  const appendCollected = (txt) => {
    if (collectedTruncated) return;
    const str = String(txt ?? '');
    const room = COLLECTED_TEXT_CAP - collectedText.length;
    if (str.length <= room) {
      collectedText += str;
      return;
    }
    collectedText += str.slice(0, Math.max(0, room)) + COLLECTED_TEXT_TRUNCATION_MARK;
    collectedTruncated = true;
  };
  let attemptUsage = emptyUsage();
  const noteUsage = (evt) => {
    const u = usageFromEvent(cliToRun, evt);
    if (u) attemptUsage = addUsage(attemptUsage, u);
  };
  let collectedStderr = '';
  let plainStdoutDiagnostics = () => '';
  let streamErrorMsg = '';
  let lastCodexWarning = '';
  const normalizedMode = normalizePermissionMode(permissionMode);
  // agy in guarded mode runs with the bypass flags, so a denial there is a real failure.
  const restrictedAgy = cliToRun === 'agy' && (normalizedMode === 'workspace' || normalizedMode === 'readonly');
  // S8b: a failover attempt on another provider uses that provider's configured default model
  // (first catalog entry as fallback) instead of whatever the CLI's own default is.
  const failoverModelArg = () => {
    const configured =
      String(appConfig?.providers?.[cliToRun]?.default_model || '').trim() ||
      PROVIDER_MODEL_CATALOG[cliToRun]?.[0] ||
      '';
    try {
      return resolveCliModelArg(cliToRun, configured);
    } catch {
      return '';
    }
  };
  const cliModelArg =
    cliToRun === seat.cli ? resolveCliModelArg(cliToRun, seat.model) : failoverModelArg();
  let safeSessionId = '';
  if (useExistingSession && seat.session_id) {
    try {
      safeSessionId = assertSafeSessionId(seat.session_id);
    } catch {
      safeSessionId = '';
    }
  }
  const procKey = turnKey(seat.id, projectId);
  let promptOverflowFile = '';

  let exitCode = 0;
  try {
    exitCode = await new Promise((resolve, reject) => {
      let child;

      if (cliToRun === 'agy') {
        // Antigravity CLI 1.4.8+ with stream-json and closed stdin (shell-free spawn)
        const resolved = resolveCliForSpawn('agy');

        // Prevent hitting Windows CreateProcessW 32,767 char CLI arg limit
        let agyPromptArg = promptToSend;
        if (promptToSend.length > 16000) {
          const rigSeatsRoot = path.join(workDir, '.rig-seats');
          const metaDir = assertInside(
            rigSeatsRoot,
            seatMetaDir || path.join(rigSeatsRoot, team.id, seat.id)
          );
          fs.mkdirSync(metaDir, { recursive: true });
          promptOverflowFile = path.join(metaDir, `turn-${turnId || uid('p')}.md`);
          fs.writeFileSync(promptOverflowFile, promptToSend, 'utf8');
          agyPromptArg = `Read and follow all instructions in "${promptOverflowFile}" carefully.`;
        }
        const args = buildCliArgs('agy', {
          prefixArgs: resolved.prefixArgs,
          useExistingSession,
          sessionId: safeSessionId,
          model: cliModelArg,
          promptArg: agyPromptArg,
          mode: permissionMode,
        });

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        // A CLI that exits before reading stdin makes the pipe fail (EPIPE/EOF); the exit code decides.
        child.stdin.on('error', noop);
        // Immediately close stdin so agy never waits on stdin EOF
        child.stdin.end();
      } else if (cliToRun === 'claude') {
        // Claude Code CLI with stream-json and stdin prompt (shell-free spawn)
        const resolved = resolveCliForSpawn('claude');
        const args = buildCliArgs('claude', {
          prefixArgs: resolved.prefixArgs,
          useExistingSession,
          sessionId: safeSessionId,
          mcpConfigPath: fs.existsSync(mcpConfigPath) ? mcpConfigPath : '',
          model: cliModelArg,
          mode: permissionMode,
          denyRules,
          extraDirs,
        });

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        child.stdin.on('error', noop);
        child.stdin.write(promptToSend, 'utf8');
        child.stdin.end();
      } else if (cliToRun === 'codex') {
        // OpenAI Codex CLI with --json and stdin prompt (shell-free spawn)
        // Official syntax: codex exec [OPTIONS] [PROMPT] OR codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]
        const resolved = resolveCliForSpawn('codex');
        const args = buildCliArgs('codex', {
          prefixArgs: resolved.prefixArgs,
          useExistingSession,
          sessionId: safeSessionId,
          model: cliModelArg,
          mode: permissionMode,
        });

        child = spawn(resolved.command, args, {
          cwd: workDir,
          env,
          windowsHide: true,
          shell: false,
        });
        child.stdin.on('error', noop);
        child.stdin.write(promptToSend, 'utf8');
        child.stdin.end();
      } else {
        reject(new Error(`Unsupported CLI: ${cliToRun}`));
        return;
      }

      activeProcesses.set(procKey, child);
      let stdoutBuffer = '';
      let pendingPlain = '';
      let agyTranscriptTimer = null;
      let closeGraceTimer = null;
      let idleTimer = null;
      let settled = false;
      // Once a JSON event has been parsed, plain stdout lines are no longer error-checked by text.
      let jsonEventSeen = false;
      const plainStdoutTail = [];
      plainStdoutDiagnostics = () => plainStdoutTail.join('\n');
      const seenAgySteps = new Set();

      const cleanup = () => {
        if (agyTranscriptTimer) clearInterval(agyTranscriptTimer);
        agyTranscriptTimer = null;
        if (closeGraceTimer) clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
        stopIdleTimer();
        if (signal) signal.removeEventListener('abort', onAbort);
        if (activeProcesses.get(procKey) === child) activeProcesses.delete(procKey);
      };
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };

      // S8 (c): abort when neither stdout nor stderr produced a chunk for idleTimeoutMs.
      const idleMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0;
      function stopIdleTimer() {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
      }
      function onIdle() {
        idleTimer = null;
        if (settled) return;
        trackPendingKill(procKey, killProcessTree(child));
        const err = new Error(cliToRun + ' produced no output for ' + idleMs + ' ms (idle timeout)');
        err.code = 'IDLE_TIMEOUT';
        settle(reject, err);
      }
      function restartIdleTimer() {
        if (!idleMs || settled) return;
        stopIdleTimer();
        idleTimer = setTimeout(onIdle, idleMs);
      }

      function onAbort() {
        // Start the tree kill but do not wait for it: the queue must move on immediately. The
        // kill is recorded so the next attempt for this seat waits for it (M3).
        trackPendingKill(procKey, killProcessTree(child));
        settle(reject, signal?.reason || new Error('Aborted'));
      }
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      restartIdleTimer();

      const startAgyTranscriptTailer = (convId) => {
        if (!convId || agyTranscriptTimer) return;
        const home = os.homedir();
        const candidatePaths = [
          path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
          path.join(home, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
        ];

        let activeTranscriptPath = '';
        let byteOffset = 0;
        let lineRemainder = '';
        let polling = false;

        agyTranscriptTimer = setInterval(async () => {
          if (polling) return;
          polling = true;
          try {
            if (!activeTranscriptPath) {
              activeTranscriptPath = candidatePaths.find((p) => fs.existsSync(p)) || '';
            }
            if (!activeTranscriptPath) return;

            const stat = await fs.promises.stat(activeTranscriptPath).catch(() => null);
            if (!stat) return;
            if (stat.size < byteOffset) {
              byteOffset = 0;
              lineRemainder = '';
            }
            if (stat.size === byteOffset) return;

            const bytesToRead = stat.size - byteOffset;
            const buf = Buffer.allocUnsafe(bytesToRead);
            const fh = await fs.promises.open(activeTranscriptPath, 'r');
            try {
              const { bytesRead } = await fh.read(buf, 0, bytesToRead, byteOffset);
              byteOffset += bytesRead;
              // agy's stdout is often quiet mid-turn while its transcript grows: that is activity too.
              if (bytesRead > 0) restartIdleTimer();
              const chunk = lineRemainder + buf.subarray(0, bytesRead).toString('utf8');
              const lines = chunk.split(/\r?\n/);
              lineRemainder = lines.pop() || '';
              for (const l of lines) {
                if (!l.trim()) continue;
                const step = JSON.parse(l);
                if (seenAgySteps.has(step.step_index)) continue;
                seenAgySteps.add(step.step_index);

                if (step.type === 'PLANNER_RESPONSE') {
                  if (step.thinking) {
                    setSeatStatus(seat.id, 'RUNNING', `💭 Thinking: ${step.thinking.slice(0, 55)}...`, {
                      projectId,
                      phase: 'THOUGHT',
                    });
                    emitLog(
                      team.id,
                      seat.id,
                      taskId,
                      'THOUGHT',
                      `💭 ${step.thinking.slice(0, 220)}`,
                      step.thinking,
                      projectId
                    );
                  }
                  if (Array.isArray(step.tool_calls)) {
                    for (const tc of step.tool_calls) {
                      const argsShort = JSON.stringify(tc.args || {}).slice(0, 90);
                      setSeatStatus(seat.id, 'RUNNING', `🛠️ Tool: ${tc.name}`, {
                        projectId,
                        phase: 'TOOL',
                      });
                      emitLog(
                        team.id,
                        seat.id,
                        taskId,
                        'TOOL_CALL',
                        `🛠️ ${tc.name} (${argsShort})`,
                        JSON.stringify(tc, null, 2),
                        projectId
                      );
                    }
                  }
                }
              }
            } finally {
              await fh.close();
            }
          } catch {} finally {
            polling = false;
          }
        }, 900);
      };

      const onStreamError = (msg) => {
        if (!streamErrorMsg && msg) {
          streamErrorMsg = String(msg).trim();
        }
      };

      const seenCodexWarnings = new Set();
      const onCodexWarning = (msg) => {
        const text = String(msg || '').trim();
        if (!text) return;
        lastCodexWarning = text;
        if (seenCodexWarnings.has(text)) return;
        seenCodexWarnings.add(text);
        emitLog(team.id, seat.id, taskId, 'STDERR', text.slice(0, CODEX_WARNING_LOG_MAX), text, projectId);
      };

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        if (cliToRun === 'agy' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            jsonEventSeen = true;
            if (evt.event === 'init' && evt.conversation_id) {
              startAgyTranscriptTailer(evt.conversation_id);
            }
            // agy's result event repeats the per-step usage as a total; only the total counts.
            if (evt.event === 'result') noteUsage(evt);
            handleAgyStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt, replaceAll = false) => {
                if (replaceAll) {
                  if (!collectedText.trim()) {
                    collectedText = '';
                    appendCollected(txt);
                  }
                } else {
                  appendCollected(txt);
                }
              },
              projectId,
              isFailover,
              onStreamError
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        if (cliToRun === 'claude' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            jsonEventSeen = true;
            if (evt.type === 'result') noteUsage(evt);
            handleClaudeStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt, replaceAll = false) => {
                if (replaceAll) {
                  if (!collectedText.trim()) {
                    collectedText = '';
                    appendCollected(txt);
                  }
                } else {
                  appendCollected(txt + '\n');
                }
              },
              projectId,
              isFailover,
              onStreamError
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        if (cliToRun === 'codex' && trimmed.startsWith('{')) {
          try {
            const evt = JSON.parse(trimmed);
            jsonEventSeen = true;
            if (evt.type === 'turn.completed') noteUsage(evt);
            handleCodexStreamEvent(
              team.id,
              seat,
              taskId,
              evt,
              (txt) => {
                appendCollected(txt + '\n');
              },
              projectId,
              isFailover,
              onStreamError,
              onCodexWarning
            );
            return;
          } catch {
            // Fallthrough to plain text
          }
        }

        // Plain text is only an error signal before the CLI started speaking structured JSON;
        // afterwards it is agent output and may legitimately mention "please log in" etc.
        if (!jsonEventSeen && isCliErrorOutput(trimmed)) {
          onStreamError(trimmed);
        }
        // The reply is built from assistant-message events only. A line that is not a JSON event is
        // never part of it when the CLI speaks JSON: it is held back, and used as the reply only if
        // no JSON event ever arrives (a CLI that genuinely emits plain text).
        if (pendingPlain.length <= COLLECTED_TEXT_CAP) pendingPlain += line + '\n';
        // Diagnostics only (never the reply): the CLI may print its denial or fatal error as plain text.
        plainStdoutTail.push(trimmed.slice(0, 300));
        if (plainStdoutTail.length > 20) plainStdoutTail.shift();
        emitLog(team.id, seat.id, taskId, 'STDOUT', line.slice(0, 300), line.slice(0, 20_000), projectId);
      };

      // Splits stdout on newlines only (never on a chunk boundary or a size threshold). A line over
      // MAX_STREAM_LINE_CHARS is discarded whole; the reader resynchronises at the next newline.
      let discardingLine = false;
      let discardedChars = 0;
      const logSkippedLine = () => {
        emitLog(
          team.id,
          seat.id,
          taskId,
          'STDERR',
          `⚠️ ${cliToRun.toUpperCase()} output line of ${discardedChars} characters exceeded the ${MAX_STREAM_LINE_CHARS}-character line limit and was skipped (a tool output of that size is never part of the reply).`,
          '',
          projectId
        );
        discardingLine = false;
        discardedChars = 0;
      };
      const feedStdout = (str) => {
        let pos = 0;
        while (pos < str.length) {
          const nl = str.indexOf('\n', pos);
          const seg = nl === -1 ? str.slice(pos) : str.slice(pos, nl);
          if (discardingLine) {
            discardedChars += seg.length;
          } else {
            stdoutBuffer += seg;
            if (stdoutBuffer.length > MAX_STREAM_LINE_CHARS) {
              discardingLine = true;
              discardedChars = stdoutBuffer.length;
              stdoutBuffer = '';
            }
          }
          if (nl === -1) break;
          if (discardingLine) {
            logSkippedLine();
          } else {
            const completed = stdoutBuffer.endsWith('\r') ? stdoutBuffer.slice(0, -1) : stdoutBuffer;
            stdoutBuffer = '';
            handleLine(completed);
          }
          pos = nl + 1;
        }
      };

      // A stateful decoder per stream: a multi-byte character split across two chunks stays whole
      // (the decoder holds the partial bytes and emits any rest when the stream ends).
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      child.stdout.on('data', (chunk) => {
        // Late output from a process that was stopped must not touch seat state again.
        if (settled) return;
        restartIdleTimer();
        const str = String(chunk);
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stdout',
            chunk: str,
          },
          projectId
        );

        feedStdout(str);
      });

      child.stderr.on('data', (chunk) => {
        if (settled) return;
        restartIdleTimer();
        const str = String(chunk);
        collectedStderr = (collectedStderr + str).slice(-4000);
        broadcast(
          team.id,
          'TERMINAL_CHUNK',
          {
            seat_id: seat.id,
            project_id: projectId,
            stream: 'stderr',
            chunk: str,
          },
          projectId
        );
        const clean = str.trim();
        if (
          clean &&
          !clean.includes('ExperimentalWarning') &&
          !clean.includes('failed to refresh available models') &&
          !clean.includes('rmcp::transport::worker')
        ) {
          if (isCliErrorOutput(clean)) {
            onStreamError(clean);
          }
          // A mode denial is recorded once after the run (see below), not per chunk.
          if (!(restrictedAgy && isPermissionModeDenial(clean))) {
            emitLog(team.id, seat.id, taskId, 'STDERR', clean.slice(0, 200), clean, projectId);
          }
        }
      });

      // Pipe errors after the process is gone (e.g. destroyed streams) are not turn failures.
      child.stdout.on('error', noop);
      child.stderr.on('error', noop);

      child.on('error', (err) => {
        settle(reject, err);
      });

      const finishWithCode = (code) => {
        if (settled) return;
        if (discardingLine) {
          logSkippedLine();
        } else if (stdoutBuffer.trim()) {
          handleLine(stdoutBuffer);
        }
        stdoutBuffer = '';
        if (!jsonEventSeen && pendingPlain) appendCollected(pendingPlain);
        pendingPlain = '';
        settle(resolve, code);
      };

      child.on('exit', (code) => {
        if (settled) return;
        // The process is gone; the close-grace timer decides from here, not the idle timer.
        stopIdleTimer();
        // 'close' waits for every holder of the stdio pipes. A detached grandchild that inherited
        // stdout would keep it open; after the grace period, drop the pipes and use the exit code.
        closeGraceTimer = setTimeout(() => {
          closeGraceTimer = null;
          if (settled) return;
          finishWithCode(code);
          try {
            child.stdout.destroy();
          } catch {}
          try {
            child.stderr.destroy();
          } catch {}
        }, CLOSE_GRACE_AFTER_EXIT_MS);
      });

      child.on('close', (code) => {
        finishWithCode(code);
      });
    });
  } finally {
    if (promptOverflowFile) {
      try {
        fs.rmSync(promptOverflowFile, { force: true });
      } catch {}
    }
    if (typeof onUsage === 'function') {
      try {
        onUsage(attemptUsage);
      } catch {}
    }
  }

  if (collectedTruncated) {
    emitLog(
      team.id,
      seat.id,
      taskId,
      'STDERR',
      `⚠️ ${cliToRun.toUpperCase()} output truncated at 4 MB; <rig-action> blocks after the cap were ignored.`,
      '',
      projectId
    );
  }
  // agy in workspace/readonly: a headless auto-denial is the mode doing its job, so the attempt
  // completes (no failover). A different stream error (e.g. auth) still fails it.
  if (restrictedAgy && (!streamErrorMsg || isPermissionModeDenial(streamErrorMsg))) {
    const denial = [streamErrorMsg, collectedStderr, collectedText, plainStdoutDiagnostics()].find(isPermissionModeDenial);
    if (denial) {
      const line =
        String(denial)
          .split(/\r?\n/)
          .find((l) => isPermissionModeDenial(l))
          ?.trim() || String(denial).trim();
      emitLog(
        team.id,
        seat.id,
        taskId,
        'STDERR',
        `AGY action blocked by the permission mode (${normalizedMode}): ${line}`.slice(0, 300),
        line,
        projectId
      );
      return collectedText.trim()
        ? collectedText
        : `The requested action was blocked by the permission mode (${normalizedMode}): agy denied a tool it cannot ask about in headless mode.`;
    }
  }
  if (streamErrorMsg) {
    throw new Error(streamErrorMsg.slice(0, 400));
  }
  // codex: only turn.failed (a stream error above) or a non-zero exit fails the turn.
  if (cliToRun === 'codex' && exitCode !== 0) {
    throw new Error(
      (
        lastCodexWarning ||
        collectedStderr.trim() ||
        plainStdoutDiagnostics().trim() ||
        `codex exited with code ${exitCode}`
      ).slice(0, 400)
    );
  }
  // A clean exit (code 0) is success whatever the answer text says; text is only an error signal
  // when the process also failed.
  if (exitCode !== 0 && isCliErrorOutput(collectedText)) {
    throw new Error(collectedText.trim().slice(0, 400));
  }
  if (exitCode !== 0 && (!collectedText.trim() || isCliErrorOutput(collectedStderr))) {
    throw new Error(
      (collectedStderr.trim() || plainStdoutDiagnostics().trim()).slice(0, 400) ||
        `${cliToRun} exited with code ${exitCode}`
    );
  }

  return collectedText;
}

function handleAgyStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null
) {
  if (evt.event === 'error' || evt.error || evt.result?.is_error) {
    const errMsg =
      evt.error?.message ||
      (typeof evt.error === 'string' ? evt.error : '') ||
      evt.result?.error ||
      evt.result?.response ||
      evt.message ||
      'AGY stream error';
    onError?.(String(errMsg));
    return;
  }
  if (evt.event === 'init') {
    const convId = evt.conversation_id || '';
    const safeModel = isValidRealModel(seat.model) ? seat.model : 'gemini-4-argon-high';
    setSeatStatus(seat.id, 'RUNNING', '🚀 Antigravity session started...', {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: convId || undefined,
            model: safeModel,
          }),
    });
  } else if (evt.event === 'step_update' && evt.step_update) {
    const su = evt.step_update;
    if (su.text_delta) {
      appendText(su.text_delta, false);
      if (su.text_delta.trim()) {
        setSeatStatus(seat.id, 'RUNNING', '✍️ Generating response (AGY)...', {
          projectId,
          phase: 'RESPONSE',
        });
      }
    }
  } else if (evt.event === 'result' && evt.result) {
    if (typeof evt.result.response === 'string' && evt.result.response.trim()) {
      // Structured errors are handled above (evt.error / result.is_error). The only text check is
      // agy's own short failure messages delivered as an exit-0 result (isAgyCliFailureText).
      if (isAgyCliFailureText(evt.result.response)) {
        onError?.(evt.result.response.trim());
        return;
      }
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
          cleanSummary,
          projectId
        );
      }
    }
  }
}

function handleClaudeStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null
) {
  if (evt.type === 'system' && evt.subtype === 'init') {
    const initModel = isValidRealModel(evt.model)
      ? evt.model
      : isValidRealModel(seat.model)
        ? seat.model
        : 'claude-opus-5-5';
    setSeatStatus(seat.id, 'RUNNING', `🟣 Claude (${evt.model || 'opus'}) active...`, {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: evt.session_id || undefined,
            model: initModel,
          }),
    });
  } else if (evt.type === 'assistant' && evt.message?.content) {
    const rawMsgModel = evt.message.model;
    const isSyntheticMsg = String(rawMsgModel || '').trim().toLowerCase() === '<synthetic>';
    const detectedModel =
      !isFailover && isValidRealModel(rawMsgModel) ? rawMsgModel.trim() : undefined;
    for (const block of evt.message.content) {
      if (block.type === 'thinking' && block.thinking) {
        setSeatStatus(seat.id, 'RUNNING', `💭 Thinking...`, {
          projectId,
          phase: 'THOUGHT',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'THOUGHT',
          `💭 ${block.thinking.slice(0, 260)}`,
          block.thinking,
          projectId
        );
      } else if (block.type === 'tool_use') {
        const toolSummary = `🛠️ Tool: ${block.name}`;
        setSeatStatus(seat.id, 'RUNNING', toolSummary, {
          projectId,
          phase: 'TOOL',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        emitLog(
          teamId,
          seat.id,
          taskId,
          'TOOL_CALL',
          `${toolSummary} (${JSON.stringify(block.input || {}).slice(0, 160)})`,
          truncateDetail(JSON.stringify(block, null, 2)),
          projectId
        );
      } else if (block.type === 'text' && block.text) {
        // Structured signals only: synthetic (CLI-generated) messages and explicit error fields.
        if (isSyntheticMsg || evt.error) {
          onError?.(block.text);
          continue;
        }
        appendText(block.text, false);
        setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response...`, {
          projectId,
          phase: 'RESPONSE',
          ...(detectedModel ? { model: detectedModel } : {}),
        });
        const cleanTxt = block.text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
        if (cleanTxt) {
          emitLog(
            teamId,
            seat.id,
            taskId,
            'RESPONSE',
            `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
            cleanTxt,
            projectId
          );
        }
      }
    }
  } else if (evt.type === 'result') {
    const resultStr =
      typeof evt.result === 'string'
        ? evt.result
        : evt.result
          ? JSON.stringify(evt.result)
          : '';
    if (evt.is_error || evt.subtype === 'error_during_execution') {
      onError?.(resultStr || evt.error || 'Claude returned an error result');
      return;
    }
    if (typeof evt.result === 'string' && evt.result) {
      appendText(evt.result, true);
    }
  }
}

// A codex message's text may be a string or an array of parts ({type, text} objects or strings).
function flattenCodexMessageText(value) {
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('');
  }
  if (typeof value === 'string') return value;
  return '';
}

function handleCodexStreamEvent(
  teamId,
  seat,
  taskId,
  evt,
  appendText,
  projectId = '',
  isFailover = false,
  onError = null,
  onWarning = null
) {
  if (evt.type === 'thread.started' && evt.thread_id) {
    const safeModel = isValidRealModel(seat.model) ? seat.model : 'gpt-6.2-sol';
    setSeatStatus(seat.id, 'RUNNING', '🟢 Codex session started...', {
      projectId,
      phase: 'TASK',
      ...(isFailover
        ? {}
        : {
            session_id: evt.thread_id,
            model: safeModel,
          }),
    });
    return;
  }

  const item = evt.item || evt;
  const type = item.type || evt.type || '';
  // Only turn.failed (or a non-zero exit, checked by the caller) fails a codex turn.
  if (evt.type === 'turn.failed') {
    onError?.(evt.error?.message || evt.message || 'Codex turn failed');
    return;
  }
  // A bare error event is a warning (e.g. "could not update marketplace"); the turn continues.
  if (type === 'error') {
    onWarning?.(String(item.message || evt.message || evt.error?.message || 'Codex stream error'));
    return;
  }

  if (type.includes('reasoning') || type === 'thought') {
    const text = item.text || item.summary || JSON.stringify(item);
    setSeatStatus(seat.id, 'RUNNING', `💭 Reasoning...`, { projectId, phase: 'THOUGHT' });
    emitLog(
      teamId,
      seat.id,
      taskId,
      'THOUGHT',
      `💭 ${String(text).slice(0, 260)}`,
      String(text),
      projectId
    );
  } else if (type.includes('command_execution') || type.includes('tool') || item.command) {
    const cmdStr = Array.isArray(item.command) ? item.command.join(' ') : item.command || item.name || type;
    setSeatStatus(seat.id, 'RUNNING', `🛠️ Command: ${String(cmdStr).slice(0, 60)}`, {
      projectId,
      phase: 'TOOL',
    });
    emitLog(
      teamId,
      seat.id,
      taskId,
      'TOOL_CALL',
      `🛠️ ${String(cmdStr).slice(0, 180)}`,
      truncateDetail(JSON.stringify(evt, null, 2)),
      projectId
    );
  } else if (type === 'agent_message' || type === 'message') {
    // Assistant-message items only: no other item (tool output, unknown types) becomes the reply.
    const text = flattenCodexMessageText(item.text) || flattenCodexMessageText(item.content);
    if (text) {
      appendText(text);
      setSeatStatus(seat.id, 'RUNNING', `✍️ Generating response (Codex)...`, {
        projectId,
        phase: 'RESPONSE',
      });
      const cleanTxt = text.replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '').trim();
      if (cleanTxt) {
        emitLog(
          teamId,
          seat.id,
          taskId,
          'RESPONSE',
          `✅ ${cleanTxt.slice(0, 240)}${cleanTxt.length > 240 ? '...' : ''}`,
          cleanTxt,
          projectId
        );
      }
    }
  }
}

export function extractRigActions(text) {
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
