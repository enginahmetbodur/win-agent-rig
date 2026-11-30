// FE-INT (wave 2): cross-file checks for the F2 skeleton, header and theme writers' output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

// ---- 1. theme flip in index.html -------------------------------------------

function runThemeScript(storage) {
  // The CSP forbids inline scripts: the theme boot runs from js/theme-boot.js, loaded in <head>.
  assert.match(read('index.html'), /<head>[\s\S]*<script src="\/js\/theme-boot\.js"><\/script>[\s\S]*<\/head>/);
  const bootSrc = read('js/theme-boot.js');
  const classes = new Set(['light']);
  const root = {
    lang: 'en',
    dataset: {},
    style: { setProperty() {} },
    classList: {
      add: (c) => classes.add(c),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
  };
  const localStorage = { getItem: (k) => (k in storage ? storage[k] : null) };
  vm.runInNewContext(bootSrc, { document: { documentElement: root }, localStorage, JSON });
  return [...classes];
}

test('index.html: <html> starts light', () => {
  assert.match(read('index.html'), /<html lang="en" class="light">/);
});

test('index.html theme script: light by default', () => {
  assert.deepEqual(runThemeScript({}), ['light']);
});

test('index.html theme script: dark only with rig-theme=dark AND ui.theme_v 2', () => {
  assert.deepEqual(runThemeScript({ 'rig-theme': 'dark' }), ['light'], 'unmigrated user gets no dark frame');
  assert.deepEqual(
    runThemeScript({ 'rig-theme': 'dark', 'rig-config': JSON.stringify({ ui: { theme_v: 1 } }) }),
    ['light']
  );
  assert.deepEqual(
    runThemeScript({ 'rig-theme': 'dark', 'rig-config': JSON.stringify({ ui: { theme_v: 2 } }) }),
    ['dark']
  );
  assert.deepEqual(
    runThemeScript({ 'rig-theme': 'light', 'rig-config': JSON.stringify({ ui: { theme_v: 2 } }) }),
    ['light']
  );
  assert.deepEqual(runThemeScript({ 'rig-theme': 'dark', 'rig-config': '{not json' }), ['light']);
});

// ---- 2. mission card keeps its static shell ---------------------------------

test('workspace.js: mission card fills the static shell in place', () => {
  const src = read('js/workspace.js');
  assert.equal(src.includes('btnMissionEditTeam'), false);
  assert.equal(src.includes('btnMissionStopTeam'), false);
  const m = src.match(/(\w+)\s*=\s*document\.getElementById\(['"]workspaceMissionCard['"]\)/);
  assert.ok(m, 'mission card element is looked up');
  assert.equal(new RegExp(`\\b${m[1]}\\.innerHTML\\s*=`).test(src), false, 'no innerHTML on the card');
  assert.equal(/getElementById\(['"]workspaceMissionCard['"]\)\??\.innerHTML/.test(src), false);
});

test('main.js: one stop handler, bound to #btnStopTeam only', () => {
  const src = read('js/main.js');
  assert.equal(src.includes('btnMissionStopTeam'), false);
  assert.equal(read('js/workspace.js').includes('.click()'), false, 'no click relay');
  const binds = src.match(/btnStopTeam/g) || [];
  assert.equal(binds.length, 1, '#btnStopTeam is bound once');
});

// ---- 3. CSS for the skeleton classes ------------------------------------------

const cssFiles = () => [
  read('styles.css'),
  ...fs.readdirSync(path.join(PUBLIC_DIR, 'css')).filter((f) => f.endsWith('.css')).map((f) => read(`css/${f}`)),
];

test('every new skeleton class has a CSS rule', () => {
  const all = cssFiles().join('\n');
  const classes = [
    'rig-rail-btn-danger', 'rig-mission-card', 'rig-mission-eyebrow', 'rig-mission-title', 'rig-mission-steps',
    'rig-lanes-card', 'rig-lanes-axis', 'rig-composer-input', 'rig-inbox', 'rig-inbox-title', 'rig-activity-title',
    'rig-activity-feed', 'rig-inbox-empty', 'rig-drawer', 'rig-drawer-header',
    'rig-header-group', 'rig-header-title', 'rig-header-sub', 'rig-project-switcher-wrap', 'rig-project-switcher',
    'rig-runtime-summary-text', 'rig-win-controls', 'rig-win-btn', 'rig-win-btn-close',
  ];
  for (const cls of classes) {
    const re = new RegExp(`\\.${cls}(?![\\w-])[^{;]*\\{`);
    assert.ok(re.test(all), `.${cls} has no rule`);
  }
});

test('every var(--x) used in css/*.css is defined in styles.css', () => {
  const styles = read('styles.css');
  const defined = new Set([...styles.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
  for (const f of fs.readdirSync(path.join(PUBLIC_DIR, 'css')).filter((x) => x.endsWith('.css'))) {
    const css = read(`css/${f}`);
    for (const m of css.matchAll(/var\((--[\w-]+)/g)) {
      assert.ok(defined.has(m[1]), `css/${f}: ${m[1]} is not defined in styles.css`);
    }
  }
});

test('skeleton classes that set display are guarded against Tailwind .hidden (layered utility)', () => {
  const all = cssFiles().join('\n');
  // These classes set `display` and sit on elements the page toggles with `hidden`
  // (#lanesAxis, #inboxEmpty, #wsBadge, #missionBypassBadge, #missionPausedPill).
  for (const cls of ['rig-lanes-axis', 'rig-inbox-empty', 'rig-dot', 'rig-badge-bypass', 'rig-pill']) {
    const guard = new RegExp(`\\.${cls}\\.hidden(?![\\w-])[^{]*\\{[^}]*display:\\s*none`);
    assert.match(all, guard, `.${cls}.hidden guard missing`);
  }
  assert.equal(/\.rig-drawer\s*\{[^}]*display\s*:/.test(all), false, '.rig-drawer leaves display to Tailwind');
});

// Drops `@layer name { ... }` blocks: only unlayered rules beat the layered Tailwind `.hidden`.
function stripLayerBlocks(css) {
  let out = '';
  let i = 0;
  const re = /@layer\s+[\w-]+\s*\{/g;
  let m;
  while ((m = re.exec(css))) {
    out += css.slice(i, m.index);
    let depth = 1;
    let j = m.index + m[0].length;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1;
      else if (css[j] === '}') depth -= 1;
      j += 1;
    }
    i = j;
    re.lastIndex = j;
  }
  return out + css.slice(i);
}

test('every element toggled with `hidden` beats its own classes (no unguarded display rule)', () => {
  const html = read('index.html');
  const js = fs
    .readdirSync(path.join(PUBLIC_DIR, 'js'))
    .map((f) => read(`js/${f}`))
    .join('\n');
  const jsHiddenLines = js.split('\n').filter((l) => l.includes("'hidden'"));
  const unlayered = cssFiles().map(stripLayerBlocks).join('\n');
  const problems = [];
  for (const m of html.matchAll(/<[a-z]+\b[^>]*>/g)) {
    const tag = m[0];
    const id = tag.match(/\bid="([^"]+)"/)?.[1] || '';
    const classes = (tag.match(/\bclass="([^"]*)"/)?.[1] || '').split(/\s+/).filter(Boolean);
    const toggled =
      classes.includes('hidden') || (id && jsHiddenLines.some((l) => new RegExp(`['"\`]${id}['"\`]`).test(l)));
    if (!toggled) continue;
    for (const cls of classes.filter((c) => /^rig-/.test(c))) {
      const rule = new RegExp(`(^|[\\s,}])\\.${cls}\\s*\\{[^}]*\\bdisplay\\s*:`);
      if (!rule.test(unlayered)) continue;
      const guard = new RegExp(`(\\.${cls}|#${id || '\\0'})\\.hidden(?![\\w-])[^{]*\\{[^}]*display:\\s*none`);
      if (!guard.test(unlayered)) problems.push(`${id || tag.slice(0, 40)}: .${cls}`);
    }
  }
  assert.deepEqual(problems, []);
});

// ---- 4. one status dot: #wsBadge ----------------------------------------------

function fakeBadge() {
  const attrs = {};
  return {
    className: 'rig-dot rig-dot--waiting',
    dataset: {},
    title: '',
    setAttribute: (k, v) => (attrs[k] = String(v)),
    getAttribute: (k) => attrs[k] ?? null,
  };
}

test('ws.js: badge hidden while connected, small waiting/error dot otherwise, relabels on locale change', async () => {
  const badge = fakeBadge();
  globalThis.document = { getElementById: (id) => (id === 'wsBadge' ? badge : null), documentElement: {} };
  try {
    const { updateWsBadgeState, refreshWsBadgeLabel } = await import('../src/public/js/ws.js');
    const { setLocale, t } = await import('../src/public/js/i18n.js');
    setLocale('en');

    updateWsBadgeState('connected');
    assert.ok(badge.className.split(/\s+/).includes('hidden'), 'hidden while connected');

    updateWsBadgeState('connecting');
    assert.deepEqual(badge.className.split(/\s+/).sort(), ['rig-dot', 'rig-dot--waiting']);
    assert.equal(badge.getAttribute('aria-label'), t('ws_connecting'));
    assert.equal(badge.title, t('ws_connecting'));

    updateWsBadgeState('disconnected');
    assert.deepEqual(badge.className.split(/\s+/).sort(), ['rig-dot', 'rig-dot--error']);
    const enLabel = badge.getAttribute('aria-label');

    setLocale('tr');
    refreshWsBadgeLabel();
    assert.equal(badge.getAttribute('aria-label'), t('ws_disconnected'));
    assert.notEqual(badge.getAttribute('aria-label'), enLabel, 'tr label differs from en');
    assert.equal(badge.title, t('ws_disconnected'));
    assert.deepEqual(badge.className.split(/\s+/).sort(), ['rig-dot', 'rig-dot--error'], 'state kept');
    setLocale('en');
  } finally {
    delete globalThis.document;
  }
});

test('main.js re-labels the ws badge when the ui (locale) is re-applied', () => {
  const src = read('js/main.js');
  const m = src.match(/setOnUiApplied\(\(\) => \{([\s\S]*?)\}\);/);
  assert.ok(m && m[1].includes('refreshWsBadgeLabel'), 'setOnUiApplied callback calls refreshWsBadgeLabel');
});

// ---- 5. Escape order ---------------------------------------------------------------

test('escapeClosesInspector: one layer per press, drawer last', async () => {
  const { escapeClosesInspector } = await import('../src/public/js/layout.js');
  const base = { drawerOpen: true, menuOpen: false, dropdownOpen: false, modalOpen: false };
  assert.equal(escapeClosesInspector(base), true);
  assert.equal(escapeClosesInspector({ ...base, menuOpen: true }), false);
  assert.equal(escapeClosesInspector({ ...base, dropdownOpen: true }), false);
  assert.equal(escapeClosesInspector({ ...base, modalOpen: true }), false);
  assert.equal(escapeClosesInspector({ ...base, drawerOpen: false }), false);
  // The brief's three-flag form: true only when all three are false.
  assert.equal(escapeClosesInspector({ menuOpen: false, dropdownOpen: false, modalOpen: false }), true);
  for (const flag of ['menuOpen', 'dropdownOpen', 'modalOpen']) {
    assert.equal(escapeClosesInspector({ menuOpen: false, dropdownOpen: false, modalOpen: false, [flag]: true }), false, flag);
  }
});

test('menu and quick-jump Escape handlers yield to an open modal (modal closes first)', () => {
  for (const f of ['js/header.js', 'js/quickjump.js']) {
    const src = read(f);
    const i = src.lastIndexOf("'Escape'");
    assert.ok(i > 0, `${f} has an Escape handler`);
    assert.match(src.slice(i, i + 300), /rig-modal-backdrop:not\(\.hidden\)/, `${f} checks for an open modal`);
  }
});

test('layout.js: Escape handler reads the menu / dropdown / modal state in the capture phase', () => {
  const src = read('js/layout.js');
  assert.match(src, /projectSwitcherMenu/);
  assert.match(src, /quickJumpDropdown/);
  assert.match(src, /dropdownOpen/);
  assert.match(src, /\},\s*true\)/, 'keydown listener registered with capture');
});

// ---- 6. header handlers and dead code ---------------------------------------------

test('main.js passes loadAvailableProjects to setHeaderHandlers (loadTeamState no longer)', () => {
  const src = read('js/main.js');
  const m = src.match(/setHeaderHandlers\(\{([^}]*)\}\)/);
  assert.ok(m, 'setHeaderHandlers call');
  for (const name of ['loadTeams', 'activateProject', 'assignTeamToProject', 'openSettings', 'loadAvailableProjects']) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(m[1]), `${name} missing`);
  }
  // header.js stopped using it when the switcher moved to activateProject (FE-FINAL).
  assert.equal(/\bloadTeamState\b/.test(m[1]), false, 'loadTeamState is still passed');
});

test('panel width / resizer dead code is gone', () => {
  for (const f of ['js/composer.js', 'js/layout.js', 'js/config.js']) {
    assert.equal(read(f).includes('.rig-resizer'), false, `${f} still looks up .rig-resizer`);
  }
  const cfg = read('js/config.js');
  for (const gone of ['bindPanelResizers', 'PANEL_LIMITS', 'right_width', '--rig-right-w', 'btnCfgResetWidths', 'Chat / Inspector Width', 'Reset Widths']) {
    assert.equal(cfg.includes(gone), false, `config.js still has ${gone}`);
  }
  const css = read('styles.css');
  assert.equal(css.includes('--rig-right-w'), false);
  assert.equal(css.includes('#rightPanel'), false);
  // FE-INT3 removed the setRightTab shim once quickjump.js called openInspector directly.
  assert.equal(read('js/layout.js').includes('setRightTab'), false, 'setRightTab shim removed');
});

// ---- 7. translation sweep -------------------------------------------------------------

test('every static t() / data-i18n key exists in en and tr', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  const keys = new Set();
  const jsDir = path.join(PUBLIC_DIR, 'js');
  for (const f of fs.readdirSync(jsDir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(jsDir, f), 'utf8');
    for (const m of src.matchAll(/\bt\(\s*['"]([\w.-]+)['"]/g)) keys.add(m[1]);
    for (const m of src.matchAll(/data-i18n(?:-[\w]+)?="([\w.-]+)"/g)) keys.add(m[1]);
  }
  for (const m of read('index.html').matchAll(/data-i18n(?:-[\w]+)?="([\w.-]+)"/g)) keys.add(m[1]);
  const missing = [];
  for (const k of keys) {
    for (const loc of ['en', 'tr']) if (!(k in DICTS[loc])) missing.push(`${loc}:${k}`);
  }
  assert.deepEqual(missing, []);
});
