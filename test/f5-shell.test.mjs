// F5 desktop shell follow-ups: window drag surfaces, window buttons, collapsible rail.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { isWindowDragTarget, bindWindowControls } = await import('../src/public/js/window-controls.js');
const { RAIL_STORAGE_KEY, readRailExpanded, writeRailExpanded, applyRailExpanded } = await import(
  '../src/public/js/rail.js'
);
const { DICTS } = await import('../src/public/js/i18n.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');

// A target that matches `closest(selector)` only when the selector list names one of its tokens,
// so an empty or wrong selector in isWindowDragTarget makes the "not draggable" cases fail.
function fakeTarget(...tokens) {
  return {
    closest(selector) {
      const parts = String(selector).split(',').map((s) => s.trim());
      return tokens.some((tok) => parts.includes(tok)) ? {} : null;
    },
  };
}

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// ---- 1. window drag -----------------------------------------------------------

test('F5 isWindowDragTarget: bar background is draggable', () => {
  assert.equal(isWindowDragTarget(fakeTarget()), true);
  assert.equal(isWindowDragTarget(fakeTarget('header', '.rig-topbar')), true);
});

test('F5 isWindowDragTarget: buttons, inputs, menus and the search box are not', () => {
  for (const tok of [
    'button',
    'a',
    'input',
    'select',
    'textarea',
    'label',
    '[role="menu"]',
    '[role="menuitem"]',
    '[role="listbox"]',
    '[contenteditable="true"]',
    '.rig-search-box',
    '#winControls',
    '[data-no-drag]',
  ]) {
    assert.equal(isWindowDragTarget(fakeTarget(tok)), false, tok);
  }
});

test('F5 isWindowDragTarget: missing target is not', () => {
  assert.equal(isWindowDragTarget(null), false);
  assert.equal(isWindowDragTarget(undefined), false);
  assert.equal(isWindowDragTarget({}), false);
  assert.equal(isWindowDragTarget({ closest: 'nope' }), false);
});

function fakeEl() {
  const listeners = {};
  const attrs = {};
  return {
    listeners,
    dataset: {},
    hidden: true,
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => attrs[k] ?? null,
    addEventListener: (type, fn) => {
      (listeners[type] ||= []).push(fn);
    },
    fire(type, ev) {
      (listeners[type] || []).forEach((fn) => fn(ev));
    },
  };
}

function fakeTauriWindow() {
  const calls = [];
  return {
    calls,
    minimize: async () => calls.push('minimize'),
    toggleMaximize: async () => calls.push('toggleMaximize'),
    close: async () => calls.push('close'),
    isMaximized: async () => false,
    startDragging: async () => calls.push('startDragging'),
  };
}

test('F5 bindWindowControls: a document with only getElementById still binds', () => {
  const els = { winControls: fakeEl(), btnWinMin: fakeEl(), btnWinMax: fakeEl(), btnWinClose: fakeEl() };
  globalThis.document = { getElementById: (id) => els[id] || null };
  globalThis.window = { __TAURI__: { window: { getCurrentWindow: () => fakeTauriWindow() } } };
  try {
    assert.equal(bindWindowControls(), true);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('F5 bindWindowControls: header mousedown drags, double click toggles maximize, controls are skipped', async () => {
  const toolbar = fakeEl();
  const brandRow = fakeEl();
  const rootClasses = new Set();
  const els = {
    winControls: fakeEl(),
    btnWinMin: fakeEl(),
    btnWinMax: fakeEl(),
    btnWinClose: fakeEl(),
    activeProjectToolbar: toolbar,
  };
  const win = fakeTauriWindow();
  globalThis.document = {
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel === '.rig-rail-brand-row' ? brandRow : null),
    documentElement: { classList: { add: (c) => rootClasses.add(c) } },
  };
  globalThis.window = { __TAURI__: { window: { getCurrentWindow: () => win } } };
  try {
    assert.equal(bindWindowControls(), true);
    assert.ok(rootClasses.has('is-desktop'));
    let prevented = 0;
    const ev = (extra) => ({ button: 0, detail: 1, target: fakeTarget(), preventDefault: () => prevented++, ...extra });

    toolbar.fire('mousedown', ev());
    await flush();
    assert.deepEqual(win.calls, ['startDragging']);
    assert.equal(prevented, 1);

    toolbar.fire('mousedown', ev({ detail: 2 }));
    await flush();
    assert.deepEqual(win.calls, ['startDragging', 'toggleMaximize']);

    toolbar.fire('mousedown', ev({ button: 2 }));
    toolbar.fire('mousedown', ev({ target: fakeTarget('button') }));
    toolbar.fire('mousedown', ev({ target: fakeTarget('.rig-search-box') }));
    await flush();
    assert.deepEqual(win.calls, ['startDragging', 'toggleMaximize']);
    assert.equal(prevented, 2);

    brandRow.fire('mousedown', ev());
    await flush();
    assert.deepEqual(win.calls, ['startDragging', 'toggleMaximize', 'startDragging']);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('F5 index.html: the header no longer carries data-tauri-drag-region', () => {
  assert.equal(read('index.html').includes('data-tauri-drag-region'), false);
});

// ---- 3. collapsible rail --------------------------------------------------------

test("F5 readRailExpanded: only '1' means expanded", () => {
  assert.equal(RAIL_STORAGE_KEY, 'rig-rail-expanded');
  assert.equal(readRailExpanded(memoryStorage({ [RAIL_STORAGE_KEY]: '1' })), true);
  for (const v of ['0', 'true', '', ' 1', '11']) {
    assert.equal(readRailExpanded(memoryStorage({ [RAIL_STORAGE_KEY]: v })), false, JSON.stringify(v));
  }
  assert.equal(readRailExpanded(memoryStorage()), false);
  assert.equal(readRailExpanded(null), false);
  assert.equal(readRailExpanded(undefined), false);
});

test('F5 readRailExpanded: a throwing storage means collapsed', () => {
  const throwing = {
    getItem() {
      throw new Error('denied');
    },
  };
  assert.equal(readRailExpanded(throwing), false);
});

test("F5 writeRailExpanded: stores '1' and '0'", () => {
  const s = memoryStorage();
  writeRailExpanded(s, true);
  assert.equal(s.data[RAIL_STORAGE_KEY], '1');
  writeRailExpanded(s, false);
  assert.equal(s.data[RAIL_STORAGE_KEY], '0');
  assert.doesNotThrow(() =>
    writeRailExpanded(
      {
        setItem() {
          throw new Error('quota');
        },
      },
      true
    )
  );
  assert.doesNotThrow(() => writeRailExpanded(null, true));
});

test('F5 applyRailExpanded: toggles the rail class and the toggle button state', () => {
  const railClasses = new Set();
  const rail = {
    classList: { toggle: (c, on) => (on ? railClasses.add(c) : railClasses.delete(c)) },
  };
  const btn = fakeEl();
  const doc = { getElementById: (id) => ({ primaryIconRail: rail, btnRailToggle: btn })[id] || null };

  applyRailExpanded(true, doc);
  assert.ok(railClasses.has('is-expanded'));
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  assert.equal(btn.dataset.i18nTitle, 'rail_collapse');
  assert.equal(btn.dataset.i18nAriaLabel, 'rail_collapse');
  assert.equal(btn.getAttribute('title'), DICTS.en.rail_collapse);

  applyRailExpanded(false, doc);
  assert.equal(railClasses.has('is-expanded'), false);
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  assert.equal(btn.dataset.i18nTitle, 'rail_expand');
  assert.equal(btn.getAttribute('aria-label'), DICTS.en.rail_expand);

  assert.doesNotThrow(() => applyRailExpanded(true, { getElementById: () => null }));
});

// ---- 6. i18n --------------------------------------------------------------------

test('F5 i18n: shell keys exist in en and tr', () => {
  const keys = {
    rail_expand: ['Expand menu', 'Menüyü genişlet'],
    rail_collapse: ['Collapse menu', 'Menüyü daralt'],
    activity_replied: ['{actor} replied: {text}', '{actor} cevap verdi: {text}'],
    mission_reply_label: ['Latest reply', 'Son cevap'],
    mission_reply_open: ['Open the conversation with {name}', '{name} ile konuşmayı aç'],
  };
  for (const [k, [en, tr]] of Object.entries(keys)) {
    assert.equal(DICTS.en[k], en, `en:${k}`);
    assert.equal(DICTS.tr[k], tr, `tr:${k}`);
  }
});

// ---- 4/5. markup ----------------------------------------------------------------

test('F5 index.html: composer bar, mission reply slot, rail toggle and rail.css', () => {
  const html = read('index.html');
  const form = html.slice(html.indexOf('<form id="chatForm"'), html.indexOf('</form>'));
  assert.ok(form.includes('class="rig-composer-bar"'));
  assert.ok(form.includes('class="rig-composer-actions"'));
  assert.ok(form.indexOf('id="chatInput"') < form.indexOf('class="rig-composer-bar"'));
  assert.ok(form.indexOf('class="rig-composer-bar"') < form.indexOf('id="chatTargetSelect"'));
  assert.equal(form.includes('flex items-end'), false);

  const card = html.slice(html.indexOf('id="workspaceMissionCard"'), html.indexOf('id="missionSteps"'));
  assert.ok(card.includes('id="missionReply"'));

  assert.ok(html.includes('id="btnRailToggle"'));
  assert.ok(html.includes('class="rig-rail-brand-name"'));
  assert.ok(html.indexOf('href="/css/rail.css"') > html.indexOf('href="/styles.css"'));
});
