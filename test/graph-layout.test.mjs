import test from 'node:test';
import assert from 'node:assert/strict';

const { autoLayout, buildGraphEdges } = await import('../src/public/js/graph.js');

const lead = { id: 'lead', is_lead: true, is_ephemeral: false, status: 'IDLE' };

function workers(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `w${i + 1}`,
    is_lead: false,
    is_ephemeral: false,
    status: 'IDLE',
  }));
}

function subsOf(parentId, n, extra = {}) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${parentId}-sub${i + 1}`,
    is_ephemeral: true,
    parent_seat_id: parentId,
    status: 'RUNNING',
    ...extra,
  }));
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function assertNoOverlap(map) {
  const entries = [...map.entries()];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const [idA, a] = entries[i];
      const [idB, b] = entries[j];
      assert.equal(overlaps(a, b), false, `${idA} overlaps ${idB}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
}

function assertRects(map) {
  for (const [id, r] of map) {
    for (const k of ['x', 'y', 'w', 'h']) {
      assert.equal(Number.isFinite(r[k]), true, `${id}.${k} must be a finite number`);
    }
    assert.ok(r.w > 0 && r.h > 0, `${id} must have a positive size`);
  }
}

test('autoLayout: is exported and returns a Map of rectangles', () => {
  assert.equal(typeof autoLayout, 'function');
  const map = autoLayout([lead], [], {});
  assert.ok(map instanceof Map);
  assert.equal(map.size, 1);
  assertRects(map);
});

test('autoLayout: 1 lead', () => {
  const map = autoLayout([lead], []);
  assert.deepEqual([...map.keys()], ['lead']);
  assertRects(map);
});

test('autoLayout: 1 lead + 7 workers do not overlap and sit below the lead', () => {
  const nodes = [lead, ...workers(7)];
  const map = autoLayout(nodes, []);
  assert.equal(map.size, 8);
  assertRects(map);
  assertNoOverlap(map);
  const l = map.get('lead');
  for (const w of workers(7)) {
    assert.ok(map.get(w.id).y >= l.y + l.h, `${w.id} must be below the lead`);
  }
});

test('autoLayout: 1 lead + 7 workers + 2 sub-agents per worker do not overlap', () => {
  const ws = workers(7);
  const subs = ws.flatMap((w) => subsOf(w.id, 2));
  const map = autoLayout([lead, ...ws, ...subs], []);
  assert.equal(map.size, 1 + 7 + 14);
  assertRects(map);
  assertNoOverlap(map);
  for (const s of subs) {
    const parent = map.get(s.parent_seat_id);
    assert.ok(map.get(s.id).y >= parent.y + parent.h, `${s.id} must sit below its parent`);
  }
});

test('autoLayout: lead sub-agents do not overlap the worker row', () => {
  const ws = workers(7);
  const leadSubs = subsOf('lead', 2);
  const workerSubs = ws.flatMap((w) => subsOf(w.id, 2));
  const map = autoLayout([lead, ...ws, ...leadSubs, ...workerSubs], []);
  assertRects(map);
  assertNoOverlap(map);
  const l = map.get('lead');
  for (const s of leadSubs) {
    const r = map.get(s.id);
    assert.ok(r.y >= l.y + l.h, `${s.id} must sit below the lead`);
    for (const w of ws) {
      assert.equal(overlaps(r, map.get(w.id)), false, `${s.id} overlaps worker ${w.id}`);
    }
  }
});

test('autoLayout: closed sub-agents are absent', () => {
  const ws = workers(2);
  const closedA = { id: 'gone-a', is_ephemeral: true, parent_seat_id: 'w1', status: 'IDLE', closed_at: '2026-11-30T10:00:00Z' };
  const closedB = { id: 'gone-b', is_ephemeral: true, parent_seat_id: 'w2', status: 'CLOSED' };
  const live = subsOf('w1', 1);
  const edges = [
    { from: 'w1', to: 'gone-a' },
    { from: 'w2', to: 'gone-b' },
  ];
  const map = autoLayout([lead, ...ws, closedA, closedB, ...live], edges);
  assert.equal(map.has('gone-a'), false);
  assert.equal(map.has('gone-b'), false);
  assert.equal(map.has('w1-sub1'), true);
  assertNoOverlap(map);
});

test('autoLayout: orphan sub-agents get their own row below the tree', () => {
  const ws = workers(3);
  const orphan = { id: 'orphan', is_ephemeral: true, parent_seat_id: 'missing-seat', status: 'RUNNING' };
  const map = autoLayout([lead, ...ws, ...subsOf('w1', 2), orphan], []);
  assertNoOverlap(map);
  const o = map.get('orphan');
  for (const [id, r] of map) {
    if (id === 'orphan') continue;
    assert.ok(o.y >= r.y + r.h, `orphan must sit below ${id}`);
  }
});

test('autoLayout: varying node heights from opts.sizeOf still do not overlap', () => {
  const ws = workers(5);
  const subs = ws.flatMap((w) => subsOf(w.id, 2));
  const sizeOf = (n) => ({ w: 220, h: n.id.length % 2 === 0 ? 150 : 90 });
  const map = autoLayout([lead, ...ws, ...subs], [], { sizeOf });
  assertRects(map);
  assertNoOverlap(map);
});

test('autoLayout: pure — inputs untouched, same output twice, cyclic edges tolerated', () => {
  const ws = workers(3);
  const subs = ws.flatMap((w) => subsOf(w.id, 1));
  const nodes = [lead, ...ws, ...subs];
  const edges = [
    { from: 'lead', to: 'w1', kind: 'assign' },
    { from: 'w1', to: 'lead', kind: 'question' },
    { from: 'w1', to: 'w2', kind: 'review' },
    { from: 'w2', to: 'w1', kind: 'review' },
  ];
  const nodesCopy = JSON.parse(JSON.stringify(nodes));
  const edgesCopy = JSON.parse(JSON.stringify(edges));
  const a = autoLayout(nodes, edges);
  const b = autoLayout(nodes, edges);
  assert.deepEqual([...a.entries()], [...b.entries()]);
  assert.deepEqual(nodes, nodesCopy);
  assert.deepEqual(edges, edgesCopy);
  assertNoOverlap(a);
});

test('buildGraphEdges: design edge styles, no user node, closed sub-agents dropped', () => {
  const ws = [
    { id: 'w-run', is_ephemeral: false, status: 'RUNNING' },
    { id: 'w-ask', is_ephemeral: false, status: 'WAITING_MANAGER' },
    { id: 'w-done', is_ephemeral: false, status: 'IDLE' },
  ];
  const tasks = [
    { id: 't1', assigned_seat_id: 'w-run', status: 'IN_PROGRESS' },
    { id: 't2', assigned_seat_id: 'w-done', status: 'COMPLETED' },
    { id: 't3', assigned_seat_id: 'w-run', status: 'COMPLETED', review_of_task_id: 't2' },
  ];
  const subs = [
    { id: 'sub-live', parent_seat_id: 'w-run', is_ephemeral: true, status: 'RUNNING' },
    { id: 'sub-closed', parent_seat_id: 'w-run', is_ephemeral: true, status: 'IDLE', closed_at: '2026-11-30T10:00:00Z' },
  ];
  const edges = buildGraphEdges({ id: 'lead', is_lead: true, status: 'IDLE' }, ws, tasks, [], [], subs);

  assert.equal(edges.some((e) => e.from === 'user-node' || e.to === 'user-node'), false);
  for (const e of edges) {
    assert.equal(e.width, 1.6);
    assert.equal(e.cls, undefined, 'edges are static (no animation class)');
  }

  for (const w of ws) {
    const assign = edges.find((e) => e.from === 'lead' && e.to === w.id);
    assert.deepEqual(
      { kind: assign.kind, tone: assign.tone, dashed: assign.dashed },
      { kind: 'assign', tone: 'indigo', dashed: false }
    );
  }

  const question = edges.find((e) => e.from === 'w-ask' && e.to === 'lead');
  assert.equal(question.kind, 'question');
  assert.equal(question.tone, 'amber');
  assert.equal(question.dashed, true);
  assert.equal(question.dot, true);

  const report = edges.find((e) => e.from === 'w-done' && e.to === 'lead');
  assert.equal(report.kind, 'report');
  assert.equal(report.tone, 'emerald');
  assert.equal(report.dashed, true);
  assert.equal(edges.some((e) => e.from === 'w-run' && e.to === 'lead'), false);

  const sub = edges.find((e) => e.from === 'w-run' && e.to === 'sub-live');
  assert.equal(sub.kind, 'subagent');
  assert.equal(sub.tone, 'sky');
  assert.equal(sub.dashed, false);
  assert.equal(edges.some((e) => e.to === 'sub-closed' || e.from === 'sub-closed'), false);

  const review = edges.find((e) => e.kind === 'review');
  assert.deepEqual({ from: review.from, to: review.to, tone: review.tone, dashed: review.dashed }, {
    from: 'w-done',
    to: 'w-run',
    tone: 'purple',
    dashed: false,
  });
});
