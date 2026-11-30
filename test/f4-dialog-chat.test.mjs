// F4: confirm dialog re-entrancy + focus, chat append-only rendering helpers.
import test from 'node:test';
import assert from 'node:assert/strict';

const { showConfirmDialog, nextFocusIndex } = await import('../src/public/js/toast.js');
const {
  isAppendOnly,
  shouldStickToBottom,
  visibleChatMessages,
  renderChatStream,
  CHAT_RENDER_CAP,
} = await import('../src/public/js/chat.js');
const { state } = await import('../src/public/js/state.js');
const { t } = await import('../src/public/js/i18n.js');
const { openInspector, closeInspector } = await import('../src/public/js/layout.js');
const { bindComposer } = await import('../src/public/js/composer.js');

// Fake list container: children are counted from the `data-msg-id` markers in its HTML.
function makeStreamEl() {
  let html = '';
  const el = {
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 1000,
    appended: [],
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = v;
    },
    get children() {
      return { length: (html.match(/data-msg-id=/g) || []).length };
    },
    firstElementChild: null,
    insertAdjacentHTML(pos, v) {
      this.appended.push(v);
      html += v;
    },
  };
  return el;
}

// ---- tiny fake DOM ----------------------------------------------------------------------

function makeDoc() {
  const doc = {
    activeElement: null,
    els: {},
    listeners: {},
    getElementById(id) {
      return this.els[id] || null;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= new Set()).add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners[type]?.delete(fn);
    },
    querySelector() {
      return null;
    },
    fire(type, ev = {}) {
      const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
      for (const fn of [...(this.listeners[type] || [])]) fn(e);
      return e;
    },
  };
  return doc;
}

function makeEl(doc, id) {
  const classes = new Set();
  const el = {
    id,
    textContent: '',
    className: '',
    isConnected: true,
    listeners: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    },
    addEventListener(type, fn) {
      (this.listeners[type] ||= new Set()).add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners[type]?.delete(fn);
    },
    count(type) {
      return this.listeners[type]?.size || 0;
    },
    fire(type, ev = {}) {
      const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
      for (const fn of [...(this.listeners[type] || [])]) fn(e);
      return e;
    },
    focus() {
      doc.activeElement = el;
    },
  };
  doc.els[id] = el;
  return el;
}

function setupDialogDom() {
  const doc = makeDoc();
  const modal = makeEl(doc, 'confirmModal');
  modal.classList.add('hidden');
  makeEl(doc, 'confirmModalTitle');
  makeEl(doc, 'confirmModalMessage');
  const close = makeEl(doc, 'btnCloseConfirmModal');
  const cancel = makeEl(doc, 'btnConfirmCancel');
  const ok = makeEl(doc, 'btnConfirmOk');
  const opener = makeEl(doc, 'opener');
  opener.focus();
  globalThis.document = doc;
  return { doc, modal, close, cancel, ok, opener };
}

const flush = () => new Promise((r) => setImmediate(r));

// ---- toast.js: confirm dialog ---------------------------------------------------------------

test('nextFocusIndex wraps forward and backward', () => {
  assert.equal(nextFocusIndex(3, 0, false), 1);
  assert.equal(nextFocusIndex(3, 2, false), 0, 'forward wraps to first');
  assert.equal(nextFocusIndex(3, 0, true), 2, 'backward wraps to last');
  assert.equal(nextFocusIndex(3, 2, true), 1);
  assert.equal(nextFocusIndex(3, -1, false), 0, 'focus outside -> first');
  assert.equal(nextFocusIndex(3, -1, true), 2, 'focus outside, Shift+Tab -> last');
  assert.equal(nextFocusIndex(0, 0, false), -1, 'nothing focusable');
  assert.equal(nextFocusIndex(1, 0, true), 0);
});

test('a second confirm settles the pending one with false; one OK click resolves only the second', async () => {
  const { doc, modal, cancel, ok, close } = setupDialogDom();
  try {
    const results = [];
    const p1 = showConfirmDialog({ message: 'first' }).then((v) => results.push(['p1', v]));
    const p2 = showConfirmDialog({ message: 'second' }).then((v) => results.push(['p2', v]));
    await flush();
    assert.deepEqual(results, [['p1', false]], 'first settled with false on re-entry');
    assert.equal(ok.count('click'), 1, 'exactly one OK listener while the second is open');

    ok.fire('click');
    await Promise.all([p1, p2]);
    assert.deepEqual(results, [['p1', false], ['p2', true]]);

    assert.equal(ok.count('click'), 0, 'OK listener removed');
    assert.equal(cancel.count('click'), 0, 'cancel listener removed');
    assert.equal(close.count('click'), 0, 'close listener removed');
        assert.equal(doc.listeners.keydown?.size || 0, 0, 'document keydown listener removed');
    assert.equal(modal.classList.contains('hidden'), true, 'modal hidden after close');
  } finally {
    delete globalThis.document;
  }
});

test('confirm focus: Cancel for danger, OK otherwise; Tab cycles inside; Escape cancels; focus returns to opener', async () => {
  const { doc, cancel, ok, close, opener } = setupDialogDom();
  try {
    const p = showConfirmDialog({ message: 'x' }); // danger defaults to true
    assert.equal(doc.activeElement, cancel, 'danger dialog focuses Cancel');

    let e = doc.fire('keydown', { key: 'Tab', shiftKey: false });
    assert.equal(e.defaultPrevented, true);
    assert.equal(doc.activeElement, ok, 'Tab: Cancel -> OK');
    doc.fire('keydown', { key: 'Tab', shiftKey: false });
    assert.equal(doc.activeElement, close, 'Tab wraps to the first focusable');
    doc.fire('keydown', { key: 'Tab', shiftKey: true });
    assert.equal(doc.activeElement, ok, 'Shift+Tab wraps to the last focusable');

    doc.fire('keydown', { key: 'Escape' });
    assert.equal(await p, false, 'Escape cancels');
    assert.equal(doc.activeElement, opener, 'focus returns to the opener');

    const p2 = showConfirmDialog({ message: 'y', danger: false });
    assert.equal(doc.activeElement, ok, 'non-danger dialog focuses OK');
    ok.fire('click');
    assert.equal(await p2, true);
    assert.equal(doc.activeElement, opener);
  } finally {
    delete globalThis.document;
  }
});

test('re-entry keeps the original opener as the focus return target', async () => {
  const { doc, ok, opener } = setupDialogDom();
  try {
    const p1 = showConfirmDialog({ message: 'a', danger: false });
    assert.equal(doc.activeElement, ok);
    const p2 = showConfirmDialog({ message: 'b', danger: false });
    assert.equal(await p1, false);
    ok.fire('click');
    assert.equal(await p2, true);
    assert.equal(doc.activeElement, opener, 'not the hidden dialog OK button');
  } finally {
    delete globalThis.document;
  }
});

// ---- chat.js: append-only and scroll helpers ---------------------------------------------------

test('isAppendOnly: true only when the previous list is a non-empty prefix of the next', () => {
  assert.equal(isAppendOnly(['a', 'b'], ['a', 'b', 'c']), true, 'grew at the end');
  assert.equal(isAppendOnly(['a', 'b'], ['a', 'b']), true, 'unchanged: nothing to append');
  assert.equal(isAppendOnly([], ['a']), false, 'empty previous forces a full render');
  assert.equal(isAppendOnly(null, ['a']), false);
  assert.equal(isAppendOnly(['a', 'b'], ['x', 'a', 'b']), false, 'different first id');
  assert.equal(isAppendOnly(['a', 'b'], ['a']), false, 'shrank');
  assert.equal(isAppendOnly(['a', 'b'], ['a', 'c', 'd']), false, 'middle changed');
  assert.equal(isAppendOnly(['a', undefined], ['a', undefined, 'c']), false, 'missing ids never append');
});

test('shouldStickToBottom: 0 and 39 px stick, 41 px does not', () => {
  const at = (dist) => ({ scrollTop: 1000 - 300 - dist, clientHeight: 300, scrollHeight: 1000 });
  assert.equal(shouldStickToBottom(at(0)), true);
  assert.equal(shouldStickToBottom(at(39)), true);
  assert.equal(shouldStickToBottom(at(40)), true);
  assert.equal(shouldStickToBottom(at(41)), false);
  assert.equal(shouldStickToBottom(at(41), 50), true, 'custom threshold');
  assert.equal(shouldStickToBottom({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 }), true, 'hidden pane');
});

test('chat render caps at the last 500 messages of the current filter', () => {
  assert.equal(CHAT_RENDER_CAP, 500);
  const msgs = [];
  for (let i = 1; i <= 600; i++) {
    msgs.push({ id: i, sender_type: 'USER', recipient_seat_id: 'lead', content: `m${i}` });
    msgs.push({ id: 10000 + i, sender_type: 'AGENT', sender_seat_id: 'w1', recipient_type: 'AGENT', recipient_seat_id: 'lead' });
  }
  const { all, visible } = visibleChatMessages(msgs, 'lead');
  assert.equal(all.length, 600, 'inter-agent traffic filtered out');
  assert.equal(visible.length, 500);
  assert.equal(visible[0].id, 101);
  assert.equal(visible[499].id, 600);
  assert.equal(visibleChatMessages(msgs, 'lead', 10).visible.length, 10);
  assert.equal(visibleChatMessages(msgs.slice(0, 20), 'lead').visible.length, 10);
});

// ---- chat.js: renderChatStream append path ----------------------------------------------------

function chatMsg(i) {
  return { id: i, sender_type: 'USER', recipient_seat_id: 'lead', content: `m${i}`, created_at: '2026-11-30T10:00:00Z' };
}

test('renderChatStream: full render caps at 500, then appends only new nodes and keeps the scroll unless at the bottom', () => {
  const stream = makeStreamEl();
  globalThis.document = { getElementById: (id) => (id === 'chatStream' ? stream : null) };
  const saved = { teamData: state.teamData, chatTargetSeatId: state.chatTargetSeatId };
  try {
    state.teamData = { team: { seats: [{ id: 'lead', name: 'Lead', is_lead: true }] }, messages: [] };
    state.chatTargetSeatId = 'lead';
    for (let i = 1; i <= 600; i++) state.teamData.messages.push(chatMsg(i));

    renderChatStream();
    assert.equal(stream.children.length, 500, 'full render capped at 500');
    assert.equal(stream.appended.length, 0);
    assert.equal(stream.scrollTop, stream.scrollHeight, 'first render opens at the bottom');

    // User scrolled up (900 px from the bottom): a new message is appended, the scroll is kept.
    stream.scrollTop = 0;
    state.teamData.messages.push(chatMsg(601));
    renderChatStream();
    assert.equal(stream.appended.length, 1, 'append path used');
    assert.equal((stream.appended[0].match(/data-msg-id=/g) || []).length, 1, 'only the new node');
    assert.equal(stream.scrollTop, 0, 'scroll position kept');

    // No new message: nothing re-rendered.
    renderChatStream();
    assert.equal(stream.appended.length, 1);

    // User at the bottom: the next message sticks to the bottom.
    stream.scrollTop = stream.scrollHeight - stream.clientHeight;
    state.teamData.messages.push(chatMsg(602));
    renderChatStream();
    assert.equal(stream.appended.length, 2);
    assert.equal(stream.scrollTop, stream.scrollHeight, 'auto-scrolled');

    // A seat without a cli/model does not throw.
    state.teamData.team.seats.push({ id: 'w1', name: 'Worker' });
    state.teamData.messages.push({ id: 700, sender_type: 'AGENT', sender_seat_id: 'w1', recipient_type: 'USER', content: 'hi' });
    state.chatTargetSeatId = 'w1';
    assert.doesNotThrow(() => renderChatStream());
  } finally {
    state.teamData = saved.teamData;
    state.chatTargetSeatId = saved.chatTargetSeatId;
    delete globalThis.document;
  }
});

// ---- layout.js: drawer focus ------------------------------------------------------------------

test('inspector drawer: focus moves to close on open and returns to the opener on close; landmark set from JS', () => {
  const doc = makeDoc();
  const drawer = makeEl(doc, 'inspectorDrawer');
  const attrs = {};
  drawer.getAttribute = (n) => (n in attrs ? attrs[n] : null);
  drawer.setAttribute = (n, v) => (attrs[n] = String(v));
  drawer.contains = (el) => el === closeBtn;
  drawer.classList.add('hidden');
  const closeBtn = makeEl(doc, 'btnCloseInspector');
  const opener = makeEl(doc, 'opener');
  opener.focus();
  globalThis.document = doc;
  try {
    openInspector(null, 'activity');
    assert.equal(drawer.classList.contains('hidden'), false);
    assert.equal(doc.activeElement, closeBtn, 'focus on the close button');
    assert.equal(attrs.role, 'complementary');
    assert.equal(attrs['aria-label'], t('inspector_title_default'));

    closeInspector();
    assert.equal(drawer.classList.contains('hidden'), true);
    assert.equal(doc.activeElement, opener, 'focus back on the opener');

    // index.html's aria-labelledby wins: no aria-label added.
    delete attrs['aria-label'];
    attrs['aria-labelledby'] = 'inspectorTitle';
    openInspector(null, 'activity');
    assert.equal(attrs['aria-label'], undefined);
    closeInspector();
  } finally {
    delete globalThis.document;
  }
});

// ---- composer.js: failed send keeps the text ---------------------------------------------------

test('composer: text is cleared only after a successful send; a failure keeps it, re-enables Send and toasts', async () => {
  const doc = makeDoc();
  const form = makeEl(doc, 'chatForm');
  form.requestSubmit = () => form.fire('submit');
  const input = makeEl(doc, 'chatInput');
  input.style = {};
  input.disabled = false;
  const sendBtn = makeEl(doc, 'chatSendBtn');
  sendBtn.disabled = false;
  const toasts = [];
  const toastContainer = makeEl(doc, 'toastContainer');
  toastContainer.appendChild = (el) => toasts.push(el);
  doc.createElement = () => ({ className: '', innerHTML: '', classList: { add() {} }, querySelector: () => null, remove() {} });
  doc.querySelector = () => null;
  globalThis.document = doc;
  globalThis.window = { innerHeight: 900, localStorage: null };
  const savedFetch = globalThis.fetch;
  const saved = { activeTeamId: state.activeTeamId, chatTargetSeatId: state.chatTargetSeatId };
  let release;
  let respond = { ok: false, body: { error: 'boom' } };
  globalThis.fetch = () =>
    new Promise((r) => {
      release = () => r({ ok: respond.ok, json: async () => respond.body });
    });
  try {
    state.activeTeamId = 'team-1';
    state.chatTargetSeatId = 'lead';
    bindComposer();

    input.value = 'hello agent';
    form.fire('submit');
    assert.equal(input.value, 'hello agent', 'not cleared before the POST resolves');
    assert.equal(sendBtn.disabled, true, 'Send disabled while sending');
    form.fire('submit'); // double Enter while in flight is ignored
    release();
    await flush();
    await flush();
    assert.equal(input.value, 'hello agent', 'failed send keeps the text');
    assert.equal(sendBtn.disabled, false, 'Send re-enabled');
    assert.equal(toasts.length, 1);
    assert.ok(toasts[0].innerHTML.includes(t('toast_chat_send_failed', { error: 'boom' })), 'translated toast');
    assert.ok(toasts[0].className.includes('rig-toast-error'));

    respond = { ok: true, body: {} };
    form.fire('submit');
    release();
    await flush();
    await flush();
    assert.equal(input.value, '', 'cleared after success');
    assert.equal(sendBtn.disabled, false);
  } finally {
    globalThis.fetch = savedFetch;
    state.activeTeamId = saved.activeTeamId;
    state.chatTargetSeatId = saved.chatTargetSeatId;
    delete globalThis.document;
    delete globalThis.window;
  }
});

// ---- inspector.js: activity cap + append, labels and cli guard -----------------------------------

test('inspector activity: caps at 300 for the selected seat, appends new entries, translated labels, no cli crash', async () => {
  const { renderInspectorActivity, renderInspectorFiles, INSPECTOR_ACTIVITY_CAP } = await import(
    '../src/public/js/inspector.js'
  );
  assert.equal(INSPECTOR_ACTIVITY_CAP, 300);
  let html = '';
  const list = {
    scrollTop: 0,
    clientHeight: 100,
    scrollHeight: 1000,
    appended: [],
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = v;
    },
    get children() {
      return { length: (html.match(/data-log-id=/g) || []).length };
    },
    firstElementChild: null,
    insertAdjacentHTML(pos, v) {
      this.appended.push(v);
      html += v;
    },
  };
  const files = { innerHTML: '' };
  globalThis.document = {
    getElementById: (id) => (id === 'inspectorActivity' ? list : id === 'inspectorFiles' ? files : null),
  };
  const saved = { teamData: state.teamData, selectedSeatId: state.selectedSeatId };
  try {
    const logs = [];
    for (let i = 1; i <= 400; i++) {
      logs.push({ id: i, seat_id: 's1', event_type: 'TOOL_CALL', summary: `call ${i}` });
      logs.push({ id: 1000 + i, seat_id: 's2', event_type: 'THOUGHT', summary: 'other seat' });
    }
    state.teamData = { team: { id: 'tm', seats: [{ id: 's1', name: 'No CLI' }] }, activity_logs: logs };
    state.selectedSeatId = 's1';

    renderInspectorActivity();
    assert.equal(list.children.length, 300);
    assert.ok(html.includes(t('insp_ev_TOOL_CALL')));
    assert.equal(html.includes('Tool Call'), t('insp_ev_TOOL_CALL') === 'Tool Call', 'label comes from t()');

    list.scrollTop = 0;
    logs.push({ id: 401, seat_id: 's1', event_type: 'STATUS', summary: 'done' });
    renderInspectorActivity();
    assert.equal(list.appended.length, 1, 'append path');
    assert.equal(list.scrollTop, 0, 'scroll kept when not at the bottom');

    assert.doesNotThrow(() => renderInspectorFiles(), 'seat without cli renders');
    // The label is HTML-escaped in the markup ('CLI & Model' -> 'CLI &amp; Model').
    assert.ok(files.innerHTML.includes(t('insp_cli_model').replaceAll('&', '&amp;')));
  } finally {
    state.teamData = saved.teamData;
    state.selectedSeatId = saved.selectedSeatId;
    delete globalThis.document;
  }
});

test('renderChatStream: a stream rendered while hidden lands at the bottom when shown with no new messages', () => {
  const stream = makeStreamEl();
  stream.clientHeight = 0;
  stream.scrollHeight = 0;
  globalThis.document = { getElementById: (id) => (id === 'chatStream' ? stream : null) };
  const saved = { teamData: state.teamData, chatTargetSeatId: state.chatTargetSeatId };
  try {
    state.teamData = { team: { seats: [{ id: 'lead', name: 'Lead', is_lead: true }] }, messages: [chatMsg(1), chatMsg(2)] };
    state.chatTargetSeatId = 'lead';
    renderChatStream(); // drawer closed: no layout
    stream.clientHeight = 100;
    stream.scrollHeight = 1000;
    stream.scrollTop = 0;
    renderChatStream(); // drawer opened, same seat, same messages
    assert.equal(stream.appended.length, 0, 'no re-render');
    assert.equal(stream.scrollTop, 1000, 'scrolled to the latest message once visible');
    stream.scrollTop = 0; // the user scrolls up afterwards: kept
    renderChatStream();
    assert.equal(stream.scrollTop, 0);
  } finally {
    state.teamData = saved.teamData;
    state.chatTargetSeatId = saved.chatTargetSeatId;
    delete globalThis.document;
  }
});
