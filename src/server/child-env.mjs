/**
 * Environment for agent child processes (claude / codex / agy). Pure: no I/O, no globals.
 *
 * Two policies (app config `security.child_env`):
 * - 'inherit' (the app default): every server variable except the never-passed list and any
 *   `RIG_*` name the turn does not set itself.
 * - 'minimal': only an allow-list of the server's environment reaches an agent.
 * Names are matched case-insensitively (Windows environment names are case-insensitive), the
 * result holds at most one key per name (one `PATH`), and the rig's own variables are copied last
 * and win.
 */

// Windows basics, network and certificates. Lowercase proxy forms are covered by the
// case-insensitive match.
const ALLOWED_NAMES = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSH_AUTH_SOCK',
];

const ALLOWED_PREFIXES = ['ANTHROPIC_', 'CLAUDE_', 'OPENAI_', 'CODEX_', 'GEMINI_', 'GOOGLE_'];

// Never copied from the server environment, whatever the allow-list or `extraPassthrough` says.
// RIG_BUS_TOKEN here is the server's own UI token; a seat token arrives through `rigVars`.
const NEVER_PASSED = [
  'RIG_SHUTDOWN_SECRET',
  'RIG_PARENT_PID',
  'RIG_DB_PATH',
  'PORT',
  'NVIDIA_API_KEY',
  'RIG_BUS_TOKEN',
  'RIG_LAUNCH_KEY',
];

const ALLOWED_SET = new Set(ALLOWED_NAMES.map((n) => n.toUpperCase()));
const NEVER_SET = new Set(NEVER_PASSED.map((n) => n.toUpperCase()));

/** Output key for a name: every case variant of PATH becomes `PATH`; other names keep their case. */
function outputKey(name) {
  return name.toUpperCase() === 'PATH' ? 'PATH' : name;
}

/** Sets `name` in `out`, replacing any existing key that differs only in case. */
function setCaseInsensitive(out, name, value) {
  const upper = name.toUpperCase();
  for (const existing of Object.keys(out)) {
    if (existing.toUpperCase() === upper) delete out[existing];
  }
  out[outputKey(name)] = value;
}

/**
 * Builds the environment object for an agent child process.
 *
 * @param {Record<string, string|undefined>} baseEnv Usually `process.env`.
 * @param {Record<string, string|number|undefined>} rigVars RIG_* variables for this turn
 *   (RIG_SERVER_URL, RIG_TEAM_ID, RIG_PROJECT_ID, RIG_SEAT_ID, RIG_TASK_ID, RIG_BUS_TOKEN = seat
 *   token, ...). Copied last; they win over anything from `baseEnv` and over the built-in
 *   `FORCE_COLOR=0`.
 * @param {string[]} [extraPassthrough=[]] Additional exact names (case-insensitive) to copy from
 *   `baseEnv` under the 'minimal' policy, e.g. `security.extra_env_passthrough`. Names in the
 *   never-passed list are ignored.
 * @param {{policy?: 'minimal'|'inherit'}} [options] `policy` defaults to 'minimal'.
 * @returns {Record<string, string>}
 */
export function buildChildEnv(baseEnv, rigVars, extraPassthrough = [], { policy = 'minimal' } = {}) {
  const inherit = policy === 'inherit';
  const ownRigNames = new Set(Object.keys(rigVars || {}).map((n) => n.toUpperCase()));
  const extra = new Set(
    (Array.isArray(extraPassthrough) ? extraPassthrough : [])
      .filter((n) => typeof n === 'string' && n.trim())
      .map((n) => n.trim().toUpperCase())
  );

  const out = {};
  const seen = new Set();
  for (const [name, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = name.toUpperCase();
    if (NEVER_SET.has(upper)) continue;
    // First case variant wins (a plain object may carry both `Path` and `PATH`).
    if (seen.has(upper)) continue;
    // Under 'inherit' a RIG_* name reaches the agent only through `rigVars`.
    const allowed = inherit
      ? !upper.startsWith('RIG_') || ownRigNames.has(upper)
      : ALLOWED_SET.has(upper) ||
        ALLOWED_PREFIXES.some((p) => upper.startsWith(p)) ||
        extra.has(upper);
    if (!allowed) continue;
    seen.add(upper);
    out[outputKey(name)] = String(value);
  }

  // Agents always run without colour codes in their stream output; `rigVars` may still override.
  setCaseInsensitive(out, 'FORCE_COLOR', '0');

  for (const [name, value] of Object.entries(rigVars || {})) {
    if (value === undefined || value === null) continue;
    setCaseInsensitive(out, name, String(value));
  }

  return out;
}
