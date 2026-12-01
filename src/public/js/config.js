import { fetchJson } from './api.js';
import {
  state,
  PROVIDER_IDS,
  DEFAULT_MODELS,
  CLI_META,
  escapeHtml,
  syncDefaultModelsFromConfig,
} from './state.js';
import { t, setLocale, applyStaticTranslations } from './i18n.js';
import { icon } from './icons.js';
import { showToast } from './toast.js';
import { trapFocus } from './focus-trap.js';

const CONFIG_STORAGE_KEY = 'rig-config';
const FONT_FAMILIES = {
  inter: 'Inter',
  system: 'Segoe UI / System',
  mono: 'JetBrains Mono',
};
// Bumped once when the default theme flipped from dark to light. A stored theme without
// this marker predates the flip (saveConfigLocal wrote rig-theme=dark for everyone).
export const THEME_VERSION = 2;

const DEFAULT_CONFIG = {
  providers: {
    agy: { enabled: true, default_model: DEFAULT_MODELS.agy },
    claude: { enabled: true, default_model: DEFAULT_MODELS.claude },
    codex: { enabled: true, default_model: DEFAULT_MODELS.codex },
    ollama: { enabled: false, default_model: DEFAULT_MODELS.ollama, endpoint: 'http://127.0.0.1:11434' },
    nvidia: { enabled: false, default_model: DEFAULT_MODELS.nvidia, endpoint: 'https://integrate.api.nvidia.com/v1' },
  },
  failover: {
    enabled: true,
    auto_reroute: true,
    allow_http_failover: false,
    turn_timeout_ms: 600000,
    max_task_hops: 8,
    priority: [...PROVIDER_IDS],
  },
  // Per-mission limits (the server pauses the team at a limit; 0 = off).
  limits: {
    max_turns_per_mission: 80,
    max_mission_minutes: 180,
    max_mission_cost_usd: 0,
  },
  ui: {
    theme: 'light',
    theme_v: THEME_VERSION,
    locale: 'en',
    font_family: 'inter',
    font_size: 14,
  },
  // Mirrors the server's security block (db.mjs); the server validates again on save.
  security: {
    permission_mode: 'guarded',
    child_env: 'inherit',
    extra_env_passthrough: [],
    extra_allowed_dirs: [],
  },
};

const PERMISSION_MODES = ['guarded', 'bypass', 'workspace', 'readonly'];
const EXPERIMENTAL_MODES = new Set(['workspace', 'readonly']);

/**
 * Pure: the permission mode choices in display order (guarded first) with translated label and
 * description; workspace / readonly are flagged experimental.
 */
export function permissionModeOptions(tr = t) {
  return PERMISSION_MODES.map((value) => ({
    value,
    label: tr(`cfg_sec_mode_${value}`),
    desc: tr(`cfg_sec_mode_${value}_desc`),
    experimental: EXPERIMENTAL_MODES.has(value),
  }));
}

// One folder path per line -> trimmed, non-empty, de-duplicated paths. Pure.
export function parseDirLines(text) {
  const dirs = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const dir = line.trim();
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  }
  return dirs;
}
const CHILD_ENV_POLICIES = ['inherit', 'minimal'];

/**
 * Pure: the per-mission limits. Turns and minutes are non-negative integers, cost a non-negative
 * number (cents precision); a missing, negative or non-numeric value falls back to its default.
 * `max_concurrent_processes` is passed through untouched when the server reports it.
 */
export function normalizeLimits(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const def = DEFAULT_CONFIG.limits;
  const num = (v) => (v === null || v === '' || typeof v === 'boolean' ? NaN : Number(v));
  const int = (v, d) => (Number.isFinite(num(v)) && num(v) >= 0 ? Math.floor(num(v)) : d);
  const cost = (v, d) => (Number.isFinite(num(v)) && num(v) >= 0 ? Math.round(num(v) * 100) / 100 : d);
  const out = {
    max_turns_per_mission: int(src.max_turns_per_mission, def.max_turns_per_mission),
    max_mission_minutes: int(src.max_mission_minutes, def.max_mission_minutes),
    max_mission_cost_usd: cost(src.max_mission_cost_usd, def.max_mission_cost_usd),
  };
  if (Number.isFinite(src.max_concurrent_processes)) out.max_concurrent_processes = src.max_concurrent_processes;
  return out;
}
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_()]*$/;

// One environment variable name per line -> valid names (trimmed, de-duplicated) and the
// rejected entries. Pure.
export function parseEnvNames(text) {
  const names = [];
  const invalid = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const name = line.trim();
    if (!name) continue;
    const bucket = ENV_NAME_RE.test(name) ? names : invalid;
    if (!bucket.includes(name)) bucket.push(name);
  }
  return { names, invalid };
}

export function normalizeSecurity(raw) {
  const sec = raw && typeof raw === 'object' ? raw : {};
  const def = DEFAULT_CONFIG.security;
  const list = Array.isArray(sec.extra_env_passthrough)
    ? sec.extra_env_passthrough.filter((n) => typeof n === 'string' && ENV_NAME_RE.test(n))
    : [];
  return {
    permission_mode: PERMISSION_MODES.includes(sec.permission_mode) ? sec.permission_mode : def.permission_mode,
    child_env: CHILD_ENV_POLICIES.includes(sec.child_env) ? sec.child_env : def.child_env,
    extra_env_passthrough: [...new Set(list)],
    extra_allowed_dirs: parseDirLines(
      Array.isArray(sec.extra_allowed_dirs)
        ? sec.extra_allowed_dirs.filter((d) => typeof d === 'string').join(String.fromCharCode(10))
        : ''
    ),
  };
}

// Raw textarea text of the Security tab while the modal is open, so invalid lines survive a
// re-render (only the valid names are written to the draft).
let envDraftText = null;
let dirsDraftText = null;
// Path returned by the last diagnostics export (kept across re-renders of the Security tab).
let diagnosticsPath = '';

/** Pure: whether the export button should be enabled (not while a request is running). */
export function diagnosticsButtonState(running) {
  return { disabled: Boolean(running), ariaBusy: running ? 'true' : 'false' };
}

async function exportDiagnosticsFromModal(btn) {
  if (btn.disabled) return;
  const busy = diagnosticsButtonState(true);
  btn.disabled = busy.disabled;
  btn.setAttribute('aria-busy', busy.ariaBusy);
  try {
    const res = await fetchJson('/api/diagnostics/export', { method: 'POST', body: '{}' });
    diagnosticsPath = String(res?.path || '');
    const box = document.getElementById('cfgDiagResult');
    const field = document.getElementById('cfgDiagPath');
    if (field) field.value = diagnosticsPath;
    box?.classList.toggle('hidden', !diagnosticsPath);
    if (diagnosticsPath) showToast(t('toast_diag_exported'), 'success');
  } catch (err) {
    showToast(err?.message || t('request_failed'), 'error');
  } finally {
    const idle = diagnosticsButtonState(false);
    btn.disabled = idle.disabled;
    btn.setAttribute('aria-busy', idle.ariaBusy);
  }
}

async function copyDiagnosticsPath() {
  try {
    await navigator.clipboard.writeText(diagnosticsPath);
    showToast(t('toast_diag_copied'), 'success');
  } catch {
    document.getElementById('cfgDiagPath')?.select?.();
  }
}

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
let configSaveTimer = null;
let cliPollTimer = null;
let onUiAppliedCb = () => {};
let onHealthRefreshCb = async () => {};

export function setOnUiApplied(fn) {
  onUiAppliedCb = fn || (() => {});
}

// A health read answers from the server cache while the CLI probes refresh in the background;
// reading again after this delay picks up the refreshed result.
export const HEALTH_REREAD_MS = 5000;

export function setHealthRefreshHandler(fn) {
  onHealthRefreshCb = typeof fn === 'function' ? fn : async () => {};
}

export function refreshOpenConfigModal() {
  if (state.configDraft) {
    renderConfigModal();
  }
}

function stopCliActionPoller() {
  if (cliPollTimer) {
    clearInterval(cliPollTimer);
    cliPollTimer = null;
  }
}

function startCliActionPoller(cli, action) {
  stopCliActionPoller();
  const prevVersion = state.cliHealth?.[cli]?.version || null;
  let attempts = 0;

  cliPollTimer = setInterval(async () => {
    attempts += 1;
    if (attempts > 40) {
      stopCliActionPoller();
      return;
    }
    try {
      await Promise.resolve(onHealthRefreshCb(true, cli));
      refreshOpenConfigModal();
      const info = state.cliHealth?.[cli];
      if (!info) return;
      if (action === 'login' && info.logged_in === true) {
        stopCliActionPoller();
        showToast(t('toast_cli_login_detected', { cli: cli.toUpperCase() }), 'success');
      } else if (
        action === 'update' &&
        (info.update_available === false || (info.version && info.version !== prevVersion))
      ) {
        stopCliActionPoller();
        showToast(
          t('toast_cli_update_detected', { cli: cli.toUpperCase(), ver: info.version || info.latest_version || '' }),
          'success'
        );
      }
    } catch {}
  }, 3000);
}

export function normalizeConfig(raw = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  PROVIDER_IDS.forEach((id) => {
    cfg.providers[id] = { ...cfg.providers[id], ...(raw.providers?.[id] || {}) };
    cfg.providers[id].enabled = Boolean(cfg.providers[id].enabled);
  });
  cfg.failover = { ...cfg.failover, ...(raw.failover || {}) };
  cfg.failover.enabled = cfg.failover.enabled !== undefined ? Boolean(cfg.failover.enabled) : true;
  cfg.failover.auto_reroute =
    cfg.failover.auto_reroute !== undefined ? Boolean(cfg.failover.auto_reroute) : true;
  cfg.failover.allow_http_failover = Boolean(cfg.failover.allow_http_failover);
  cfg.failover.turn_timeout_ms = clamp(Number(cfg.failover.turn_timeout_ms) || 600000, 10000, 3600000);
  cfg.failover.max_task_hops = clamp(Number(cfg.failover.max_task_hops) || 8, 1, 50);
  const prio = (cfg.failover.priority || []).filter((id) => PROVIDER_IDS.includes(id));
  cfg.failover.priority = [...new Set([...prio, ...PROVIDER_IDS])];

  const rawUi = raw.ui || {};
  // Only known ui keys survive, so retired settings (old panel widths/layout) are dropped.
  Object.keys(cfg.ui).forEach((key) => {
    if (rawUi[key] !== undefined) cfg.ui[key] = rawUi[key];
  });
  // One-time migration: a ui block stored before the light/Inter defaults (no theme_v) gets
  // the new theme, and the old persisted default font 'system' becomes 'inter'.
  if (rawUi.theme_v !== THEME_VERSION) {
    cfg.ui.theme = 'light';
    if (cfg.ui.font_family === 'system') cfg.ui.font_family = 'inter';
  }
  cfg.ui.theme = cfg.ui.theme === 'dark' ? 'dark' : 'light';
  cfg.ui.theme_v = THEME_VERSION;
  cfg.ui.locale = cfg.ui.locale === 'tr' ? 'tr' : 'en';
  if (!FONT_FAMILIES[cfg.ui.font_family]) cfg.ui.font_family = 'inter';
  cfg.ui.font_size = clamp(Number(cfg.ui.font_size) || 14, 12, 18);
  cfg.security = normalizeSecurity(raw.security);
  cfg.limits = normalizeLimits(raw.limits);
  return cfg;
}

// Merges the server's ui block over the local one. A server ui saved before the migration
// (no theme_v) must not override the local theme or font: its defaults were 'dark'/'system'.
export function mergeServerUi(localUi = {}, serverUi = {}) {
  const server = { ...(serverUi || {}) };
  if (server.theme_v !== THEME_VERSION) {
    delete server.theme;
    delete server.theme_v;
    delete server.font_family;
  }
  return { ...(localUi || {}), ...server };
}

function readLocalConfig() {
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || '{}') || {};
    const theme = localStorage.getItem('rig-theme');
    const locale = localStorage.getItem('rig-locale');
    if (theme) raw.ui = { ...(raw.ui || {}), theme };
    if (locale) raw.ui = { ...(raw.ui || {}), locale };
    return raw;
  } catch {
    return {};
  }
}

function saveConfigLocal(cfg) {
  try {
    const copy = structuredClone(cfg);
    PROVIDER_IDS.forEach((id) => delete copy.providers[id].api_key);
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(copy));
    localStorage.setItem('rig-theme', cfg.ui.theme);
    localStorage.setItem('rig-locale', cfg.ui.locale);
  } catch {}
}

state.config = normalizeConfig(readLocalConfig());

export async function loadConfig() {
  const local = readLocalConfig();
  state.config = normalizeConfig(local);
  try {
    const data = await fetchJson('/api/config');
    const server = data?.config || data || {};
    state.config = normalizeConfig({
      ...server,
      ui: mergeServerUi(local.ui, server.ui),
    });
    state.configServerOnline = true;
  } catch {
    state.configServerOnline = false;
  }
  syncDefaultModelsFromConfig(state.config);
  saveConfigLocal(state.config);
  applyUiConfig(state.config.ui);
}

function buildConfigPayload(cfg) {
  const payload = structuredClone(cfg);
  PROVIDER_IDS.forEach((id) => {
    const p = payload.providers[id];
    delete p.api_key_set;
    if (!(id === 'nvidia' && state.configKeyDirty)) delete p.api_key;
  });
  return payload;
}

export async function persistConfig() {
  saveConfigLocal(state.config);
  try {
    await fetchJson('/api/config', {
      method: 'POST',
      body: JSON.stringify(buildConfigPayload(state.config)),
    });
    state.configServerOnline = true;
    return true;
  } catch {
    state.configServerOnline = false;
    return false;
  }
}

export function schedulePersistConfig() {
  saveConfigLocal(state.config);
  clearTimeout(configSaveTimer);
  configSaveTimer = setTimeout(() => persistConfig(), 700);
}

export function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  const root = document.documentElement.classList;
  root.remove('dark', 'light');
  root.add(state.theme);
}

export function applyUiConfig(ui) {
  const root = document.documentElement;
  setLocale(ui.locale);
  applyTheme(ui.theme);
  applyStaticTranslations();
  root.dataset.font = ui.font_family;
  root.style.setProperty('--rig-font-scale', String(ui.font_size / 14));
  onUiAppliedCb();
}

export function updateUiConfig(patch) {
  state.config.ui = normalizeConfig({ ...state.config, ui: { ...state.config.ui, ...patch } }).ui;
  applyUiConfig(state.config.ui);
  schedulePersistConfig();
}

export function isProviderEnabled(id) {
  return Boolean(state.config.providers[id]?.enabled);
}

export function getDefaultModel(cli) {
  return state.config.providers[cli]?.default_model || DEFAULT_MODELS[cli] || '';
}

function getPath(obj, pathStr) {
  return pathStr.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

function setPath(obj, pathStr, value) {
  const keys = pathStr.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => (o[k] ??= {}), obj)[last] = value;
}

function setConfigStatus(text, tone = 'rig-text-muted') {
  const el = document.getElementById('configStatus');
  if (!el) return;
  el.className = `text-xs truncate ${tone}`;
  el.textContent = text;
}

// Focus trap of the open settings modal (M4); null while closed.
let releaseConfigTrap = null;

export function openConfigModal() {
  state.configDraft = structuredClone(state.config);
  state.configKeyDirty = false;
  envDraftText = null;
  dirsDraftText = null;
  setConfigStatus(
    state.configServerOnline ? '' : 'Server unreachable — using local settings.'
  );
  renderConfigModal();
  const modal = document.getElementById('configModal');
  modal?.classList.remove('hidden');
  if (modal && !releaseConfigTrap) {
    releaseConfigTrap = trapFocus(modal, { onEscape: () => closeConfigModal({ revert: true }) });
  }

  const needsProbe = ['agy', 'claude', 'codex'].some((id) => {
    if (state.config?.providers?.[id]?.enabled === false) return false;
    const info = state.cliHealth?.[id];
    return !info || (info.installed && info.logged_in !== true);
  });
  if (needsProbe) {
    Promise.resolve(onHealthRefreshCb(true))
      .then(() => refreshOpenConfigModal())
      .catch(() => {});
  }
}

function closeConfigModal({ revert }) {
  if (revert) applyUiConfig(state.config.ui);
  state.configDraft = null;
  envDraftText = null;
  dirsDraftText = null;
  document.getElementById('configModal')?.classList.add('hidden');
  const release = releaseConfigTrap;
  releaseConfigTrap = null;
  release?.();
}

async function saveConfigFromModal() {
  state.config = normalizeConfig(state.configDraft);
  syncDefaultModelsFromConfig(state.config);
  applyUiConfig(state.config.ui);
  clearTimeout(configSaveTimer);
  const ok = await persistConfig();
  if (!ok) {
    setConfigStatus('Failed to save on server — saved locally.', 'rig-tone-warn');
    return;
  }
  closeConfigModal({ revert: false });
  Promise.resolve(onHealthRefreshCb(false)).catch(() => {});
  showToast(t('toast_config_saved'), 'success');
}

function renderSwitch(pathStr, checked) {
  return `<label class="rig-switch"><input type="checkbox" data-cfg-path="${pathStr}" data-cfg-type="bool" ${
    checked ? 'checked' : ''
  } /><span></span></label>`;
}

function renderCliStatusBar(id, enabled = true) {
  if (!['agy', 'claude', 'codex'].includes(id)) return '';
  const h = state.cliHealth?.[id] || {};
  const installed = Boolean(h.installed);
  const versionBadge = h.version
    ? `<span class="rig-pill text-[10px] font-mono">v${escapeHtml(h.version)}</span>`
    : `<span class="rig-pill ${enabled ? 'rig-pill-danger' : ''} text-[10px]">${escapeHtml(
        installed ? 'v?' : t('cli_not_installed')
      )}</span>`;

  let authBadge = '';
  if (!enabled) {
    authBadge = `<span class="rig-pill text-[10px] rig-text-muted">Disabled</span>`;
  } else if (!installed) {
    authBadge = '';
  } else if (h.logged_in === true) {
    authBadge = `<span class="rig-pill rig-pill-success text-[10px]" title="${escapeHtml(
      h.auth_detail || ''
    )}">${escapeHtml(t('cli_logged_in'))}</span>`;
  } else if (h.logged_in === false) {
    authBadge = `<span class="rig-pill rig-pill-danger text-[10px]" title="${escapeHtml(
      h.auth_detail || ''
    )}">${escapeHtml(t('cli_login_needed'))}</span>`;
  }

  let updateBadge = '';
  if (installed && h.update_available && h.latest_version) {
    updateBadge = `<span class="rig-pill rig-pill-warn text-[10px] font-mono">${escapeHtml(
      t('cli_update_avail', { ver: h.latest_version })
    )}</span>`;
  } else if (installed && h.latest_version) {
    updateBadge = `<span class="rig-pill text-[10px] rig-text-muted">${escapeHtml(
      t('cli_up_to_date')
    )}</span>`;
  }

  const loginBtn = installed
    ? `<button type="button" data-cli-action="${id}:login" class="rig-btn rig-btn-xs ${
        enabled && h.logged_in === false ? 'rig-btn-primary' : 'rig-btn-soft'
      }">${escapeHtml(t('cli_btn_login'))}</button>`
    : '';
  const updateBtn = installed
    ? `<button type="button" data-cli-action="${id}:update" class="rig-btn rig-btn-xs ${
        h.update_available ? 'rig-btn-primary' : 'rig-btn-soft'
      }">${escapeHtml(t('cli_btn_update'))}</button>`
    : '';

  return `
    <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t rig-divider">
      <div class="flex flex-wrap items-center gap-1.5">
        ${versionBadge}
        ${authBadge}
        ${updateBadge}
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        ${loginBtn}
        ${updateBtn}
      </div>
    </div>
  `;
}

function renderConfigProviders() {
  const d = state.configDraft;
  const cards = PROVIDER_IDS.map((id) => {
    const p = d.providers[id];
    const meta = CLI_META[id];
    const models = state.providerModels[id] || [];
    const hasStoredKey = Boolean(p.api_key_set || p.api_key);
    const testLabel = id === 'nvidia' ? 'Test & Fetch Models' : 'Fetch Ollama Models';
    return `
      <div class="rig-surface-alt rounded-xl p-4 space-y-3 ${
        p.enabled ? 'rig-card-enabled' : ''
      }" data-provider="${id}">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <span class="${meta.badgeClass}">${escapeHtml(meta.shortLabel)}</span>
            <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(meta.label)}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-[11px] font-semibold ${
              p.enabled ? 'rig-tone-success' : 'rig-text-muted'
            }">${p.enabled ? 'Active' : 'Disabled'}</span>
            ${renderSwitch(`providers.${id}.enabled`, p.enabled)}
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="block">
            <span class="block text-[11px] rig-text-muted mb-1">Default Model</span>
            <input type="text" list="cfgModels-${id}" data-cfg-path="providers.${id}.default_model" value="${escapeHtml(
      p.default_model || ''
    )}" class="rig-input font-mono" />
            <datalist id="cfgModels-${id}">${models
      .map((m) => `<option value="${escapeHtml(m)}"></option>`)
      .join('')}</datalist>
          </label>
          ${
            'endpoint' in p
              ? `<label class="block">
                  <span class="block text-[11px] rig-text-muted mb-1">Endpoint</span>
                  <input type="url" data-cfg-path="providers.${id}.endpoint" value="${escapeHtml(
                  p.endpoint || ''
                )}" class="rig-input font-mono" />
                </label>`
              : ''
          }
          ${
            id === 'nvidia'
              ? `<label class="block sm:col-span-2">
                  <span class="block text-[11px] rig-text-muted mb-1">API Token</span>
                  <div class="flex gap-1.5">
                    <input type="password" id="cfgNvidiaToken" autocomplete="off" spellcheck="false" data-cfg-path="providers.nvidia.api_key"
                      value="${state.configKeyDirty ? escapeHtml(p.api_key || '') : ''}"
                      placeholder="${
                        hasStoredKey ? '•••••••• stored (enter new token to replace)' : 'nvapi-...'
                      }" class="rig-input font-mono flex-1" />
                    <button type="button" id="btnToggleTokenVisibility" class="rig-btn rig-btn-sm shrink-0" title="Show / Hide">${icon(
                      'eye',
                      'w-3.5 h-3.5'
                    )}</button>
                  </div>
                </label>`
              : ''
          }
        </div>
        ${renderCliStatusBar(id, p.enabled)}
        ${
          id === 'nvidia' || id === 'ollama'
            ? `<div class="flex items-center gap-3">
                <button type="button" data-test-provider="${id}" class="btn-cfg-test rig-btn rig-btn-xs rig-btn-soft">${testLabel}</button>
                <span id="cfgTestResult-${id}" class="text-[11px] rig-text-muted truncate">${
                  models.length ? `${models.length} models found` : ''
                }</span>
              </div>`
            : ''
        }
      </div>
    `;
  }).join('');

  return `
    <div class="flex items-start justify-between gap-3">
      <div>
        <h4 class="text-sm font-bold rig-text-primary">${escapeHtml(t('cfg_tab_providers'))}</h4>
        <p class="text-xs rig-text-muted mt-0.5">Disabled providers are skipped during failover and team creation.</p>
      </div>
      <button type="button" id="btnRefreshCliStatus" class="rig-btn rig-btn-xs rig-btn-soft shrink-0">${icon(
        'refresh',
        'w-3.5 h-3.5'
      )}<span>${escapeHtml(t('cli_btn_refresh'))}</span></button>
    </div>
    <div class="grid grid-cols-1 xl:grid-cols-2 gap-3">${cards}</div>
  `;
}

function renderConfigFailover() {
  const f = state.configDraft.failover;
  state.configDraft.limits ??= normalizeLimits(null);
  const lim = state.configDraft.limits;
  const rows = f.priority
    .map((id, idx) => {
      const meta = CLI_META[id];
      const enabled = Boolean(state.configDraft.providers[id]?.enabled);
      return `
        <li class="rig-surface-alt flex items-center justify-between gap-2 rounded-lg px-3 py-2 ${
          enabled ? '' : 'opacity-50'
        }">
          <span class="text-xs rig-text-primary"><span class="font-mono rig-text-muted mr-2">${
            idx + 1
          }.</span>${escapeHtml(meta.label)}${
        enabled ? '' : ' <span class="text-[11px] rig-text-muted">(Disabled)</span>'
      }</span>
          <span class="flex gap-1">
            <button type="button" data-move="${id}" data-dir="-1" ${
        idx === 0 ? 'disabled' : ''
      } class="rig-btn rig-btn-xs">↑</button>
            <button type="button" data-move="${id}" data-dir="1" ${
        idx === f.priority.length - 1 ? 'disabled' : ''
      } class="rig-btn rig-btn-xs">↓</button>
          </span>
        </li>
      `;
    })
    .join('');

  return `
    <div>
      <h4 class="text-sm font-bold rig-text-primary">${escapeHtml(t('cfg_tab_failover'))}</h4>
      <p class="text-xs rig-text-muted mt-0.5">Configure provider failover, turn timeouts, and ping-pong loop guardrails.</p>
    </div>
    <div class="rig-surface-alt rounded-xl divide-y rig-divider">
      <div class="flex items-center justify-between gap-4 p-4">
        <div>
          <div class="text-xs font-semibold rig-text-primary">Automatic Provider Failover</div>
          <div class="text-[11px] rig-text-muted">Fallback to the next active provider in priority order on failure.</div>
        </div>
        ${renderSwitch('failover.enabled', f.enabled)}
      </div>
      <div class="flex items-center justify-between gap-4 p-4">
        <div>
          <div class="text-xs font-semibold rig-text-primary">Automatic Task Re-route</div>
          <div class="text-[11px] rig-text-muted">Re-assign tasks to another idle specialist if a worker fails completely.</div>
        </div>
        ${renderSwitch('failover.auto_reroute', f.auto_reroute)}
      </div>
      <div class="flex items-center justify-between gap-4 p-4">
        <div>
          <div class="text-xs font-semibold rig-text-primary">Allow CLI → HTTP Provider Failover</div>
          <div class="text-[11px] rig-text-muted">Allow tool-based CLI seats to fail over to tool-less HTTP models (Ollama / NVIDIA).</div>
        </div>
        ${renderSwitch('failover.allow_http_failover', f.allow_http_failover)}
      </div>
      <div class="grid grid-cols-2 gap-4 p-4">
        <label class="block">
          <span class="block text-xs font-semibold rig-text-primary mb-1">Turn Timeout (ms)</span>
          <input type="number" min="10000" max="3600000" step="1000" data-cfg-path="failover.turn_timeout_ms" data-cfg-type="number" value="${escapeHtml(
            f.turn_timeout_ms
          )}" class="rig-input font-mono" />
        </label>
        <label class="block">
          <span class="block text-xs font-semibold rig-text-primary mb-1">Max Task Hops (Loop Breaker)</span>
          <input type="number" min="1" max="50" step="1" data-cfg-path="failover.max_task_hops" data-cfg-type="number" value="${escapeHtml(
            f.max_task_hops
          )}" class="rig-input font-mono" />
        </label>
      </div>
    </div>
    <div class="rig-surface-alt rounded-xl p-4 space-y-3">
      <div class="grid grid-cols-3 gap-4">
        <label class="block">
          <span class="block text-xs font-semibold rig-text-primary mb-1">${escapeHtml(t('cfg_limit_turns'))}</span>
          <input type="number" min="0" step="1" data-cfg-path="limits.max_turns_per_mission" data-cfg-type="number" aria-describedby="cfgLimitsHelp" value="${escapeHtml(
            String(lim.max_turns_per_mission)
          )}" class="rig-input font-mono" />
        </label>
        <label class="block">
          <span class="block text-xs font-semibold rig-text-primary mb-1">${escapeHtml(t('cfg_limit_minutes'))}</span>
          <input type="number" min="0" step="1" data-cfg-path="limits.max_mission_minutes" data-cfg-type="number" aria-describedby="cfgLimitsHelp" value="${escapeHtml(
            String(lim.max_mission_minutes)
          )}" class="rig-input font-mono" />
        </label>
        <label class="block">
          <span class="block text-xs font-semibold rig-text-primary mb-1">${escapeHtml(t('cfg_limit_cost'))}</span>
          <input type="number" min="0" step="0.01" data-cfg-path="limits.max_mission_cost_usd" data-cfg-type="number" aria-describedby="cfgLimitsHelp" value="${escapeHtml(
            String(lim.max_mission_cost_usd)
          )}" class="rig-input font-mono" />
        </label>
      </div>
      <p id="cfgLimitsHelp" class="text-[11px] rig-text-muted">${escapeHtml(t('cfg_limits_help'))}</p>
    </div>
    <div>
      <div class="text-xs font-semibold rig-text-primary mb-2">Failover Priority Order</div>
      <ol class="space-y-1.5">${rows}</ol>
    </div>
  `;
}

function renderConfigAppearance() {
  const ui = state.configDraft.ui;
  const themeBtn = (value, label) => {
    const active = ui.theme === value;
    return `<button type="button" role="radio" aria-checked="${active}" data-theme-choice="${value}" class="rig-seg-btn flex-1 justify-center ${
      active ? 'is-active' : ''
    }">${escapeHtml(label)}</button>`;
  };

  return `
    <div>
      <h4 class="text-sm font-bold rig-text-primary">${escapeHtml(t('cfg_tab_appearance'))}</h4>
      <p class="text-xs rig-text-muted mt-0.5">${escapeHtml(t('cfg_appearance_hint'))}</p>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div class="space-y-2">
        <div id="cfgThemeLabel" class="text-xs font-semibold rig-text-secondary">${escapeHtml(t('cfg_theme_label'))}</div>
        <div data-cfg="ui.theme" role="radiogroup" aria-labelledby="cfgThemeLabel" class="rig-segmented flex">${themeBtn(
          'light',
          t('theme_to_light')
        )}${themeBtn('dark', t('theme_to_dark'))}</div>
      </div>
      <label class="block">
        <span class="block text-xs font-semibold rig-text-secondary mb-2">${escapeHtml(
          t('cfg_lang_label')
        )}</span>
        <select data-cfg="ui.locale" data-cfg-path="ui.locale" class="rig-select">
          <option value="en" ${ui.locale === 'en' ? 'selected' : ''}>English (EN)</option>
          <option value="tr" ${ui.locale === 'tr' ? 'selected' : ''}>Türkçe (TR)</option>
        </select>
      </label>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <label class="block">
        <span class="block text-xs font-semibold rig-text-secondary mb-1">${escapeHtml(t('cfg_font_family'))}</span>
        <select data-cfg-path="ui.font_family" class="rig-select">
          ${Object.entries(FONT_FAMILIES)
            .map(
              ([value, label]) =>
                `<option value="${value}" ${
                  ui.font_family === value ? 'selected' : ''
                }>${label}</option>`
            )
            .join('')}
        </select>
      </label>
      <label class="block">
        <span class="flex justify-between text-xs font-semibold rig-text-secondary mb-1"><span>${escapeHtml(t('cfg_font_size'))}</span><span id="cfgLabel-font_size" class="font-mono" style="color: var(--accent-text)">${ui.font_size}px</span></span>
        <input type="range" min="12" max="18" step="1" value="${ui.font_size}" data-cfg-path="ui.font_size" data-cfg-type="number" class="w-full rig-range" />
      </label>
    </div>
  `;
}

function renderConfigSecurity() {
  state.configDraft.security ??= normalizeConfig({}).security;
  const sec = state.configDraft.security;
  const minimal = sec.child_env === 'minimal';
  const envText = envDraftText ?? sec.extra_env_passthrough.join('\n');
  const { invalid } = parseEnvNames(envText);

  const modes = permissionModeOptions();
  const dirsText = dirsDraftText ?? (sec.extra_allowed_dirs || []).join('\n');
  const modeOption = (m) => {
    const checked = sec.permission_mode === m.value;
    return `
      <label class="rig-sec-option ${checked ? 'is-selected' : ''}">
        <input type="radio" name="cfgPermissionMode" value="${m.value}" data-cfg-path="security.permission_mode" aria-describedby="cfgPermDesc-${m.value}" ${
      checked ? 'checked' : ''
    } />
        <span class="rig-sec-option-text">
          <span class="rig-sec-option-title">${escapeHtml(m.label)}${
      m.experimental ? `<span class="rig-sec-badge">${escapeHtml(t('cfg_sec_experimental'))}</span>` : ''
    }</span>
          <span id="cfgPermDesc-${m.value}" class="rig-sec-option-desc">${escapeHtml(m.desc)}</span>
        </span>
      </label>`;
  };

  return `
    <div>
      <h4 class="text-sm font-bold rig-text-primary">${escapeHtml(t('cfg_tab_security'))}</h4>
      <p class="text-xs rig-text-muted mt-0.5">${escapeHtml(t('cfg_sec_intro'))}</p>
    </div>
    <fieldset class="rig-sec-group">
      <legend class="rig-sec-legend">${escapeHtml(t('cfg_sec_mode_label'))}</legend>
      ${modes.map(modeOption).join('')}
      ${
        sec.permission_mode === 'bypass'
          ? `<p class="rig-sec-warning" role="note">${escapeHtml(t('cfg_sec_bypass_warning'))}</p>`
          : ''
      }
      <p class="rig-sec-note">${escapeHtml(t('cfg_sec_experimental_note'))}</p>
    </fieldset>
    <div class="rig-sec-group">
      <label class="block">
        <span class="rig-sec-legend">${escapeHtml(t('cfg_sec_env_label'))}</span>
        <select data-cfg-path="security.child_env" class="rig-select" aria-describedby="cfgEnvDesc">
          <option value="inherit" ${minimal ? '' : 'selected'}>${escapeHtml(t('cfg_sec_env_inherit'))}</option>
          <option value="minimal" ${minimal ? 'selected' : ''}>${escapeHtml(t('cfg_sec_env_minimal'))}</option>
        </select>
      </label>
      <p id="cfgEnvDesc" class="rig-sec-option-desc">${escapeHtml(
        minimal ? t('cfg_sec_env_minimal_desc') : t('cfg_sec_env_inherit_desc')
      )}</p>
      <label for="cfgEnvExtra" class="rig-sec-legend">${escapeHtml(t('cfg_sec_env_extra_label'))}</label>
      <textarea id="cfgEnvExtra" data-sec-env rows="4" spellcheck="false" autocomplete="off" class="rig-textarea font-mono" aria-describedby="cfgEnvExtraHelp cfgEnvHint" aria-invalid="${
        invalid.length ? 'true' : 'false'
      }" ${minimal ? '' : 'disabled'}>${escapeHtml(envText)}</textarea>
      <p id="cfgEnvExtraHelp" class="rig-sec-option-desc">${escapeHtml(
        minimal ? t('cfg_sec_env_extra_help') : t('cfg_sec_env_extra_disabled')
      )}</p>
      <p id="cfgEnvHint" class="rig-sec-invalid ${invalid.length ? '' : 'hidden'}" aria-live="polite">${escapeHtml(
        invalid.length ? t('cfg_sec_env_invalid', { names: invalid.join(', ') }) : ''
      )}</p>
    </div>
    <div class="rig-sec-group">
      <label for="cfgAllowedDirs" class="rig-sec-legend">${escapeHtml(t('cfg_sec_dirs_label'))}</label>
      <textarea id="cfgAllowedDirs" data-sec-dirs rows="3" spellcheck="false" autocomplete="off" class="rig-textarea font-mono" aria-describedby="cfgAllowedDirsHelp">${escapeHtml(
        dirsText
      )}</textarea>
      <p id="cfgAllowedDirsHelp" class="rig-sec-option-desc">${escapeHtml(t('cfg_sec_dirs_help'))}</p>
    </div>
    <div class="rig-sec-group">
      <span class="rig-sec-legend">${escapeHtml(t('cfg_diag_title'))}</span>
      <p class="rig-sec-option-desc">${escapeHtml(t('cfg_diag_desc'))}</p>
      <div>
        <button type="button" id="btnExportDiagnostics" class="rig-btn">${escapeHtml(t('cfg_diag_export'))}</button>
      </div>
      <div id="cfgDiagResult" class="flex items-center gap-2 ${diagnosticsPath ? '' : 'hidden'}">
        <input type="text" id="cfgDiagPath" readonly class="rig-input font-mono" aria-label="${escapeHtml(
          t('cfg_diag_path_label')
        )}" value="${escapeHtml(diagnosticsPath)}" />
        <button type="button" id="btnCopyDiagPath" class="rig-btn">${escapeHtml(t('cfg_diag_copy'))}</button>
      </div>
    </div>
  `;
}

// Writes only the valid names to the draft and updates the inline hint without a re-render
// (a re-render would steal focus from the textarea on every keystroke).
function updateEnvDraft(textarea) {
  if (!state.configDraft) return;
  envDraftText = textarea.value;
  const { names, invalid } = parseEnvNames(envDraftText);
  state.configDraft.security ??= normalizeConfig({}).security;
  state.configDraft.security.extra_env_passthrough = names;
  textarea.setAttribute('aria-invalid', invalid.length ? 'true' : 'false');
  const hint = document.getElementById('cfgEnvHint');
  if (hint) {
    hint.textContent = invalid.length ? t('cfg_sec_env_invalid', { names: invalid.join(', ') }) : '';
    hint.classList.toggle('hidden', !invalid.length);
  }
}

function updateDirsDraft(textarea) {
  if (!state.configDraft) return;
  dirsDraftText = textarea.value;
  state.configDraft.security ??= normalizeConfig({}).security;
  state.configDraft.security.extra_allowed_dirs = parseDirLines(dirsDraftText);
}

// index.html ships the first three tabs; the Security tab is added here so the markup stays
// in one place with its renderer.
function ensureSecurityTabButton() {
  if (document.querySelector('[data-config-tab="security"]')) return;
  const anchor = document.querySelector('.config-tab-btn[data-config-tab="appearance"]');
  if (!anchor) return;
  anchor.insertAdjacentHTML(
    'afterend',
    `<button type="button" data-config-tab="security" data-i18n="cfg_tab_security" class="config-tab-btn rig-btn rig-btn-ghost w-full justify-start">${escapeHtml(
      t('cfg_tab_security')
    )}</button>`
  );
}

export function renderConfigModal() {
  document.querySelectorAll('.config-tab-btn').forEach((btn) => {
    const active = btn.dataset.configTab === state.configTab;
    btn.className = `config-tab-btn rig-btn w-full justify-start ${
      active ? 'rig-btn-primary' : 'rig-btn-ghost'
    }`;
  });
  const body = document.getElementById('configBody');
  if (!body || !state.configDraft) return;
  body.innerHTML =
    state.configTab === 'providers'
      ? renderConfigProviders()
      : state.configTab === 'failover'
      ? renderConfigFailover()
      : state.configTab === 'security'
      ? renderConfigSecurity()
      : renderConfigAppearance();
}

function readCfgInput(el) {
  const type = el.dataset.cfgType;
  if (type === 'bool') return el.checked;
  if (type === 'bool-select') return el.value === '1';
  if (type === 'number') return Number(el.value);
  return el.value;
}

async function testProviderFromModal(id) {
  const p = state.configDraft.providers[id];
  const resultEl = document.getElementById(`cfgTestResult-${id}`);
  if (!resultEl) return;
  resultEl.className = 'text-[11px] rig-text-muted truncate';
  resultEl.textContent = 'Testing connection...';
  const body = { provider: id, endpoint: p.endpoint };
  if (id === 'nvidia' && state.configKeyDirty && p.api_key) body.api_key = p.api_key;

  try {
    const data = await fetchJson('/api/config/test-provider', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const models = (data.models || [])
      .map((m) => (typeof m === 'string' ? m : m.id || m.name || m.model))
      .filter(Boolean);
    state.providerModels[id] = models;
    const list = document.getElementById(`cfgModels-${id}`);
    if (list) list.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    resultEl.className = 'text-[11px] rig-tone-success truncate';
    resultEl.textContent = `Connected (${models.length} models)`;
    resultEl.title = models.join(', ');
  } catch (err) {
    resultEl.className = 'text-[11px] rig-tone-danger truncate';
    resultEl.textContent = `${err.message}`;
    resultEl.title = err.message;
  }
}

export function bindConfigModal() {
  document.getElementById('btnOpenConfig')?.addEventListener('click', openConfigModal);
  document.getElementById('btnCloseConfig')?.addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnCancelConfig')?.addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnSaveConfig')?.addEventListener('click', saveConfigFromModal);
  ensureSecurityTabButton();
  document.querySelectorAll('.config-tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.configTab = btn.dataset.configTab;
      renderConfigModal();
    })
  );

  const body = document.getElementById('configBody');
  if (!body) return;
  const onFieldChange = (e) => {
    const dirsEl = e.target.closest('[data-sec-dirs]');
    if (dirsEl) {
      updateDirsDraft(dirsEl);
      return;
    }
    const envEl = e.target.closest('[data-sec-env]');
    if (envEl) {
      updateEnvDraft(envEl);
      return;
    }
    const el = e.target.closest('[data-cfg-path]');
    if (!el || !state.configDraft) return;
    const pathStr = el.dataset.cfgPath;
    setPath(state.configDraft, pathStr, readCfgInput(el));
    if (pathStr === 'providers.nvidia.api_key') state.configKeyDirty = true;

    if (pathStr.startsWith('ui.')) {
      state.configDraft.ui = normalizeConfig({ ...state.configDraft, ui: state.configDraft.ui }).ui;
      applyUiConfig(state.configDraft.ui);
      const label = document.getElementById(`cfgLabel-${pathStr.slice(3)}`);
      if (label) label.textContent = `${getPath(state.configDraft, pathStr)}px`;
    }
    if (
      e.type === 'change' &&
      (el.dataset.cfgType === 'bool' ||
        pathStr === 'ui.locale' ||
        pathStr === 'security.permission_mode' ||
        pathStr === 'security.child_env')
    ) {
      renderConfigModal();
      // Keep keyboard focus on the control that was just changed (arrow keys in the radio group).
      if (pathStr === 'security.permission_mode') {
        body.querySelector('input[name="cfgPermissionMode"]:checked')?.focus();
      } else if (pathStr === 'security.child_env') {
        body.querySelector('[data-cfg-path="security.child_env"]')?.focus();
      }
    }
  };
  body.addEventListener('input', onFieldChange);
  body.addEventListener('change', onFieldChange);

  body.addEventListener('click', (e) => {
    const diagBtn = e.target.closest('#btnExportDiagnostics');
    if (diagBtn) {
      exportDiagnosticsFromModal(diagBtn);
      return;
    }
    if (e.target.closest('#btnCopyDiagPath')) {
      copyDiagnosticsPath();
      return;
    }
    const themeBtn = e.target.closest('[data-theme-choice]');
    if (themeBtn) {
      state.configDraft.ui.theme = themeBtn.dataset.themeChoice;
      applyUiConfig(state.configDraft.ui);
      renderConfigModal();
      return;
    }
    const moveBtn = e.target.closest('[data-move]');
    if (moveBtn) {
      const prio = state.configDraft.failover.priority;
      const i = prio.indexOf(moveBtn.dataset.move);
      const j = i + Number(moveBtn.dataset.dir);
      if (j >= 0 && j < prio.length) [prio[i], prio[j]] = [prio[j], prio[i]];
      renderConfigModal();
      return;
    }
    const testBtn = e.target.closest('[data-test-provider]');
    if (testBtn) {
      testProviderFromModal(testBtn.dataset.testProvider);
      return;
    }
    const cliActionBtn = e.target.closest('[data-cli-action]');
    if (cliActionBtn) {
      const [cli, action] = String(cliActionBtn.dataset.cliAction || '').split(':');
      if (cli && action) {
        cliActionBtn.disabled = true;
        fetchJson('/api/cli/action', {
          method: 'POST',
          body: JSON.stringify({ cli, action }),
        })
          .then((res) => {
            showToast(t('toast_cli_terminal_opened', { cmd: res.command || `${cli} ${action}` }), 'info');
            startCliActionPoller(cli, action);
          })
          .catch((err) => {
            showToast(err.message || t('request_failed'), 'error');
          })
          .finally(() => {
            cliActionBtn.disabled = false;
          });
      }
      return;
    }
    const refreshBtn = e.target.closest('#btnRefreshCliStatus');
    if (refreshBtn) {
      refreshBtn.disabled = true;
      Promise.resolve(onHealthRefreshCb(true))
        .then(() => {
          renderConfigModal();
          showToast(t('toast_cli_refreshed'), 'success');
        })
        .catch(() => {})
        .finally(() => {
          refreshBtn.disabled = false;
        });
      setTimeout(() => {
        Promise.resolve(onHealthRefreshCb())
          .then(() => refreshOpenConfigModal())
          .catch(() => {});
      }, HEALTH_REREAD_MS);
      return;
    }
    if (e.target.closest('#btnToggleTokenVisibility')) {
      const input = document.getElementById('cfgNvidiaToken');
      if (input) input.type = input.type === 'password' ? 'text' : 'password';
      return;
    }
  });
}
