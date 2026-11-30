import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

export { assertSafeId, assertSafeModel, assertSafeSessionId } from './security.mjs';

const execFileAsync = promisify(execFile);

const CLI_CACHE_TTL_MS = 60_000;
const LATEST_CACHE_TTL_MS = 15 * 60_000;
let cachedClis = null;
let cachedClisAt = 0;
let lastKnownAgyModels = [];
let cachedLatestVersions = {
  claude: null,
  codex: null,
  fetchedAt: 0,
};

const AGY_EXPLICIT_AUTH_ERROR_RE =
  /not logged in|unauthenticated|unauthorized|login required|oauth.*(?:expired|invalid)|sign in|please log in|api error:\s*401\b/i;

export function classifyAgyProbeResult({
  models = [],
  stdout = '',
  stderr = '',
  error = null,
  cachedModels = [],
} = {}) {
  if (Array.isArray(models) && models.length > 0) {
    return {
      logged_in: true,
      auth_detail: `Authenticated (${models.length} models)`,
      models,
    };
  }
  const combined = [
    stdout,
    stderr,
    error?.stdout,
    error?.stderr,
    error?.message,
  ]
    .filter(Boolean)
    .join('\n');
  if (AGY_EXPLICIT_AUTH_ERROR_RE.test(combined)) {
    return {
      logged_in: false,
      auth_detail: 'Not logged in (run agy)',
      models: [],
    };
  }
  if (Array.isArray(cachedModels) && cachedModels.length > 0) {
    return {
      logged_in: true,
      auth_detail: `Authenticated (cached ${cachedModels.length} models)`,
      models: cachedModels,
    };
  }
  return {
    logged_in: null,
    auth_detail: 'Status check timed out — click Refresh',
    models: [],
  };
}

const CLI_NPM_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
};

export const CLI_TERMINAL_ACTIONS = {
  agy: {
    login: { command: 'agy', title: 'AGY Login' },
    update: { command: 'agy update', title: 'AGY Update' },
  },
  claude: {
    login: { command: 'claude auth login', title: 'Claude Auth Login' },
    update: { command: 'claude update', title: 'Claude Update' },
  },
  codex: {
    login: { command: 'codex login', title: 'Codex Login' },
    update: { command: 'codex update', title: 'Codex Update' },
  },
};

export function compareSemver(a, b) {
  const parse = (v) => {
    const m = String(v || '').match(/(\d+)\.(\d+)\.(\d+)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

export function parseAgyModelsOutput(stdout) {
  if (!stdout || typeof stdout !== 'string') return [];
  const seen = new Set();
  const models = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    if (/^(?:error|warn|warning|info|usage|note|please|available|models)\b/i.test(trimmedLine)) {
      continue;
    }
    const token = trimmedLine
      .replace(/^[-*•]\s*/, '')
      .split(/\s+/)[0]
      ?.replace(/[,:;]+$/, '');
    if (!token) continue;
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    models.push(token);
  }
  return models;
}

function readCodexModelsFromCache() {
  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    if (!fs.existsSync(cachePath)) return [];
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const slugs = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.visibility && item.visibility !== 'list') continue;
      const slug = String(item.slug || item.id || '').trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      slugs.push(slug);
    }
    return slugs;
  } catch {
    return [];
  }
}

function readCodexLatestVersionHint() {
  try {
    const verPath = path.join(os.homedir(), '.codex', 'version.json');
    if (!fs.existsSync(verPath)) return null;
    const raw = JSON.parse(fs.readFileSync(verPath, 'utf8'));
    const ver = String(raw?.latest_version || '').trim();
    return /^\d+\.\d+\.\d+/.test(ver) ? ver : null;
  } catch {
    return null;
  }
}

/**
 * True when this process runs under node:test and the opt-in `RIG_ALLOW_REAL_CLI=1` is absent:
 * no real agent CLI (turn, health / auth probe, terminal action) may start then.
 */
export function isRealCliBlocked() {
  return Boolean(process.env.NODE_TEST_CONTEXT) && process.env.RIG_ALLOW_REAL_CLI !== '1';
}

export function assertRealCliAllowed() {
  if (isRealCliBlocked()) throw new Error('real CLI spawn blocked in tests');
}

function shouldSkipLiveProbes() {
  return (
    process.env.RIG_SKIP_CLI_PROBES === '1' ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  );
}

function getAgyDefaultExePath() {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'agy', 'bin', 'agy.exe');
}

/**
 * Parses an npm-style Windows `.cmd`/`.bat` shim to extract the underlying `.exe`
 * or `node <script.js>` target so Node can spawn it with `shell: false`.
 */
export function parseWindowsCmdShim(cmdPath) {
  if (!cmdPath || !fs.existsSync(cmdPath)) return null;
  const shimDir = path.dirname(cmdPath);
  let content = '';
  try {
    content = fs.readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }

  // 1) Binary shim pattern (e.g. claude.cmd): "%dp0%\node_modules\...\claude.exe" %*
  const exeMatch = content.match(/"%dp0%\\([^"]+\.exe)"/i);
  if (exeMatch) {
    const resolvedExe = path.resolve(shimDir, exeMatch[1]);
    if (fs.existsSync(resolvedExe)) {
      return {
        command: resolvedExe,
        prefixArgs: [],
        resolvedPath: resolvedExe,
      };
    }
  }

  // 2) Node JS shim pattern (e.g. codex.cmd): "%_prog%" "%dp0%\node_modules\...\codex.js" %*
  const jsMatch = content.match(/"%dp0%\\([^"]+\.(?:cjs|mjs|js))"/i);
  if (jsMatch) {
    const resolvedJs = path.resolve(shimDir, jsMatch[1]);
    if (fs.existsSync(resolvedJs)) {
      return {
        command: process.execPath,
        prefixArgs: [resolvedJs],
        resolvedPath: resolvedJs,
      };
    }
  }

  return null;
}

function whereLookupSync(cliName) {
  if (!/^[a-zA-Z0-9._-]+$/.test(cliName)) return [];
  try {
    const tool = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(tool, [cliName], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function whereLookupAsync(cliName) {
  if (!/^[a-zA-Z0-9._-]+$/.test(cliName)) return [];
  try {
    const tool = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(tool, [cliName], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    return String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function resolveFromCandidates(cliName, candidates) {
  if (process.platform !== 'win32') {
    const first = candidates.find((c) => fs.existsSync(c));
    return first
      ? { command: first, prefixArgs: [], resolvedPath: first }
      : { command: cliName, prefixArgs: [], resolvedPath: null };
  }

  // 1. Direct .exe match
  const exeCandidate = candidates.find(
    (c) => /\.exe$/i.test(c) && fs.existsSync(c)
  );
  if (exeCandidate) {
    return { command: exeCandidate, prefixArgs: [], resolvedPath: exeCandidate };
  }

  // 2. .cmd / .bat shim resolution
  for (const c of candidates) {
    if (/\.(?:cmd|bat)$/i.test(c) && fs.existsSync(c)) {
      const parsed = parseWindowsCmdShim(c);
      if (parsed) return parsed;
    }
  }

  // 3. .ps1 fallback via pwsh -File (array args only, zero command-string expansion)
  const ps1Candidate = candidates.find(
    (c) => /\.ps1$/i.test(c) && fs.existsSync(c)
  );
  if (ps1Candidate) {
    return {
      command: 'pwsh',
      prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Candidate],
      resolvedPath: ps1Candidate,
    };
  }

  // 4. Extensionless POSIX shim (fallback if no .exe/.cmd/.ps1 resolved)
  const anyExisting = candidates.find((c) => fs.existsSync(c));
  if (anyExisting) {
    return { command: anyExisting, prefixArgs: [], resolvedPath: anyExisting };
  }

  return { command: cliName, prefixArgs: [], resolvedPath: null };
}

// S13: spawn-target resolutions are cached per CLI name for 5 minutes (shared by the sync and
// async resolvers). `invalidateCliResolutionCache()` drops them; `/api/health?refresh=1` does so
// through `checkInstalledClisAsync({ forceRefresh: true })`.
const CLI_RESOLUTION_TTL_MS = 5 * 60_000;
const cliResolutionCache = new Map();
let whereLookupCount = 0;

export function invalidateCliResolutionCache() {
  cliResolutionCache.clear();
}

/** Test seam: number of `where.exe` / `which` lookups run since module load. */
export function getWhereLookupCountForTest() {
  return whereLookupCount;
}

function readCachedResolution(cliName) {
  const hit = cliResolutionCache.get(cliName);
  if (!hit) return null;
  if (Date.now() - hit.at >= CLI_RESOLUTION_TTL_MS) {
    cliResolutionCache.delete(cliName);
    return null;
  }
  return { ...hit.value, prefixArgs: [...hit.value.prefixArgs] };
}

function storeResolution(cliName, value) {
  cliResolutionCache.set(cliName, {
    value: { ...value, prefixArgs: [...value.prefixArgs] },
    at: Date.now(),
  });
  return value;
}

export function resolveWindowsCliSpawn(cliName) {
  const cached = readCachedResolution(cliName);
  if (cached) return cached;
  if (cliName === 'agy') {
    const agyExe = getAgyDefaultExePath();
    if (fs.existsSync(agyExe)) {
      return storeResolution(cliName, { command: agyExe, prefixArgs: [], resolvedPath: agyExe });
    }
  }
  whereLookupCount += 1;
  const candidates = whereLookupSync(cliName);
  return storeResolution(cliName, resolveFromCandidates(cliName, candidates));
}

export async function resolveWindowsCliSpawnAsync(cliName) {
  const cached = readCachedResolution(cliName);
  if (cached) return cached;
  if (cliName === 'agy') {
    const agyExe = getAgyDefaultExePath();
    if (fs.existsSync(agyExe)) {
      return storeResolution(cliName, { command: agyExe, prefixArgs: [], resolvedPath: agyExe });
    }
  }
  whereLookupCount += 1;
  const candidates = await whereLookupAsync(cliName);
  return storeResolution(cliName, resolveFromCandidates(cliName, candidates));
}

function forceKill(child) {
  try {
    child.kill('SIGKILL');
    return true;
  } catch {
    try {
      child.kill();
      return true;
    } catch {
      return false;
    }
  }
}

const TASKKILL_TIMEOUT_MS = 5000;

/**
 * Kills a child process and its descendants without blocking the event loop.
 * On Windows runs `taskkill /PID <pid> /T /F` asynchronously; exit 0 or 128 (process not found)
 * counts as success. Any other outcome falls back to `child.kill('SIGKILL')`.
 * Objects without a pid (e.g. the HTTP provider's `{ kill }` handle) go straight to `kill()`.
 * Never throws and never rejects, so it is safe to call without `await`.
 *
 * @param {import('node:child_process').ChildProcess | { kill: Function, pid?: number } | null} child
 * @returns {Promise<boolean>}
 */
export function killProcessTree(child) {
  if (!child) return Promise.resolve(false);
  // Already exited: Windows may have recycled the pid, so never taskkill it.
  if (hasExited(child)) return Promise.resolve(true);
  if (process.platform !== 'win32' || !child.pid) {
    return Promise.resolve(forceKill(child));
  }
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(ok ? true : forceKill(child));
    };
    let tk;
    try {
      tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        tk.kill();
      } catch {}
      finish(false);
    }, TASKKILL_TIMEOUT_MS);
    tk.once('error', () => finish(false));
    tk.once('exit', (code) => finish(code === 0 || code === 128));
  });
}

/**
 * Synchronous variant of killProcessTree for the process 'exit' handler, where no further
 * event-loop turn runs: the tree is gone when this returns. `taskkill /T /F` with a 5 s timeout;
 * exit 0 or 128 counts as success, anything else falls back to `child.kill('SIGKILL')`.
 * Returns false when there is no pid (a pid-less handle is still asked to `kill()`). Never throws.
 *
 * @param {import('node:child_process').ChildProcess | { kill: Function, pid?: number } | null} child
 * @returns {boolean}
 */
export function killProcessTreeSync(child) {
  if (!child) return false;
  if (hasExited(child)) return true;
  if (!child.pid) {
    forceKill(child);
    return false;
  }
  if (process.platform !== 'win32') return forceKill(child);
  try {
    const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      timeout: TASKKILL_TIMEOUT_MS,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (!r.error && (r.status === 0 || r.status === 128)) return true;
  } catch {}
  return forceKill(child);
}

function hasExited(child) {
  return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;
}

export function invalidateCliCache() {
  cachedClis = null;
  cachedClisAt = 0;
  cachedLatestVersions = { claude: null, codex: null, fetchedAt: 0 };
  invalidateCliResolutionCache();
}

function buildProbeEnv(cliName) {
  const env = { ...process.env };
  if (cliName === 'claude') {
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
  }
  return env;
}

async function execCliProbeAsync(cliName, resolved, args, timeoutMs = 3500) {
  assertRealCliAllowed();
  const { stdout, stderr } = await execFileAsync(
    resolved.command,
    [...resolved.prefixArgs, ...args],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      env: buildProbeEnv(cliName),
    }
  );
  return {
    stdout: String(stdout || ''),
    stderr: String(stderr || ''),
  };
}

async function getCliVersionAsync(cliName, resolved) {
  if (!resolved?.resolvedPath) return null;
  try {
    const { stdout, stderr } = await execCliProbeAsync(cliName, resolved, ['--version'], 3000);
    const combined = `${stdout}\n${stderr}`;
    const m = combined.match(/(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function fetchNpmLatestVersionAsync(pkgName) {
  if (!pkgName) return null;
  try {
    const bundledNpmCli = path.join(
      path.dirname(process.execPath),
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js'
    );
    let command = null;
    let args = ['view', pkgName, 'version'];
    if (fs.existsSync(bundledNpmCli)) {
      command = process.execPath;
      args = [bundledNpmCli, 'view', pkgName, 'version'];
    } else {
      const resolvedNpm = await resolveWindowsCliSpawnAsync('npm');
      if (!resolvedNpm.resolvedPath) return null;
      command = resolvedNpm.command;
      args = [...resolvedNpm.prefixArgs, 'view', pkgName, 'version'];
    }
    const { stdout } = await execFileAsync(command, args, {
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true,
    });
    const m = String(stdout || '').trim().match(/^(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function getLatestVersionAsync(cliName, forceRefresh = false) {
  if (cliName === 'codex') {
    const hint = readCodexLatestVersionHint();
    if (hint && !forceRefresh) return hint;
  }
  const pkgName = CLI_NPM_PACKAGES[cliName];
  if (!pkgName) return null;

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedLatestVersions[cliName] &&
    now - cachedLatestVersions.fetchedAt < LATEST_CACHE_TTL_MS
  ) {
    return cachedLatestVersions[cliName];
  }
  if (shouldSkipLiveProbes()) {
    return cliName === 'codex' ? readCodexLatestVersionHint() : null;
  }

  const fetched = await fetchNpmLatestVersionAsync(pkgName);
  if (fetched) {
    cachedLatestVersions[cliName] = fetched;
    cachedLatestVersions.fetchedAt = Date.now();
    return fetched;
  }
  return cliName === 'codex' ? readCodexLatestVersionHint() : cachedLatestVersions[cliName] || null;
}

export async function discoverCliModelsAsync(cliName, { resolved = null, forceRefresh = false } = {}) {
  if (cliName === 'codex') {
    return readCodexModelsFromCache();
  }
  if (cliName === 'agy') {
    if (shouldSkipLiveProbes() && !forceRefresh) return [];
    const target = resolved || (await resolveWindowsCliSpawnAsync('agy'));
    if (!target?.resolvedPath) return [];
    try {
      const { stdout } = await execCliProbeAsync('agy', target, ['models'], 16000);
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length > 0) {
        lastKnownAgyModels = parsed;
        return parsed;
      }
      return lastKnownAgyModels;
    } catch {
      return lastKnownAgyModels;
    }
  }
  return [];
}

async function probeCliAuthAndModelsAsync(cliName, resolved, forceRefresh = false) {
  if (!resolved?.resolvedPath) {
    return {
      logged_in: false,
      auth_detail: 'Not installed',
      models: cliName === 'codex' ? readCodexModelsFromCache() : [],
    };
  }

  if (shouldSkipLiveProbes() && !forceRefresh) {
    return {
      logged_in: null,
      auth_detail: 'Probe skipped',
      models: cliName === 'codex' ? readCodexModelsFromCache() : [],
    };
  }

  if (cliName === 'claude') {
    const parseClaudeStatusRaw = (rawText) => {
      const raw = String(rawText || '').trim();
      if (!raw) {
        return {
          logged_in: false,
          auth_detail: 'Not logged in (run claude auth login)',
          models: [],
        };
      }
      try {
        const parsed = JSON.parse(raw);
        const loggedIn = Boolean(parsed?.loggedIn);
        return {
          logged_in: loggedIn,
          auth_detail: loggedIn
            ? `Logged in (${parsed.authMethod || 'OAuth'})`
            : 'Not logged in (run claude auth login)',
          models: [],
        };
      } catch {
        const lower = raw.toLowerCase();
        const loggedIn = lower.includes('logged in') && !lower.includes('not logged in');
        return {
          logged_in: loggedIn,
          auth_detail: raw.slice(0, 140) || (loggedIn ? 'Logged in' : 'Not logged in (run claude auth login)'),
          models: [],
        };
      }
    };

    try {
      const { stdout, stderr } = await execCliProbeAsync(cliName, resolved, ['auth', 'status'], 6000);
      return parseClaudeStatusRaw(stdout.trim() || stderr.trim());
    } catch (err) {
      if ((err?.killed || err?.code === 'ETIMEDOUT') && !String(err?.stdout || '').trim() && !String(err?.stderr || '').trim()) {
        return { logged_in: null, auth_detail: 'Status check timed out', models: [] };
      }
      return parseClaudeStatusRaw(err?.stdout || err?.stderr || err?.message || '');
    }
  }

  if (cliName === 'codex') {
    const models = readCodexModelsFromCache();
    try {
      const { stdout, stderr } = await execCliProbeAsync(cliName, resolved, ['login', 'status'], 6000);
      const combined = `${stdout}\n${stderr}`.trim();
      const lower = combined.toLowerCase();
      const loggedIn = lower.includes('logged in') && !lower.includes('not logged in');
      return {
        logged_in: loggedIn,
        auth_detail: combined.split(/\r?\n/)[0]?.slice(0, 140) || (loggedIn ? 'Logged in' : 'Not logged in'),
        models,
      };
    } catch (err) {
      if ((err?.killed || err?.code === 'ETIMEDOUT') && !String(err?.stdout || '').trim() && !String(err?.stderr || '').trim()) {
        return { logged_in: null, auth_detail: 'Status check timed out', models };
      }
      const combined = String(err?.stdout || err?.stderr || err?.message || '').trim();
      const lower = combined.toLowerCase();
      const loggedIn = lower.includes('logged in') && !lower.includes('not logged in');
      return {
        logged_in: loggedIn,
        auth_detail: combined.split(/\r?\n/)[0]?.slice(0, 140) || 'Not logged in (run codex login)',
        models,
      };
    }
  }

  if (cliName === 'agy') {
    try {
      const { stdout, stderr } = await execCliProbeAsync('agy', resolved, ['models'], 16000);
      const models = parseAgyModelsOutput(stdout);
      if (models.length > 0) {
        lastKnownAgyModels = models;
      }
      const classified = classifyAgyProbeResult({
        models,
        stdout,
        stderr,
        cachedModels: lastKnownAgyModels,
      });
      if (classified.logged_in === false) {
        lastKnownAgyModels = [];
      }
      return classified;
    } catch (err) {
      const classified = classifyAgyProbeResult({
        models: [],
        error: err,
        cachedModels: lastKnownAgyModels,
      });
      if (classified.logged_in === false) {
        lastKnownAgyModels = [];
      }
      return classified;
    }
  }

  return { logged_in: null, auth_detail: '', models: [] };
}

export function launchCliActionInTerminal(cliName, action) {
  const cliSpec = CLI_TERMINAL_ACTIONS[cliName];
  if (!cliSpec) {
    const err = new Error(`Unsupported CLI: ${cliName}`);
    err.statusCode = 400;
    throw err;
  }
  const actionSpec = cliSpec[action];
  if (!actionSpec) {
    const err = new Error(`Unsupported action "${action}" for CLI ${cliName}`);
    err.statusCode = 400;
    throw err;
  }

  invalidateCliCache();

  if (process.platform === 'win32') {
    assertRealCliAllowed();
    const child = spawn(
      'cmd.exe',
      ['/c', 'start', actionSpec.title, 'cmd', '/k', actionSpec.command],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      }
    );
    child.unref();
    return {
      ok: true,
      cli: cliName,
      action,
      command: actionSpec.command,
      launched: true,
    };
  }

  return {
    ok: true,
    cli: cliName,
    action,
    command: actionSpec.command,
    launched: false,
  };
}

function attachHttpProviderHealth(baseResult, appConfig) {
  const result = {};
  for (const [name, entry] of Object.entries(baseResult || {})) {
    const provCfg = appConfig?.providers?.[name];
    result[name] = {
      ...entry,
      enabled: provCfg ? Boolean(provCfg.enabled) : true,
    };
  }

  if (appConfig?.providers) {
    const ollamaCfg = appConfig.providers.ollama || {};
    const nvidiaCfg = appConfig.providers.nvidia || {};
    const ollamaEnabled = Boolean(ollamaCfg.enabled);
    const nvidiaEnabled = Boolean(nvidiaCfg.enabled);
    const nvidiaHasKey = Boolean(nvidiaCfg.api_key_set || nvidiaCfg.api_key);

    result.ollama = {
      installed: ollamaEnabled,
      enabled: ollamaEnabled,
      path: ollamaCfg.endpoint || 'http://127.0.0.1:11434',
      logged_in: ollamaEnabled ? true : null,
      auth_detail: ollamaEnabled ? 'Enabled local HTTP provider' : 'Disabled',
    };
    result.nvidia = {
      installed: nvidiaEnabled && nvidiaHasKey,
      enabled: nvidiaEnabled,
      path: nvidiaCfg.endpoint || 'https://integrate.api.nvidia.com/v1',
      logged_in: nvidiaEnabled ? nvidiaHasKey : null,
      auth_detail: !nvidiaEnabled
        ? 'Disabled'
        : nvidiaHasKey
          ? 'API key configured'
          : 'API key required',
    };
  }
  return result;
}

async function inspectSingleCliAsync(name, forceRefresh = false) {
  const resolved = await resolveWindowsCliSpawnAsync(name);
  const installed = Boolean(resolved.resolvedPath);
  if (!installed) {
    return {
      installed: false,
      path: null,
      version: null,
      latest_version: null,
      update_available: false,
      logged_in: false,
      auth_detail: 'Not installed',
      models: name === 'codex' ? readCodexModelsFromCache() : [],
      login_command: CLI_TERMINAL_ACTIONS[name].login.command,
      update_command: CLI_TERMINAL_ACTIONS[name].update.command,
    };
  }

  const [version, latestVersion, probe] = await Promise.all([
    shouldSkipLiveProbes() ? Promise.resolve(null) : getCliVersionAsync(name, resolved),
    getLatestVersionAsync(name, forceRefresh),
    probeCliAuthAndModelsAsync(name, resolved, forceRefresh),
  ]);

  const updateAvailable =
    version && latestVersion ? compareSemver(version, latestVersion) === -1 : false;

  return {
    installed: true,
    path: resolved.resolvedPath,
    version,
    latest_version: latestVersion,
    update_available: updateAvailable,
    logged_in: probe.logged_in,
    auth_detail: probe.auth_detail,
    models: probe.models,
    login_command: CLI_TERMINAL_ACTIONS[name].login.command,
    update_command: CLI_TERMINAL_ACTIONS[name].update.command,
  };
}

// One full probe (all three CLIs) at a time; concurrent callers share it.
let fullProbeInFlight = null;
let fullProbeRunner = null;

/** Test seam: replaces the full three-CLI probe (`async (forceRefresh) => clis`); null restores it. */
export function setFullCliProbeForTest(fn) {
  fullProbeRunner = typeof fn === 'function' ? fn : null;
}

/** Test seam: resolves when no background health refresh is running. */
export async function waitForCliHealthRefreshForTest() {
  if (backgroundRefreshScheduled) await new Promise((r) => setImmediate(r));
  while (fullProbeInFlight) {
    try {
      await fullProbeInFlight;
    } catch {}
  }
}

async function probeAllClis(forceRefresh) {
  if (fullProbeRunner) return fullProbeRunner(forceRefresh);
  const clis = ['agy', 'claude', 'codex'];
  const entries = await Promise.all(
    clis.map(async (name) => [name, await inspectSingleCliAsync(name, forceRefresh)])
  );
  return Object.fromEntries(entries);
}

function runFullProbe(forceRefresh) {
  if (fullProbeInFlight) return fullProbeInFlight;
  fullProbeInFlight = (async () => {
    try {
      const result = await probeAllClis(forceRefresh);
      cachedClis = result;
      cachedClisAt = Date.now();
      return result;
    } finally {
      fullProbeInFlight = null;
    }
  })();
  return fullProbeInFlight;
}

let backgroundRefreshScheduled = false;

function refreshInBackground(forceRefresh) {
  if (fullProbeInFlight || backgroundRefreshScheduled) return;
  backgroundRefreshScheduled = true;
  // Deferred so the cached answer is sent before the probes' synchronous child spawns run.
  setImmediate(() => {
    backgroundRefreshScheduled = false;
    // Never let a background failure become an unhandled rejection; the cache simply stays.
    runFullProbe(forceRefresh).catch(() => {});
  });
}

/**
 * CLI health for `/api/health`. Stale-while-revalidate:
 * - `targetCli` with a cache: that one CLI is probed now (explicit user action, e.g. after login).
 * - A cache younger than 60 s answers at once; with `forceRefresh` a full refresh also starts in
 *   the background (the next call sees it).
 * - Without `forceRefresh`, an older cache also answers at once and refreshes in the background.
 * - No cache, or `forceRefresh` with a cache older than 60 s: the caller waits for the probe.
 * `forceRefresh` drops the CLI spawn-resolution cache (S13).
 */
export async function checkInstalledClisAsync(
  appConfig = null,
  { forceRefresh = false, targetCli = '' } = {}
) {
  const normalizedTarget = ['agy', 'claude', 'codex'].includes(targetCli) ? targetCli : '';
  if (forceRefresh) invalidateCliResolutionCache();

  if (normalizedTarget && cachedClis) {
    const updatedInfo = await inspectSingleCliAsync(normalizedTarget, forceRefresh);
    cachedClis = { ...cachedClis, [normalizedTarget]: updatedInfo };
    cachedClisAt = Date.now();
    return attachHttpProviderHealth(cachedClis, appConfig);
  }

  if (cachedClis) {
    const fresh = Date.now() - cachedClisAt < CLI_CACHE_TTL_MS;
    if (fresh && !forceRefresh) {
      return attachHttpProviderHealth(cachedClis, appConfig);
    }
    if (fresh || !forceRefresh) {
      refreshInBackground(forceRefresh);
      return attachHttpProviderHealth(cachedClis, appConfig);
    }
  }

  const result = await runFullProbe(forceRefresh);
  return attachHttpProviderHealth(result, appConfig);
}

/** Same as `checkInstalledClisAsync(appConfig, { forceRefresh: refresh, targetCli: cli })`. */
export function getCliHealth(appConfig = null, { refresh = false, cli = '' } = {}) {
  return checkInstalledClisAsync(appConfig, { forceRefresh: refresh, targetCli: cli });
}

/** Test seam: drops the health cache and any in-flight marker. */
export function resetCliHealthCacheForTest() {
  cachedClis = null;
  cachedClisAt = 0;
  fullProbeInFlight = null;
}

export function checkInstalledClisSync(appConfig = null) {
  const clis = ['agy', 'claude', 'codex'];
  const base = {};
  for (const name of clis) {
    const resolved = resolveWindowsCliSpawn(name);
    base[name] = {
      installed: Boolean(resolved.resolvedPath),
      path: resolved.resolvedPath || null,
    };
  }
  // Not written to the health cache: these partial entries (no version / auth / models) would
  // otherwise be served by checkInstalledClisAsync as a complete result.
  return attachHttpProviderHealth(base, appConfig);
}
