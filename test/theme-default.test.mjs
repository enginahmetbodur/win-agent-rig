import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

const { normalizeConfig, mergeServerUi } = await import('../src/public/js/config.js');
const { state, getStatusMeta, getPhaseMeta } = await import('../src/public/js/state.js');

// ---- theme default and one-time migration ---------------------------------

test('normalizeConfig({}) defaults to the light theme', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.ui.theme, 'light');
  assert.equal(cfg.ui.theme_v, 2);
});

test('normalizeConfig: a stored dark theme without theme_v is migrated to light once', () => {
  const cfg = normalizeConfig({ ui: { theme: 'dark' } });
  assert.equal(cfg.ui.theme, 'light');
  assert.equal(cfg.ui.theme_v, 2);
});

test('normalizeConfig: dark chosen after the migration (theme_v 2) stays dark', () => {
  const cfg = normalizeConfig({ ui: { theme: 'dark', theme_v: 2 } });
  assert.equal(cfg.ui.theme, 'dark');
  assert.equal(cfg.ui.theme_v, 2);
});

test('normalizeConfig: unknown theme values fall back to light', () => {
  assert.equal(normalizeConfig({ ui: { theme: 'neon', theme_v: 2 } }).ui.theme, 'light');
});

test('normalizeConfig is idempotent on its own output', () => {
  const once = normalizeConfig({ ui: { theme: 'dark', theme_v: 2, locale: 'tr' } });
  assert.deepEqual(normalizeConfig(once), once);
});

test('mergeServerUi: a server ui written before the migration cannot override the local theme', () => {
  // Local already migrated, server still holds the old dark default without theme_v.
  const merged = mergeServerUi({ theme: 'light', theme_v: 2, locale: 'en' }, { theme: 'dark', locale: 'tr' });
  assert.equal(merged.theme, 'light');
  assert.equal(merged.theme_v, 2);
  assert.equal(merged.locale, 'tr', 'other server ui keys still win');
  assert.equal(normalizeConfig({ ui: merged }).ui.theme, 'light');
});

test('mergeServerUi: a migrated server ui (theme_v 2) wins over local', () => {
  const merged = mergeServerUi({ theme: 'light', theme_v: 2 }, { theme: 'dark', theme_v: 2 });
  assert.equal(normalizeConfig({ ui: merged }).ui.theme, 'dark');
});

test('mergeServerUi: neither side migrated -> migration applies (light)', () => {
  const merged = mergeServerUi({ theme: 'dark' }, { theme: 'dark' });
  assert.equal(normalizeConfig({ ui: merged }).ui.theme, 'light');
});

// ---- removed panel settings and fonts --------------------------------------

test('normalizeConfig drops left_width and swap_panels', () => {
  const cfg = normalizeConfig({ ui: { left_width: 300, swap_panels: true, theme_v: 2 } });
  assert.equal('left_width' in cfg.ui, false);
  assert.equal('swap_panels' in cfg.ui, false);
});

test('font_family: inter is the default, serif is gone', () => {
  assert.equal(normalizeConfig({}).ui.font_family, 'inter');
  assert.equal(normalizeConfig({ ui: { font_family: 'serif', theme_v: 2 } }).ui.font_family, 'inter');
  assert.equal(normalizeConfig({ ui: { font_family: 'mono' } }).ui.font_family, 'mono');
  // The old default 'system' was persisted for everyone: migrated once, kept afterwards.
  assert.equal(normalizeConfig({ ui: { font_family: 'system' } }).ui.font_family, 'inter');
  assert.equal(normalizeConfig({ ui: { font_family: 'system', theme_v: 2 } }).ui.font_family, 'system');
});

test('the old server default ui block resolves to light + Inter', () => {
  const serverDefaultUi = {
    theme: 'dark',
    locale: 'en',
    font_family: 'system',
    font_size: 14,
    left_width: 260,
    right_width: 520,
    swap_panels: false,
  };
  const migratedLocal = { theme: 'dark', theme_v: 2, font_family: 'mono' };
  const fresh = normalizeConfig({ ui: mergeServerUi({}, serverDefaultUi) }).ui;
  assert.equal(fresh.theme, 'light');
  assert.equal(fresh.font_family, 'inter');
  const kept = normalizeConfig({ ui: mergeServerUi(migratedLocal, serverDefaultUi) }).ui;
  assert.equal(kept.theme, 'dark', 'a migrated local choice survives a stale server block');
  assert.equal(kept.font_family, 'mono');
});

test('config.js: no PANEL_LIMITS.leftDock, left_width or swap_panels left', () => {
  const src = read('js/config.js');
  assert.equal(/leftDock|left_width|swap_panels|swap-panels|--rig-left-w/.test(src), false);
  assert.equal(/btnThemeToggle|btnLocaleToggle/.test(src), false, 'header buttons are removed');
});

test('config.js: Appearance renders the theme control and the language select', () => {
  const src = read('js/config.js');
  assert.match(src, /data-cfg="ui\.theme"/);
  assert.match(src, /data-cfg="ui\.locale"/);
});

// ---- state.js ---------------------------------------------------------------

test('state.workspaceMode defaults to lanes and state.theme to light outside the browser', () => {
  assert.equal(state.workspaceMode, 'lanes');
  assert.equal(state.theme, 'light');
});

test('status dots use rig-dot classes, no Tailwind palette or ping', () => {
  const want = {
    IDLE: 'rig-dot--idle',
    RUNNING: 'rig-dot--running',
    WAITING_MANAGER: 'rig-dot--waiting',
    WAITING_USER: 'rig-dot--waiting',
    ERROR: 'rig-dot--error',
    CLOSED: 'rig-dot--closed',
  };
  for (const [status, cls] of Object.entries(want)) {
    const dot = getStatusMeta(status).dot;
    assert.ok(dot.split(/\s+/).includes('rig-dot'), `${status}: ${dot}`);
    assert.ok(dot.split(/\s+/).includes(cls), `${status}: ${dot}`);
    assert.equal(/animate-|bg-/.test(dot), false, `${status}: ${dot}`);
  }
});

test('phase tones use rig-tone classes', () => {
  const cases = [
    [{ status: 'ERROR' }, 'rig-tone-danger'],
    [{ status: 'WAITING_USER' }, 'rig-tone-warn'],
    [{ status: 'RUNNING', phase: 'REPORT' }, 'rig-tone-success'],
    [{ status: 'RUNNING', phase: 'TOOL' }, 'rig-tone-review'],
    [{ status: 'RUNNING', phase: 'THOUGHT' }, 'rig-tone-task'],
    [{ status: 'RUNNING', phase: 'RESPONSE' }, 'rig-tone-success'],
    [{ status: 'RUNNING' }, 'rig-tone-task'],
  ];
  for (const [seat, tone] of cases) {
    assert.equal(getPhaseMeta(seat).tone, tone, JSON.stringify(seat));
  }
});

test('state.js and config.js carry no Tailwind palette colour classes', () => {
  const palette =
    /\b(?:bg|text|border|ring|accent)-(?:emerald|amber|rose|sky|blue|violet|purple|teal|slate)-\d{2,3}\b/;
  for (const file of ['js/state.js', 'js/config.js']) {
    const hit = read(file).match(palette);
    assert.equal(hit, null, `${file} still has ${hit?.[0]}`);
    assert.equal(/animate-(?:ping|pulse)/.test(read(file)), false, `${file} has a ping animation`);
  }
});

// ---- styles.css tokens -------------------------------------------------------

function block(css, selector) {
  const re = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  return m ? m[2] : null;
}

test('styles.css: :root holds the light palette, html.dark the old dark one', () => {
  const css = read('styles.css');
  const root = block(css, ':root');
  const dark = block(css, 'html.dark');
  assert.ok(root && dark, 'both :root and html.dark blocks exist');
  assert.match(root, /--bg-app:\s*#F6F5F2/i);
  assert.match(root, /--text-primary:\s*#1B1D22/i);
  assert.match(root, /--accent:\s*#0F766E/i);
  assert.match(dark, /--bg-app:\s*#111317/i);
  assert.match(dark, /--accent:\s*#14B8A6/i);
  assert.equal(/(^|\n)html\.light\s*\{/.test(css), false, 'html.light token block is gone');
});

test('styles.css: new design tokens are defined in :root', () => {
  const root = block(read('styles.css'), ':root');
  const want = {
    '--status-running': '#16A34A',
    '--status-idle': '#A3A8B3',
    '--status-waiting': '#D97706',
    '--status-error': '#B42318',
    '--task-fill': '#2563EB',
    '--track-task': '#DCE6F8',
    '--track-warn': '#F2E3C2',
    '--track-idle': '#ECEAE5',
    '--track-progress': '#E4E9F5',
    '--lane-divider': '#F1EFEA',
    '--feed-divider': '#E9E7E1',
    '--lane-connector': '#CFE7E3',
    '--matrix-connector': '#C9D9D5',
    '--edge-review': '#7C3AED',
    '--legend-review': '#8B5CF6',
    '--ink': '#1B1D22',
    '--text-body': '#343842',
    '--avatar-neutral-bg': '#EEF0F3',
    '--avatar-neutral-fg': '#343842',
    '--input-border': '#D8D5CD',
    '--bg-code': '#FBFAF8',
    '--danger-solid': '#B42318',
    '--radius-card': '16px',
    '--radius-control': '9px',
    '--radius-bar': '7px',
    '--shadow-card': 'none',
    '--shadow-question': '0 8px 24px rgba(146, 64, 14, 0.08)',
    '--space-main-y': '24px',
    '--space-main-x': '28px',
    '--gap-main': '18px',
  };
  for (const [name, value] of Object.entries(want)) {
    const m = root.match(new RegExp(`${name}:\\s*([^;]+);`));
    assert.ok(m, `${name} missing`);
    assert.equal(m[1].trim().toLowerCase(), value.toLowerCase(), name);
  }
});

test('styles.css: rig-dot, rig-tone, bypass badge and focus classes exist', () => {
  const css = read('styles.css');
  for (const sel of [
    '.rig-dot',
    '.rig-dot--running',
    '.rig-dot--waiting',
    '.rig-dot--idle',
    '.rig-dot--error',
    '.rig-dot--closed',
    '.rig-tone-success',
    '.rig-tone-warn',
    '.rig-tone-danger',
    '.rig-tone-task',
    '.rig-tone-review',
    '.rig-badge-bypass',
    '.is-focused',
    '.rig-main',
    '.rig-menu-item:hover',
  ]) {
    assert.ok(css.includes(`${sel} {`) || css.includes(`${sel},`), `${sel} missing`);
  }
  assert.match(css, /\.is-focused\s*\{[^}]*box-shadow:\s*0 0 0 1\.5px var\(--accent-border\)/);
});

test('styles.css: left dock, resizers, panel swap and serif font rules are gone', () => {
  const css = read('styles.css');
  for (const gone of ['#leftDock', '#leftResizer', '#rightResizer', '.rig-resizer', 'swap-panels', '--rig-left-w', 'is-resizing', "data-font='serif'", '.rig-sidebar']) {
    assert.equal(css.includes(gone), false, `${gone} is still in styles.css`);
  }
});

test('css stubs exist for the wave 3 component sheets', () => {
  for (const name of ['lanes', 'graph', 'studio', 'matrix', 'inbox']) {
    assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'css', `${name}.css`)), `css/${name}.css missing`);
  }
});
