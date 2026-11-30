// FE-FINAL (wave 5): translations, stale tasks view, cross-writer leftovers, accessibility.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const read = (rel) => fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
const jsFiles = () => fs.readdirSync(path.join(PUBLIC_DIR, 'js')).filter((f) => f.endsWith('.js'));

// ---- 1. translations --------------------------------------------------------

const REPORT_KEYS = {
  // studio.md
  btn_studio_new_team: ['New team', 'Yeni ekip'],
  studio_edit_team: ['Edit team', 'Ekibi düzenle'],
  studio_remove_agent: ['Remove {name}', '{name} ajanını kaldır'],
  studio_stale_text: [
    'This team was changed elsewhere. Your edits are kept.',
    'Bu ekip başka bir yerde değiştirildi. Düzenlemeleriniz korunuyor.',
  ],
  editor_reports_to_name: ['Reports to {name}', 'Raporladığı kişi: {name}'],
  confirm_remove_seat: ['Remove agent "{name}" from this team?', '"{name}" ajanı bu ekipten kaldırılsın mı?'],
  err_version_conflict: [
    'This team was changed elsewhere. Reload and try again.',
    'Bu ekip başka bir yerde değiştirildi. Yeniden yükleyip tekrar deneyin.',
  ],
  err_seat_is_lead: [
    'The lead cannot be removed. Make another agent the lead first.',
    'Lider kaldırılamaz. Önce başka bir ajanı lider yapın.',
  ],
  err_invalid_expected_version: [
    'Invalid team version; reload and try again.',
    'Geçersiz ekip sürümü; yeniden yükleyip tekrar deneyin.',
  ],
  // dialogs-chat.md
  toast_chat_send_failed: ['Could not send message: {error}', 'Mesaj gönderilemedi: {error}'],
  fallback_manager: ['Manager', 'Yönetici'],
  insp_ev_TOOL_CALL: ['Tool Call', 'Araç Çağrısı'],
  insp_changed_files: ['Changed Files (git status)', 'Değişen Dosyalar (git status)'],
  insp_clean: ['Clean (no local edits)', 'Temiz (yerel değişiklik yok)'],
};

test('report keys exist in en and tr with the texts from the writer reports', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  for (const [k, [en, tr]] of Object.entries(REPORT_KEYS)) {
    assert.equal(DICTS.en[k], en, `en:${k}`);
    assert.equal(DICTS.tr[k], tr, `tr:${k}`);
  }
});

test('every key has matching {placeholders} in en and tr and both dicts have the same keys', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  assert.deepEqual(Object.keys(DICTS.en).sort(), Object.keys(DICTS.tr).sort());
  const ph = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  for (const k of Object.keys(DICTS.en)) assert.equal(ph(DICTS.tr[k]), ph(DICTS.en[k]), k);
});

test('no duplicate keys inside the en or tr object literal', () => {
  const src = read('js/i18n.js');
  const blocks = { en: src.slice(src.indexOf('  en: {'), src.indexOf('  tr: {')), tr: src.slice(src.indexOf('  tr: {')) };
  for (const [loc, b] of Object.entries(blocks)) {
    const ks = [...b.matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]);
    assert.deepEqual(ks.filter((k, i) => ks.indexOf(k) !== i), [], loc);
  }
});

const REMOVED_KEYS = [
  'app_title', 'tab_graph', 'btn_left_panel', 'btn_swap_panels', 'teams_currently_assigned',
  'editor_reports_to', 'editor_is_lead_option', 'btn_stop_agent', 'edge_subagent', 'phase_TOOL',
  'teams_assign_open_project_first',
];

test('keys nothing references are deleted', async () => {
  const { DICTS } = await import('../src/public/js/i18n.js');
  for (const k of REMOVED_KEYS) {
    assert.ok(!(k in DICTS.en) && !(k in DICTS.tr), k);
  }
});

test('index.html: no literal title / aria-label / placeholder without a data-i18n-* twin', () => {
  const html = read('index.html');
  const ALLOW = new Set(['Win-Agent-Rig', 'Ctrl K']);
  const problems = [];
  for (const tag of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    for (const attr of ['title', 'aria-label', 'placeholder']) {
      const m = tag[0].match(new RegExp(`\\s${attr}="([^"]*)"`));
      if (!m || ALLOW.has(m[1]) || /^[A-Z]:\\/.test(m[1])) continue;
      if (!new RegExp(`\\sdata-i18n-${attr}="[\\w.-]+"`).test(tag[0])) problems.push(`${attr}="${m[1]}"`);
    }
  }
  assert.deepEqual(problems, []);
});

test('applyStaticTranslations fills aria-label from data-i18n-aria-label', async () => {
  const i18n = await import('../src/public/js/i18n.js');
  const attrs = { 'data-i18n-aria-label': 'ws_connecting' };
  const el = {
    getAttribute: (n) => attrs[n] ?? null,
    setAttribute: (n, v) => { attrs[n] = v; },
  };
  const prev = globalThis.document;
  globalThis.document = {
    documentElement: {},
    querySelectorAll: (sel) => (sel === '[data-i18n-aria-label]' ? [el] : []),
  };
  try {
    i18n.setLocale('tr');
    i18n.applyStaticTranslations();
    assert.equal(attrs['aria-label'], 'Bağlanıyor');
  } finally {
    i18n.setLocale('en');
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
  assert.match(read('index.html'), /id="wsBadge"[^>]*data-i18n-aria-label="ws_connecting"/);
});

test('#wsBadge keeps its state key in data-i18n-* so a locale switch re-translates the live state', async () => {
  const badge = { dataset: {}, attrs: {}, setAttribute(n, v) { this.attrs[n] = v; }, className: '', title: '' };
  const prev = globalThis.document;
  globalThis.document = {
    getElementById: (id) => (id === 'wsBadge' ? badge : null),
    documentElement: { classList: { contains: () => false } },
  };
  try {
    const { updateWsBadgeState } = await import('../src/public/js/ws.js');
    updateWsBadgeState('disconnected');
    assert.equal(badge.dataset.i18nAriaLabel, 'ws_disconnected');
    assert.equal(badge.dataset.i18nTitle, 'ws_disconnected');
    assert.equal(badge.attrs['aria-label'], 'Offline');
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
});

test('remaining English literals go through t()', () => {
  const chat = read('js/chat.js');
  assert.doesNotMatch(chat, /'\[Lead\] '|'\[Sub\] '/);
  assert.match(chat, /t\('chat_prefix_lead'\)/);
  assert.match(chat, /t\('chat_prefix_sub'\)/);
  const cfg = read('js/config.js');
  for (const lit of ['>Theme<', '>Font Family<', '>Font Size<', 'Changes preview live']) {
    assert.ok(!cfg.includes(lit), lit);
  }
  for (const k of ['cfg_theme_label', 'cfg_font_family', 'cfg_font_size', 'cfg_appearance_hint']) {
    assert.match(cfg, new RegExp(`t\\('${k}'\\)`), k);
  }
  const main = read('js/main.js');
  assert.ok(!main.includes('Failed to send task'));
  assert.match(main, /t\('toast_chat_send_failed'/);
});

// ---- 2. tasks view goes stale ------------------------------------------------

test('setCenterTab renders the tasks view and flushes stale parts on every switch', async () => {
  const src = read('js/layout.js');
  assert.match(src, /import \{ renderTasksAndQuestionsView \} from '\.\/tasks-view\.js'/);
  assert.match(src, /handlers\.onViewShown/);
  assert.match(src, /if \(tab === 'tasks'\) renderTasksAndQuestionsView\(\);/);

  const prev = globalThis.document;
  globalThis.document = {
    getElementById: () => null,
    querySelectorAll: () => [],
    documentElement: { classList: { contains: () => false } },
  };
  try {
    const layout = await import('../src/public/js/layout.js');
    const calls = [];
    layout.setLayoutHandlers({
      renderTeamsStudioView: () => calls.push('studio'),
      renderMatrix: () => calls.push('matrix'),
      setWorkspaceMode: () => calls.push('mode'),
      setHeaderScreen: () => calls.push('header'),
      onViewShown: () => calls.push('shown'),
    });
    for (const tab of ['tasks', 'teams', 'matrix', 'graph']) {
      calls.length = 0;
      layout.setCenterTab(tab);
      assert.equal(calls.at(-1), 'shown', `${tab}: onViewShown runs last`);
      assert.equal(calls.filter((c) => c === 'shown').length, 1, tab);
    }
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
});

// ---- 3. cross-writer leftovers -------------------------------------------------

test('Studio gets { onAssign, onChanged } only and header.js no longer receives loadTeamState', () => {
  const main = read('js/main.js');
  const call = main.match(/renderTeamsStudio\(\{([\s\S]*?)\}\)/);
  assert.ok(call);
  const names = [...call[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]).sort();
  assert.deepEqual(names, ['onAssign', 'onChanged']);
  for (const old of ['onSaveAgent', 'onEditTeam', 'onCloneTeam', 'onDeleteTeam', 'onAssignToActive']) {
    assert.ok(!main.includes(old), `main.js: ${old}`);
    assert.ok(!read('js/teams-studio.js').includes(old), `teams-studio.js: ${old}`);
  }
  const hh = main.match(/setHeaderHandlers\(\{([\s\S]*?)\}\)/);
  assert.ok(hh && !/loadTeamState/.test(hh[1]));
  assert.doesNotMatch(read('js/header.js'), /loadTeamState/);
});

test('#btnStopTeam is as tall as #btnPauseTeam', () => {
  const css = read('css/lanes.css');
  const rule = css.match(/([^{}]*#btnPauseTeam[^{}]*)\{[^}]*height:\s*36px/);
  assert.ok(rule, 'pause height rule');
  assert.match(rule[1], /#btnStopTeam/);
});

test('index.html: studio grid without Tailwind columns, every stylesheet linked once, fonts first', () => {
  const html = read('index.html');
  const grid = html.match(/<div[^>]*id="teamsStudioGrid"[^>]*>/)[0];
  assert.doesNotMatch(grid, /grid-cols-1|xl:grid-cols-2/);
  const links = [...html.matchAll(/<link rel="stylesheet" href="\/([^"]+)"/g)].map((m) => m[1]);
  assert.equal(links[0], 'css/fonts.css');
  assert.equal(new Set(links).size, links.length);
  for (const f of fs.readdirSync(path.join(PUBLIC_DIR, 'css'))) assert.ok(links.includes(`css/${f}`), f);
});

// ---- 4. consistency / accessibility ------------------------------------------

const PALETTE = /(?:^|[\s"'`:])(?:bg|text|border|ring|from|to|via|fill|stroke|divide|shadow|outline|placeholder|accent|caret|decoration)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+/;

test('new files carry no Tailwind palette colours or ping / pulse animations', () => {
  for (const f of ['teams-service.js', 'team-halt.js', 'window-controls.js', 'inbox.js']) {
    assert.ok(jsFiles().includes(f), f);
    const src = read(`js/${f}`);
    assert.doesNotMatch(src, PALETTE, f);
    assert.doesNotMatch(src, /\banimate-(?:ping|pulse)\b/, f);
  }
});

test('inspector Files pane uses the shared tone classes, not inline warn / success colours', () => {
  const src = read('js/inspector.js');
  assert.doesNotMatch(src, /style="color: var\(--(?:warn|success)-text\)"/);
  assert.match(src, /rig-tone-success/);
  assert.match(src, /rig-tone-warn/);
});

test('every modal has role=dialog, aria-modal and a label', () => {
  const html = read('index.html');
  const modals = [...html.matchAll(/<div[^>]*id="(\w+Modal)"[^>]*>/g)];
  assert.ok(modals.length >= 4);
  for (const [tag, id] of modals) {
    assert.match(tag, /role="dialog"/, id);
    assert.match(tag, /aria-modal="true"/, id);
    const lab = tag.match(/aria-labelledby="(\w+)"/);
    assert.ok(lab || /aria-label="/.test(tag), `${id} label`);
    if (lab) assert.match(html, new RegExp(`id="${lab[1]}"`), `${id} labelledby target`);
  }
});

test('clickable rows rendered as div have role=button, tabindex=0 and key handling', () => {
  // Each entry: file, marker attribute that identifies the clickable row in the markup builder.
  // Matrix cards and switcher rows open through real <button>s; the others are div rows.
  const ROWS = [
    ['js/teams-studio.js', 'class="rig-studio-agent-row'],
    ['js/graph.js', 'data-node-id="${escapeHtml(seat.id)}"'],
    ['js/workspace.js', 'data-lane-seat="'],
    ['js/matrix.js', 'data-focus-project="'],
    ['js/header.js', 'data-project-id="${id}"'],
  ];
  for (const [file, marker] of ROWS) {
    const src = read(file);
    const idx = src.indexOf(marker);
    assert.ok(idx >= 0, `${file}: ${marker}`);
    const tagStart = src.lastIndexOf('<', idx);
    const tagEnd = src.indexOf('>', idx);
    const tag = src.slice(tagStart, tagEnd);
    if (/^<button\b/.test(tag)) continue;
    assert.match(tag, /role="button"/, `${file}: role`);
    assert.match(tag, /tabindex="0"/, `${file}: tabindex`);
    assert.match(src, /'Enter'/, `${file}: Enter`);
    assert.match(src, /e\.key !== ' '/, `${file}: Space`);
  }
});
