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

const CONFIG_STORAGE_KEY = 'rig-config';
export const PANEL_LIMITS = {
  leftDock: { key: 'left_width', cssVar: '--rig-left-w', min: 210, max: 460, def: 272 },
  rightPanel: { key: 'right_width', cssVar: '--rig-right-w', min: 340, max: 1100, def: 460 },
};
const FONT_FAMILIES = {
  system: 'Segoe UI / System',
  inter: 'Segoe UI Text / Inter',
  mono: 'Cascadia / JetBrains Mono',
  serif: 'Georgia / Serif',
};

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
  ui: {
    theme: 'dark',
    locale: 'en',
    font_family: 'system',
    font_size: 14,
    left_width: PANEL_LIMITS.leftDock.def,
    right_width: PANEL_LIMITS.rightPanel.def,
    swap_panels: false,
  },
};

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
let configSaveTimer = null;
let cliPollTimer = null;
let onUiAppliedCb = () => {};
let onHealthRefreshCb = async () => {};

export function setOnUiApplied(fn) {
  onUiAppliedCb = fn || (() => {});
}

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

  cfg.ui = { ...cfg.ui, ...(raw.ui || {}) };
  cfg.ui.theme = cfg.ui.theme === 'light' ? 'light' : 'dark';
  cfg.ui.locale = cfg.ui.locale === 'tr' ? 'tr' : 'en';
  if (!FONT_FAMILIES[cfg.ui.font_family]) cfg.ui.font_family = 'system';
  cfg.ui.font_size = clamp(Number(cfg.ui.font_size) || 14, 12, 18);
  cfg.ui.left_width = clamp(
    Number(cfg.ui.left_width) || PANEL_LIMITS.leftDock.def,
    PANEL_LIMITS.leftDock.min,
    PANEL_LIMITS.leftDock.max
  );
  cfg.ui.right_width = clamp(
    Number(cfg.ui.right_width) || PANEL_LIMITS.rightPanel.def,
    PANEL_LIMITS.rightPanel.min,
    PANEL_LIMITS.rightPanel.max
  );
  cfg.ui.swap_panels = Boolean(cfg.ui.swap_panels);
  return cfg;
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
      ui: { ...(local.ui || {}), ...(server.ui || {}) },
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
  state.theme = theme === 'light' ? 'light' : 'dark';
  const root = document.documentElement.classList;
  root.remove('dark', 'light');
  root.add(state.theme);
  const btn = document.getElementById('btnThemeToggle');
  if (btn) {
    btn.innerHTML =
      state.theme === 'dark'
        ? `${icon('sun', 'w-3.5 h-3.5')}<span>${escapeHtml(t('theme_to_light'))}</span>`
        : `${icon('moon', 'w-3.5 h-3.5')}<span>${escapeHtml(t('theme_to_dark'))}</span>`;
    btn.title = t('theme_toggle_title');
  }
}

export function applyUiConfig(ui) {
  const root = document.documentElement;
  setLocale(ui.locale);
  applyTheme(ui.theme);
  applyStaticTranslations();
  const locBtn = document.getElementById('btnLocaleToggle');
  if (locBtn) {
    locBtn.textContent = ui.locale === 'tr' ? 'TR' : 'EN';
  }
  root.dataset.font = ui.font_family;
  root.style.setProperty('--rig-font-scale', String(ui.font_size / 14));
  root.style.setProperty('--rig-left-w', `${ui.left_width}px`);
  root.style.setProperty('--rig-right-w', `${ui.right_width}px`);
  root.classList.toggle('swap-panels', ui.swap_panels);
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

export function bindPanelResizers() {
  document.querySelectorAll('.rig-resizer').forEach((resizer) => {
    const panelId = resizer.dataset.panel;
    const limits = PANEL_LIMITS[panelId];

    resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const panel = document.getElementById(panelId);
      const sign = panel.getBoundingClientRect().left < resizer.getBoundingClientRect().left ? 1 : -1;
      const startX = e.clientX;
      const startW = panel.getBoundingClientRect().width;
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add('is-dragging');
      document.body.classList.add('is-resizing');

      const onMove = (ev) => {
        const w = Math.round(clamp(startW + sign * (ev.clientX - startX), limits.min, limits.max));
        state.config.ui[limits.key] = w;
        document.documentElement.style.setProperty(limits.cssVar, `${w}px`);
      };
      const onUp = () => {
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        resizer.removeEventListener('pointercancel', onUp);
        resizer.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing');
        schedulePersistConfig();
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
      resizer.addEventListener('pointercancel', onUp);
    });

    resizer.addEventListener('dblclick', () => updateUiConfig({ [limits.key]: limits.def }));
  });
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

export function openConfigModal() {
  state.configDraft = structuredClone(state.config);
  state.configKeyDirty = false;
  setConfigStatus(
    state.configServerOnline ? '' : 'Server unreachable — using local settings.'
  );
  renderConfigModal();
  document.getElementById('configModal')?.classList.remove('hidden');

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
  document.getElementById('configModal')?.classList.add('hidden');
}

async function saveConfigFromModal() {
  state.config = normalizeConfig(state.configDraft);
  syncDefaultModelsFromConfig(state.config);
  applyUiConfig(state.config.ui);
  clearTimeout(configSaveTimer);
  const ok = await persistConfig();
  if (!ok) {
    setConfigStatus('Failed to save on server — saved locally.', 'text-amber-500');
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
    <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-500/15">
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
        p.enabled ? 'border-emerald-500/40' : ''
      }" data-provider="${id}">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <span class="${meta.badgeClass}">${escapeHtml(meta.shortLabel)}</span>
            <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(meta.label)}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-[11px] font-semibold ${
              p.enabled ? 'text-emerald-600 dark:text-emerald-300' : 'rig-text-muted'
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
    <div>
      <div class="text-xs font-semibold rig-text-primary mb-2">Failover Priority Order</div>
      <ol class="space-y-1.5">${rows}</ol>
    </div>
  `;
}

function renderConfigAppearance() {
  const ui = state.configDraft.ui;
  const themeBtn = (value, label) => `
    <button type="button" data-theme-choice="${value}" class="rig-btn flex-1 ${
      ui.theme === value ? 'rig-btn-primary' : ''
    }">${label}</button>`;
  const widthRow = (panelId, label) => {
    const l = PANEL_LIMITS[panelId];
    return `
      <label class="block">
        <span class="flex justify-between text-[11px] rig-text-muted mb-1"><span>${label}</span><span id="cfgLabel-${l.key}" class="font-mono font-semibold" style="color: var(--accent-text)">${ui[l.key]}px</span></span>
        <input type="range" min="${l.min}" max="${l.max}" step="10" value="${ui[l.key]}" data-cfg-path="ui.${l.key}" data-cfg-type="number" class="w-full accent-blue-500" />
      </label>`;
  };

  return `
    <div>
      <h4 class="text-sm font-bold rig-text-primary">${escapeHtml(t('cfg_tab_appearance'))}</h4>
      <p class="text-xs rig-text-muted mt-0.5">Changes preview live; press Save Settings to persist.</p>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div class="space-y-2">
        <div class="text-xs font-semibold rig-text-secondary">Theme</div>
        <div class="flex gap-2">${themeBtn('dark', t('theme_to_dark'))}${themeBtn(
    'light',
    t('theme_to_light')
  )}</div>
      </div>
      <label class="block">
        <span class="block text-xs font-semibold rig-text-secondary mb-2">${escapeHtml(
          t('cfg_lang_label')
        )}</span>
        <select data-cfg-path="ui.locale" class="rig-select">
          <option value="en" ${ui.locale === 'en' ? 'selected' : ''}>English (EN)</option>
          <option value="tr" ${ui.locale === 'tr' ? 'selected' : ''}>Türkçe (TR)</option>
        </select>
      </label>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <label class="block">
        <span class="block text-xs font-semibold rig-text-secondary mb-1">Font Family</span>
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
        <span class="flex justify-between text-xs font-semibold rig-text-secondary mb-1"><span>Font Size</span><span id="cfgLabel-font_size" class="font-mono" style="color: var(--accent-text)">${ui.font_size}px</span></span>
        <input type="range" min="12" max="18" step="1" value="${ui.font_size}" data-cfg-path="ui.font_size" data-cfg-type="number" class="w-full accent-blue-500" />
      </label>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
      ${widthRow('leftDock', 'Sidebar Width')}
      ${widthRow('rightPanel', 'Chat / Inspector Width')}
    </div>
    <div class="flex items-end gap-3">
      <label class="block flex-1">
        <span class="block text-xs font-semibold rig-text-secondary mb-1">Panel Layout</span>
        <select data-cfg-path="ui.swap_panels" data-cfg-type="bool-select" class="rig-select">
          <option value="0" ${ui.swap_panels ? '' : 'selected'}>Projects Left, Inspector Right</option>
          <option value="1" ${ui.swap_panels ? 'selected' : ''}>Inspector Left, Projects Right</option>
        </select>
      </label>
      <button type="button" id="btnCfgResetWidths" class="rig-btn">Reset Widths</button>
    </div>
  `;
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
    resultEl.className = 'text-[11px] text-emerald-600 dark:text-emerald-300 truncate';
    resultEl.textContent = `Connected (${models.length} models)`;
    resultEl.title = models.join(', ');
  } catch (err) {
    resultEl.className = 'text-[11px] text-rose-600 dark:text-rose-300 truncate';
    resultEl.textContent = `${err.message}`;
    resultEl.title = err.message;
  }
}

export function bindConfigModal() {
  document.getElementById('btnOpenConfig')?.addEventListener('click', openConfigModal);
  document.getElementById('btnCloseConfig')?.addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnCancelConfig')?.addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnSaveConfig')?.addEventListener('click', saveConfigFromModal);
  document.querySelectorAll('.config-tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.configTab = btn.dataset.configTab;
      renderConfigModal();
    })
  );

  const body = document.getElementById('configBody');
  if (!body) return;
  const onFieldChange = (e) => {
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
    if (e.type === 'change' && (el.dataset.cfgType === 'bool' || pathStr === 'ui.locale')) {
      renderConfigModal();
    }
  };
  body.addEventListener('input', onFieldChange);
  body.addEventListener('change', onFieldChange);

  body.addEventListener('click', (e) => {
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
      return;
    }
    if (e.target.closest('#btnToggleTokenVisibility')) {
      const input = document.getElementById('cfgNvidiaToken');
      if (input) input.type = input.type === 'password' ? 'text' : 'password';
      return;
    }
    if (e.target.closest('#btnCfgResetWidths')) {
      state.configDraft.ui.left_width = PANEL_LIMITS.leftDock.def;
      state.configDraft.ui.right_width = PANEL_LIMITS.rightPanel.def;
      applyUiConfig(state.configDraft.ui);
      renderConfigModal();
    }
  });
}
