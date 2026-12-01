// Agent permission modes and how far each CLI can really be confined in each mode.
// Pure module (no I/O, no imports) so db.mjs, cli-process.mjs, workspace.mjs and the orchestrator
// can share one table.

export const PERMISSION_MODES = Object.freeze(['guarded', 'bypass', 'workspace', 'readonly']);

/** Mode of a NEW app configuration (`security.permission_mode`). A stored value is never changed. */
export const DEFAULT_PERMISSION_MODE = 'guarded';

/**
 * How far an agent seat on `cli` is confined in `mode` (measured on Windows 2026-12-01, claude 2.1.332,
 * codex-cli 0.172.0, agy 1.5.21):
 *  - 'confined':    file tools cannot leave the project folder (HTTP providers have no tools at all).
 *  - 'none':        the seat runs with the full rights of the user account.
 *  - 'unsupported': the CLI cannot run in this mode (agy denies its first shell command headless).
 * An unknown mode counts as 'bypass'; an unknown cli as 'none'.
 */
export function seatConfinement(cli, mode) {
  const c = String(cli || '').toLowerCase();
  const m = PERMISSION_MODES.includes(mode) ? mode : 'bypass';
  if (c === 'ollama' || c === 'nvidia') return 'confined';
  if (c === 'claude') return m === 'bypass' ? 'none' : 'confined';
  if (c === 'codex') return m === 'readonly' ? 'confined' : 'none';
  if (c === 'agy') return m === 'workspace' || m === 'readonly' ? 'unsupported' : 'none';
  return 'none';
}

/** The refusal text for a seat whose confinement is 'unsupported' (only agy today). */
export function unsupportedModeMessage(cli, mode) {
  const name = String(cli || '').toLowerCase() === 'agy' ? 'Antigravity' : String(cli || 'This CLI');
  return `${name} cannot run shell commands in the "${mode}" permission mode. Use the guarded or bypass mode for this team, or give this seat another CLI.`;
}
