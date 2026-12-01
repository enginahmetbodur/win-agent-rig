// B2 / G5 and app config keys: security.*, NVIDIA key clearing on endpoint change, ui defaults.
// The database lives under os.tmpdir(); RIG_DB_PATH is set before db.mjs loads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rig-b2-config-'));
process.env.RIG_DB_PATH = path.join(tempDir, 'config.sqlite');
process.env.RIG_BUS_TOKEN = 'b2-config-token-0123456789';
delete process.env.NVIDIA_API_KEY;

const { db, getAppConfig, saveAppConfig } = await import('../src/server/db.mjs');

test.after(() => {
  try {
    db.close();
  } catch {}
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function storeRaw(value) {
  db.prepare(
    `INSERT INTO app_config (key, value_json, updated_at) VALUES ('main', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(value), new Date().toISOString());
}

function clearStored() {
  db.prepare(`DELETE FROM app_config WHERE key = 'main'`).run();
}

// ---- ui defaults ---------------------------------------------------------------------------

test('a fresh config has the light theme, theme_v 2 and the inter font, without dropped keys', () => {
  clearStored();
  const cfg = getAppConfig();
  assert.equal(cfg.ui.theme, 'light');
  assert.equal(cfg.ui.theme_v, 2);
  assert.equal(cfg.ui.font_family, 'inter');
  assert.equal('left_width' in cfg.ui, false);
  assert.equal('swap_panels' in cfg.ui, false);
});

test('a stored dark theme with theme_v 2 stays dark', () => {
  storeRaw({ ui: { theme: 'dark', theme_v: 2 } });
  const cfg = getAppConfig();
  assert.equal(cfg.ui.theme, 'dark');
  assert.equal(cfg.ui.theme_v, 2);
});

test('a stored dark theme without theme_v is returned unchanged for the client migration', () => {
  storeRaw({ ui: { theme: 'dark' } });
  const cfg = getAppConfig();
  assert.equal(cfg.ui.theme, 'dark');
  assert.equal('theme_v' in cfg.ui, false);
});

test('any theme other than dark maps to light; stored left_width and swap_panels are dropped', () => {
  storeRaw({ ui: { theme: 'neon', theme_v: 2, left_width: 300, swap_panels: true, theme_v_extra: 1 } });
  const cfg = getAppConfig();
  assert.equal(cfg.ui.theme, 'light');
  assert.equal('left_width' in cfg.ui, false);
  assert.equal('swap_panels' in cfg.ui, false);
  storeRaw({ ui: { theme: 'light', theme_v: 1 } });
  assert.equal('theme_v' in getAppConfig().ui, false);
});

// ---- security.* keys -----------------------------------------------------------------------

test('security defaults: permission_mode guarded, child_env inherit, extra_env_passthrough and extra_allowed_dirs empty', () => {
  clearStored();
  const cfg = getAppConfig();
  assert.deepEqual(cfg.security, { permission_mode: 'guarded', child_env: 'inherit', extra_env_passthrough: [], extra_allowed_dirs: [] });
});

test('saveAppConfig validates security.permission_mode and extra_env_passthrough', () => {
  clearStored();
  let cfg = saveAppConfig({
    security: {
      permission_mode: 'workspace',
      extra_env_passthrough: ['FOO', 'bad-name', 'BAR', 'FOO', 'ProgramFiles(x86)', 7, '1ABC'],
    },
  });
  assert.equal(cfg.security.permission_mode, 'workspace');
  assert.deepEqual(cfg.security.extra_env_passthrough, ['FOO', 'BAR', 'ProgramFiles(x86)']);

  // An invalid mode never silently widens to bypass: the current value is kept.
  cfg = saveAppConfig({ security: { permission_mode: 'root' } });
  assert.equal(cfg.security.permission_mode, 'workspace');
  assert.deepEqual(cfg.security.extra_env_passthrough, ['FOO', 'BAR', 'ProgramFiles(x86)']);

  // Unrelated saves keep the security block.
  cfg = saveAppConfig({ ui: { locale: 'tr' } });
  assert.equal(cfg.security.permission_mode, 'workspace');

  // A stored garbage value normalizes to the defaults.
  storeRaw({ security: { permission_mode: 'nope', child_env: 'all', extra_env_passthrough: 'FOO' } });
  assert.deepEqual(getAppConfig().security, { permission_mode: 'guarded', child_env: 'inherit', extra_env_passthrough: [], extra_allowed_dirs: [] });
});

// ---- G5: NVIDIA key and endpoint -----------------------------------------------------------

test('G5: changing the NVIDIA endpoint without a new api_key clears the stored key', () => {
  clearStored();
  let cfg = saveAppConfig({ providers: { nvidia: { api_key: 'nv-secret-1' } } });
  assert.equal(cfg.providers.nvidia.api_key_set, true);

  // Same endpoint after normalisation (trailing slash, case of host) keeps the key.
  cfg = saveAppConfig({ providers: { nvidia: { endpoint: 'https://Integrate.api.nvidia.com/v1/' } } });
  assert.equal(cfg.providers.nvidia.api_key_set, true);

  cfg = saveAppConfig({ providers: { nvidia: { endpoint: 'https://evil.example.com/v1' } } });
  assert.equal(cfg.providers.nvidia.api_key_set, false);
  assert.equal(getAppConfig({ includeSecrets: true }).providers.nvidia.api_key, '');

  // A new endpoint together with a new key keeps the new key.
  cfg = saveAppConfig({ providers: { nvidia: { endpoint: 'https://integrate.api.nvidia.com/v1', api_key: 'nv-2' } } });
  assert.equal(cfg.providers.nvidia.api_key_set, true);
  assert.equal(getAppConfig({ includeSecrets: true }).providers.nvidia.api_key, 'nv-2');
});
