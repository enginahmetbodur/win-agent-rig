import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

const { normalizeConfig, parseEnvNames } = await import('../src/public/js/config.js');
const { isTauri, bindWindowControls } = await import('../src/public/js/window-controls.js');

const flush = () => new Promise((r) => setImmediate(r));

// ---- parseEnvNames ------------------------------------------------------------

test('parseEnvNames trims, drops blanks and de-duplicates', () => {
  const out = parseEnvNames('  PATH \n\n\r\nHOME\nPATH\n   \nProgramFiles(x86)\n');
  assert.deepEqual(out.names, ['PATH', 'HOME', 'ProgramFiles(x86)']);
  assert.deepEqual(out.invalid, []);
});

test('parseEnvNames separates invalid names (de-duplicated, in order)', () => {
  const out = parseEnvNames('GOOD_1\n1BAD\nMY-VAR\n_ok\nhas space\n1BAD\nA=B');
  assert.deepEqual(out.names, ['GOOD_1', '_ok']);
  assert.deepEqual(out.invalid, ['1BAD', 'MY-VAR', 'has space', 'A=B']);
});

test('parseEnvNames tolerates empty and non-string input', () => {
  assert.deepEqual(parseEnvNames(''), { names: [], invalid: [] });
  assert.deepEqual(parseEnvNames(undefined), { names: [], invalid: [] });
  assert.deepEqual(parseEnvNames(null), { names: [], invalid: [] });
});

// ---- normalizeConfig security block ------------------------------------------

test('normalizeConfig: security defaults', () => {
  const cfg = normalizeConfig({});
  assert.deepEqual(cfg.security, {
    permission_mode: 'guarded',
    child_env: 'inherit',
    extra_env_passthrough: [],
    extra_allowed_dirs: [],
  });
});

test('normalizeConfig: valid security values are kept', () => {
  const cfg = normalizeConfig({
    security: { permission_mode: 'readonly', child_env: 'minimal', extra_env_passthrough: ['PATH', 'HOME'] },
  });
  assert.deepEqual(cfg.security, {
    permission_mode: 'readonly',
    child_env: 'minimal',
    extra_env_passthrough: ['PATH', 'HOME'],
    extra_allowed_dirs: [],
  });
  assert.equal(normalizeConfig({ security: { permission_mode: 'workspace' } }).security.permission_mode, 'workspace');
});

test('normalizeConfig: invalid security values fall back to defaults, unknown keys dropped', () => {
  const cfg = normalizeConfig({
    security: {
      permission_mode: 'yolo',
      child_env: 'none',
      extra_env_passthrough: ['OK', '1BAD', 'OK', 42, 'A B'],
      stray: true,
    },
  });
  assert.deepEqual(cfg.security, {
    permission_mode: 'guarded',
    child_env: 'inherit',
    extra_env_passthrough: ['OK'],
    extra_allowed_dirs: [],
  });
  assert.deepEqual(normalizeConfig({ security: { extra_env_passthrough: 'PATH' } }).security.extra_env_passthrough, []);
  assert.deepEqual(normalizeConfig({ security: null }).security.permission_mode, 'guarded');
});

test('normalizeConfig: security block is idempotent and does not share arrays with the input', () => {
  const raw = { security: { permission_mode: 'workspace', child_env: 'minimal', extra_env_passthrough: ['X'] } };
  const once = normalizeConfig(raw);
  assert.deepEqual(normalizeConfig(once), once);
  once.security.extra_env_passthrough.push('Y');
  assert.deepEqual(raw.security.extra_env_passthrough, ['X']);
});

// ---- window controls ------------------------------------------------------------

function fakeEl(id, { hidden = false } = {}) {
  const classes = new Set(hidden ? ['hidden'] : []);
  const listeners = {};
  const attrs = {};
  return {
    id,
    dataset: {},
    hidden: false,
    title: '',
    listeners,
    attrs,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : force;
        if (on) classes.add(c);
        else classes.delete(c);
        return on;
      },
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => attrs[k] ?? null,
    removeAttribute: (k) => {
      delete attrs[k];
    },
    addEventListener: (type, fn) => {
      (listeners[type] ||= []).push(fn);
    },
    click() {
      return Promise.all((listeners.click || []).map((fn) => fn({ type: 'click' })));
    },
  };
}

function fakeDocument() {
  const els = {
    winControls: fakeEl('winControls', { hidden: true }),
    btnWinMin: fakeEl('btnWinMin'),
    btnWinMax: fakeEl('btnWinMax'),
    btnWinClose: fakeEl('btnWinClose'),
  };
  return { els, getElementById: (id) => els[id] || null };
}

function fakeTauriWindow() {
  const calls = [];
  let maximized = false;
  let resizeHandler = null;
  const win = {
    calls,
    minimize: async () => calls.push('minimize'),
    toggleMaximize: async () => {
      calls.push('toggleMaximize');
      maximized = !maximized;
    },
    close: async () => calls.push('close'),
    isMaximized: async () => maximized,
    onResized: async (fn) => {
      resizeHandler = fn;
      return () => {};
    },
    setMaximized(v) {
      maximized = v;
    },
    fireResize() {
      return resizeHandler?.({ payload: {} });
    },
  };
  return win;
}

function cleanupGlobals() {
  delete globalThis.window;
  delete globalThis.document;
}

test('isTauri() is false without window and without the Tauri API', () => {
  cleanupGlobals();
  assert.equal(isTauri(), false);
  globalThis.window = {};
  try {
    assert.equal(isTauri(), false);
    globalThis.window = { __TAURI__: { window: {} } };
    assert.equal(isTauri(), false);
  } finally {
    cleanupGlobals();
  }
});

test('isTauri() is true with a fake window.__TAURI__.window.getCurrentWindow', () => {
  globalThis.window = { __TAURI__: { window: { getCurrentWindow: () => ({}) } } };
  try {
    assert.equal(isTauri(), true);
  } finally {
    cleanupGlobals();
  }
});

test('bindWindowControls() outside Tauri keeps #winControls hidden and returns false', () => {
  const doc = fakeDocument();
  doc.els.winControls.classList.remove('hidden');
  globalThis.document = doc;
  globalThis.window = {};
  try {
    assert.equal(bindWindowControls(), false);
    assert.equal(doc.els.winControls.classList.contains('hidden'), true);
    assert.equal((doc.els.btnWinMin.listeners.click || []).length, 0);
  } finally {
    cleanupGlobals();
  }
});

test('bindWindowControls() without a document returns false', () => {
  cleanupGlobals();
  assert.equal(bindWindowControls(), false);
});

test('bindWindowControls() in Tauri shows the controls and wires the window methods', async () => {
  const doc = fakeDocument();
  const win = fakeTauriWindow();
  globalThis.document = doc;
  globalThis.window = { __TAURI__: { window: { getCurrentWindow: () => win } } };
  try {
    assert.equal(bindWindowControls(), true);
    assert.equal(doc.els.winControls.classList.contains('hidden'), false);
    assert.equal(doc.els.winControls.hidden, false);
    await flush();
    assert.equal(doc.els.btnWinMax.getAttribute('aria-pressed'), 'false');

    await doc.els.btnWinMin.click();
    await flush();
    assert.deepEqual(win.calls, ['minimize']);

    await doc.els.btnWinMax.click();
    await flush();
    assert.deepEqual(win.calls, ['minimize', 'toggleMaximize']);
    assert.equal(doc.els.btnWinMax.getAttribute('aria-pressed'), 'true');
    assert.equal(doc.els.btnWinMax.dataset.i18nTitle, 'win_restore');
    assert.ok(doc.els.btnWinMax.getAttribute('title'));

    // The OS can change the state (double-click on the title bar): the resize event resyncs.
    win.setMaximized(false);
    await win.fireResize();
    await flush();
    assert.equal(doc.els.btnWinMax.getAttribute('aria-pressed'), 'false');
    assert.equal(doc.els.btnWinMax.dataset.i18nTitle, 'win_maximize');

    await doc.els.btnWinClose.click();
    await flush();
    assert.deepEqual(win.calls, ['minimize', 'toggleMaximize', 'close']);
  } finally {
    cleanupGlobals();
  }
});

test('bindWindowControls(): a rejecting Tauri call does not throw', async () => {
  const doc = fakeDocument();
  const win = {
    minimize: async () => {
      throw new Error('denied');
    },
    toggleMaximize: () => {
      throw new Error('denied');
    },
    close: async () => {
      throw new Error('denied');
    },
    isMaximized: async () => {
      throw new Error('denied');
    },
  };
  globalThis.document = doc;
  globalThis.window = { __TAURI__: { window: { getCurrentWindow: () => win } } };
  try {
    assert.equal(bindWindowControls(), true);
    await doc.els.btnWinMin.click();
    await doc.els.btnWinMax.click();
    await doc.els.btnWinClose.click();
    await flush();
  } finally {
    cleanupGlobals();
  }
});

// ---- static checks ----------------------------------------------------------------

function functionBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  const rest = src.slice(start + 1);
  const next = rest.search(/\n(?:export\s+)?(?:async\s+)?function\s/);
  return next >= 0 ? src.slice(start, start + 1 + next) : src.slice(start);
}

test('config.js: Security tab exists and renders through renderConfigSecurity()', () => {
  const src = read('js/config.js');
  assert.match(src, /data-config-tab="security"/);
  assert.match(src, /function renderConfigSecurity\(/);
  assert.match(src, /state\.configTab === 'security'/);
  for (const key of ['security.permission_mode', 'security.child_env']) {
    assert.ok(src.includes(`data-cfg-path="${key}"`), `${key} input missing`);
  }
});

test('config.js: renderConfigSecurity has no hard-coded English labels', () => {
  const body = functionBody(read('js/config.js'), 'renderConfigSecurity');
  const textNode = body.match(/>\s*[A-Za-z][^<$]*</);
  assert.equal(textNode, null, `literal text node: ${textNode?.[0]}`);
  const attr = body.match(/\b(?:title|aria-label|placeholder)="[^"$]*[A-Za-z]/);
  assert.equal(attr, null, `literal attribute text: ${attr?.[0]}`);
  assert.ok((body.match(/\bt\('/g) || []).length >= 10, 'labels come from t()');
});

test('settings.css: uses tokens only and lets .hidden win', () => {
  const css = read('css/settings.css');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'no hex colours');
  assert.equal(/rgba?\(/.test(css), false, 'no literal rgb colours');
  for (const m of css.matchAll(/(\.[a-z0-9-]+)\s*\{[^}]*display:\s*(?!none)[a-z]/g)) {
    assert.ok(css.includes(`${m[1]}.hidden`), `${m[1]} sets display without a .hidden override`);
  }
});
