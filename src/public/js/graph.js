import { state, getStatusMeta, escapeHtml, getInitials, getActiveProjectObj } from './state.js';
import { t } from './i18n.js';
import { openInspector } from './layout.js';

const GRAPH_ZOOM_MIN = 0.2;
const GRAPH_ZOOM_MAX = 1.8;

// Card size used before a node is in the DOM (design/workspace-graph.html: 220px wide cards).
const NODE_W = 220;
const NODE_H = 104;
// Tidy-tree spacing (design: 40px between cards in a row, ~54px between rows).
const LAYOUT_GAP_X = 40;
const LAYOUT_GAP_Y = 54;
const EDGE_WIDTH = 1.6;
const EDGE_PAIR_OFFSET = 10;

const EDGE_TONES = {
  dark: {
    pill: '#1A1D24',
    defaultText: '#F3F4F6',
    neutral: { stroke: '#4B5563', text: '#D1D5DB' },
    muted: { stroke: '#374151', text: '#9CA3AF' },
    indigo: { stroke: '#60A5FA', text: '#BFDBFE' },
    amber: { stroke: '#F59E0B', text: '#FDE68A', soft: '#3A2A10' },
    sky: { stroke: '#22D3EE', text: '#A5F3FC' },
    emerald: { stroke: '#4ADE80', text: '#BBF7D0' },
    purple: { stroke: '#C084FC', text: '#E9D5FF' },
  },
  light: {
    pill: '#FFFFFF',
    defaultText: '#1B1D22',
    neutral: { stroke: '#B9BDC7', text: '#4A4F5A' },
    muted: { stroke: '#D8D5CD', text: '#5E6370' },
    indigo: { stroke: '#2563EB', text: '#1D4ED8' },
    amber: { stroke: '#D97706', text: '#92400E', soft: '#FDECC8' },
    sky: { stroke: '#0E7490', text: '#0E7490' },
    emerald: { stroke: '#16A34A', text: '#15803D' },
    purple: { stroke: '#7C3AED', text: '#6D28D9' },
  },
};

// ---------------------------------------------------------------------------
// Pure helpers (no DOM, no state) — covered by test/graph-layout.test.mjs
// ---------------------------------------------------------------------------

export function isClosedSubagent(seat) {
  return Boolean(seat?.is_ephemeral) && (Boolean(seat.closed_at) || seat.status === 'CLOSED');
}

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Tidy-tree layout for seat-shaped nodes.
 *
 * nodes: [{ id, is_lead?, is_ephemeral?, parent_seat_id?, status?, closed_at? }]
 * edges: accepted for API symmetry; the tree is taken from the node fields, because the edge
 *        list also carries worker->lead question/report edges and review edges (cycles).
 * opts:  { rootId?, sizeOf?(node) -> {w, h}, gapX?, gapY? }
 *
 * Tree: the root is opts.rootId, else the first is_lead node, else the first persistent node.
 * Every other persistent seat is a child of the root. A sub-agent is a child of parent_seat_id
 * (the root when it has none); when that parent is not in the node set it is an orphan.
 * A subtree is as wide as the larger of its node and its children; each level sits below the
 * tallest card of the level above; orphans get their own row below the deepest level.
 * Closed sub-agents are left out.
 *
 * Returns Map<id, {x, y, w, h}> (integers, root centred on x = 0, root top at y = 0).
 */
export function autoLayout(nodes, edges = [], opts = {}) {
  void edges;
  const gapX = positiveOr(opts.gapX, LAYOUT_GAP_X);
  const gapY = positiveOr(opts.gapY, LAYOUT_GAP_Y);
  const sizeOf = typeof opts.sizeOf === 'function' ? opts.sizeOf : () => null;

  const out = new Map();
  const byId = new Map();
  for (const n of nodes || []) {
    if (!n || n.id == null || isClosedSubagent(n) || byId.has(n.id)) continue;
    byId.set(n.id, n);
  }
  if (byId.size === 0) return out;
  const live = [...byId.values()];

  const root =
    (opts.rootId != null && byId.get(opts.rootId)) ||
    live.find((n) => n.is_lead) ||
    live.find((n) => !n.is_ephemeral) ||
    live[0];

  const size = new Map(
    live.map((n) => {
      const s = sizeOf(n) || {};
      return [n.id, { w: Math.round(positiveOr(s.w, NODE_W)), h: Math.round(positiveOr(s.h, NODE_H)) }];
    })
  );

  const children = new Map(live.map((n) => [n.id, []]));
  for (const n of live) {
    if (n === root) continue;
    let parentId = root.id;
    if (n.is_ephemeral && n.parent_seat_id != null && n.parent_seat_id !== '') {
      parentId = byId.has(n.parent_seat_id) && n.parent_seat_id !== n.id ? n.parent_seat_id : null;
    }
    if (parentId != null) children.get(parentId).push(n.id);
  }

  // Walk from the root; anything not reached (missing parent, parent cycle) is an orphan.
  const depthOf = new Map();
  const order = [];
  const stack = [[root.id, 0]];
  while (stack.length) {
    const [id, depth] = stack.pop();
    if (depthOf.has(id)) continue;
    depthOf.set(id, depth);
    order.push(id);
    const kids = children.get(id);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push([kids[i], depth + 1]);
  }

  const levelH = [];
  for (const id of order) {
    const d = depthOf.get(id);
    levelH[d] = Math.max(levelH[d] || 0, size.get(id).h);
  }
  const levelY = [0];
  for (let d = 1; d < levelH.length; d += 1) levelY[d] = levelY[d - 1] + levelH[d - 1] + gapY;

  // Subtree widths, children before parents (reverse pre-order).
  const span = new Map();
  const reached = (id) => depthOf.has(id);
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const id = order[i];
    const kids = children.get(id).filter(reached);
    const kidsW = kids.reduce((sum, k) => sum + span.get(k), 0) + Math.max(0, kids.length - 1) * gapX;
    span.set(id, Math.max(size.get(id).w, kidsW));
  }

  const place = (id, left) => {
    const s = size.get(id);
    const total = span.get(id);
    out.set(id, { x: Math.round(left + (total - s.w) / 2), y: levelY[depthOf.get(id)], w: s.w, h: s.h });
    const kids = children.get(id).filter(reached);
    const kidsW = kids.reduce((sum, k) => sum + span.get(k), 0) + Math.max(0, kids.length - 1) * gapX;
    let x = left + (total - kidsW) / 2;
    for (const k of kids) {
      place(k, x);
      x += span.get(k) + gapX;
    }
  };
  place(root.id, -span.get(root.id) / 2);

  const orphans = live.filter((n) => !depthOf.has(n.id));
  if (orphans.length > 0) {
    const last = levelH.length - 1;
    const y = levelY[last] + levelH[last] + gapY;
    const rowW =
      orphans.reduce((sum, n) => sum + size.get(n.id).w, 0) + (orphans.length - 1) * gapX;
    let x = -rowW / 2;
    for (const n of orphans) {
      const s = size.get(n.id);
      out.set(n.id, { x: Math.round(x), y, w: s.w, h: s.h });
      x += s.w + gapX;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Node cards
// ---------------------------------------------------------------------------

function isWaitingSeat(seat) {
  return seat.status === 'WAITING_MANAGER' || seat.status === 'WAITING_USER';
}

function statusToneClass(seat) {
  if (seat.status === 'RUNNING') return 'is-running';
  if (isWaitingSeat(seat)) return 'is-waiting';
  if (seat.status === 'ERROR') return 'is-error';
  return 'is-idle';
}

function nodeCardClass(seat, isLead, extra = '') {
  const cls = ['rig-gnode'];
  if (isLead) cls.push('is-lead');
  if (seat.is_ephemeral) cls.push('is-subagent');
  if (isWaitingSeat(seat)) cls.push('is-waiting');
  if (seat.status === 'CLOSED' || seat.closed_at) cls.push('is-closed');
  if (state.selectedSeatId === seat.id) cls.push('is-selected');
  if (extra) cls.push(extra);
  return cls.join(' ');
}

function nodeAriaLabel(seat) {
  return `${seat.name || seat.id} — ${getStatusMeta(seat.status).label}`;
}

function renderSeatCardInnerHtml(seat, { parentName = '', currentTask } = {}) {
  const isEphemeral = Boolean(seat.is_ephemeral);
  const st = getStatusMeta(seat.status);
  const cliKey = String(seat.cli || 'agy').toLowerCase();
  const taskText = currentTask?.title || seat.current_action || t('ready_waiting_task');
  const name = escapeHtml(seat.name || seat.id);

  const title = isEphemeral
    ? `<span class="rig-gnode-title"><span class="rig-gnode-name" title="${name}">${name}</span><span class="rig-gnode-sub">${escapeHtml(
        t('graph_subagent_of', { name: parentName })
      )}</span></span>`
    : `<span class="rig-gnode-name" title="${name}">${name}</span>`;
  const cliPill = isEphemeral
    ? ''
    : `<span class="rig-provider-badge rig-provider-${escapeHtml(cliKey)} rig-gnode-cli">${escapeHtml(cliKey)}</span>`;

  return `
    <div class="rig-gnode-head">
      <span class="rig-gnode-avatar" aria-hidden="true">${escapeHtml(getInitials(seat.name))}</span>
      ${title}
      ${cliPill}
    </div>
    <span class="rig-gnode-task" title="${escapeHtml(taskText)}">${escapeHtml(taskText)}</span>
    <span class="rig-gnode-status ${statusToneClass(seat)}"><span class="${st.dot} rig-gnode-dot" aria-hidden="true"></span><span>${escapeHtml(
      st.shortLabel
    )}</span></span>
  `;
}

function renderSeatNodeCard(seat, ctx) {
  return `
    <div
      data-node-id="${escapeHtml(seat.id)}"
      data-seat-id="${escapeHtml(seat.id)}"
      role="button"
      tabindex="0"
      aria-label="${escapeHtml(nodeAriaLabel(seat))}"
      class="${nodeCardClass(seat, ctx.isLead)}"
    >${renderSeatCardInnerHtml(seat, ctx)}</div>
  `;
}

export function patchSeatCardInPlace(seat, ctx) {
  if (typeof document === 'undefined') return false;
  const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(seat.id)}"]`);
  if (!el) return false;
  const dragging = el.classList.contains('is-dragging') ? 'is-dragging' : '';
  el.className = nodeCardClass(seat, ctx.isLead, dragging);
  el.setAttribute('aria-label', nodeAriaLabel(seat));
  el.innerHTML = renderSeatCardInnerHtml(seat, ctx);
  return true;
}

// ---------------------------------------------------------------------------
// Roster, positions, viewport
// ---------------------------------------------------------------------------

function getGraphCanvas() {
  return document.getElementById('viewGraphCanvas');
}

function measureGraphNode(nodeId) {
  const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(nodeId)}"]`);
  return { w: el?.offsetWidth || NODE_W, h: el?.offsetHeight || NODE_H };
}

function getGraphLead() {
  const seats = state.teamData?.team?.seats || [];
  return seats.find((s) => s.is_lead) || seats[0] || null;
}

// Lead, persistent workers, live sub-agents (closed sub-agents filtered out), in render order.
function getGraphRoster() {
  const seats = state.teamData?.team?.seats || [];
  const lead = getGraphLead();
  if (!lead) return { lead: null, workers: [], subagents: [] };
  return {
    lead,
    workers: seats.filter((s) => s.id !== lead.id && !s.is_ephemeral),
    subagents: seats.filter((s) => s.id !== lead.id && s.is_ephemeral && !isClosedSubagent(s)),
  };
}

function getGraphNodeIds() {
  const { lead, workers, subagents } = getGraphRoster();
  if (!lead) return [];
  return [lead.id, ...workers.map((s) => s.id), ...subagents.map((s) => s.id)];
}

function autoLayoutNodes(onlyMissing = false) {
  const { lead, workers, subagents } = getGraphRoster();
  if (!lead) return;
  const rects = autoLayout([lead, ...workers, ...subagents], state.graphEdges, {
    rootId: lead.id,
    sizeOf: (n) => measureGraphNode(n.id),
  });
  const pos = state.nodePositions;
  for (const [id, r] of rects) {
    if (!onlyMissing || !pos[id]) pos[id] = { x: r.x, y: r.y };
  }
}

function applyNodePositions() {
  document.querySelectorAll('#graphNodesLayer [data-node-id]').forEach((el) => {
    const p = state.nodePositions[el.dataset.nodeId];
    if (!p) return;
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
  });
}

function applyGraphViewport() {
  const viewport = document.getElementById('graphViewport');
  if (!viewport) return;
  const { panX, panY, zoom } = state.graphView;
  viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  const label = document.getElementById('graphZoomLabel');
  if (label) label.textContent = `${Math.round(zoom * 100)}%`;
}

function getGraphBounds() {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  getGraphNodeIds().forEach((id) => {
    const p = state.nodePositions[id];
    if (!p) return;
    const s = measureGraphNode(id);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + s.w);
    maxY = Math.max(maxY, p.y + s.h);
  });
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

export function fitGraphToViewport() {
  const canvas = getGraphCanvas();
  const bounds = getGraphBounds();
  if (!canvas || !bounds) return;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (!cw || !ch) {
    state.graphNeedsFit = true;
    return;
  }
  const PAD = 40;
  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const zoom = Math.min(
    1,
    Math.max(GRAPH_ZOOM_MIN, Math.min((cw - PAD * 2) / bw, (ch - PAD * 2) / bh))
  );
  state.graphView = {
    zoom,
    panX: (cw - bw * zoom) / 2 - bounds.minX * zoom,
    panY: (ch - bh * zoom) / 2 - bounds.minY * zoom,
  };
  state.graphNeedsFit = false;
  applyGraphViewport();
}

function zoomGraphAt(nextZoom, cx, cy) {
  const { panX, panY, zoom } = state.graphView;
  const z = Math.min(GRAPH_ZOOM_MAX, Math.max(GRAPH_ZOOM_MIN, nextZoom));
  const worldX = (cx - panX) / zoom;
  const worldY = (cy - panY) / zoom;
  state.graphView = { zoom: z, panX: cx - worldX * z, panY: cy - worldY * z };
  applyGraphViewport();
}

function zoomGraphByStep(factor) {
  const canvas = getGraphCanvas();
  if (!canvas) return;
  zoomGraphAt(state.graphView.zoom * factor, canvas.clientWidth / 2, canvas.clientHeight / 2);
}

export function resetGraphLayout() {
  state.nodePositions = {};
  if (state.graphTeamId) state.nodePositionsByTeam[state.graphTeamId] = state.nodePositions;
  autoLayoutNodes(false);
  applyNodePositions();
  updateGraphEdges();
  fitGraphToViewport();
}

// ---------------------------------------------------------------------------
// Edges
// ---------------------------------------------------------------------------

export function updateGraphEdges() {
  if (typeof document === 'undefined') return;
  const svg = document.getElementById('graphEdgesSvg');
  if (!svg) return;
  const pos = state.nodePositions;
  const box = (id) => {
    const p = pos[id];
    if (!p) return null;
    const s = measureGraphNode(id);
    return { x: p.x, y: p.y, w: s.w, h: s.h, cx: p.x + s.w / 2, cy: p.y + s.h / 2 };
  };

  const palette = EDGE_TONES[state.theme] || EDGE_TONES.light;
  const paths = [];
  const dots = [];
  const labels = [];
  (state.graphEdges || []).forEach((edge) => {
    const tone = palette[edge.tone] || palette.neutral;
    const a = box(edge.from);
    const b = box(edge.to);
    if (!a || !b) return;

    let d;
    let mid;
    let end;
    if (edge.kind === 'review') {
      const x1 = a.cx;
      const y1 = a.y + a.h;
      const x2 = b.cx;
      const y2 = b.y + b.h;
      const dip = Math.max(y1, y2) + 52 + Math.abs(x2 - x1) * 0.06;
      d = `M ${x1} ${y1} C ${x1} ${dip}, ${x2} ${dip}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: dip - 14 };
      end = { x: x2, y: y2 };
    } else {
      const below = b.cy >= a.cy;
      const off = edge.offset || 0;
      const x1 = a.cx + off;
      const y1 = below ? a.y + a.h : a.y;
      const x2 = b.cx + off;
      const y2 = below ? b.y : b.y + b.h;
      const bend = Math.max(24, Math.abs(y2 - y1) * 0.5) * (below ? 1 : -1);
      d = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
      end = { x: x2, y: y2 };
    }

    paths.push(
      `<path d="${d}" fill="none" stroke="${tone.stroke}" stroke-width="${edge.width || EDGE_WIDTH}"${
        edge.dashed ? ' stroke-dasharray="5 4"' : ''
      } />`
    );
    if (edge.dot) dots.push(`<circle cx="${end.x}" cy="${end.y}" r="3" fill="${tone.stroke}" />`);

    if (edge.label) {
      const w = Math.max(56, [...edge.label].length * 6.6 + 16);
      const x = mid.x + 8;
      labels.push(`
        <rect x="${x}" y="${mid.y - 10}" width="${w}" height="19" rx="6" fill="${tone.soft || palette.pill}" />
        <text x="${x + w / 2}" y="${mid.y + 3.5}" text-anchor="middle" fill="${tone.text || palette.defaultText}" font-size="11" font-weight="700" font-family="Inter, Segoe UI, system-ui, sans-serif">${escapeHtml(
          edge.label
        )}</text>
      `);
    }
  });

  svg.innerHTML = paths.join('') + dots.join('') + labels.join('');
}

let edgeFramePending = false;
function scheduleGraphEdgeUpdate() {
  if (typeof requestAnimationFrame !== 'function') {
    updateGraphEdges();
    return;
  }
  if (edgeFramePending) return;
  edgeFramePending = true;
  requestAnimationFrame(() => {
    edgeFramePending = false;
    updateGraphEdges();
  });
}

/**
 * Edge shapes (all static, width 1.6, no animation class):
 *   lead -> worker      { from, to, kind: 'assign',   tone: 'indigo',  dashed: false, width, offset }
 *   worker -> lead (?)  { from, to, kind: 'question', tone: 'amber',   dashed: true,  dot: true, width, offset, label }
 *   worker -> lead (ok) { from, to, kind: 'report',   tone: 'emerald', dashed: true,  dot: true, width, offset }
 *   parent -> sub-agent { from, to, kind: 'subagent', tone: 'sky',     dashed: false, width }
 *   review flow         { from, to, kind: 'review',   tone: 'purple',  dashed: false, width }
 * Closed sub-agents get no edges. `pendingUserQuestions` is kept for signature compatibility.
 */
export function buildGraphEdges(
  lead,
  workers,
  tasks,
  questions,
  pendingUserQuestions,
  extraSubagents = []
) {
  void pendingUserQuestions;
  const allSeats = [...(workers || []), ...(extraSubagents || [])];
  const persistentWorkers = (workers || []).filter((w) => !w.is_ephemeral);
  const closedIds = new Set(allSeats.filter(isClosedSubagent).map((s) => s.id));
  const seenSubs = new Set();
  const subagents = allSeats.filter((s) => {
    if (!s.is_ephemeral || closedIds.has(s.id) || seenSubs.has(s.id)) return false;
    seenSubs.add(s.id);
    return true;
  });

  const edges = [];
  persistentWorkers.forEach((w) => {
    const workerTasks = (tasks || []).filter((tk) => tk.assigned_seat_id === w.id);
    const activeTask = workerTasks.find(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    );
    const completedTask = workerTasks.find((tk) => tk.status === 'COMPLETED');
    const openWorkerQ = (questions || []).find(
      (q) => q.from_seat_id === w.id && q.status !== 'ANSWERED' && q.status !== 'CANCELLED'
    );

    let back = null;
    if (w.status === 'WAITING_MANAGER' || openWorkerQ) {
      back = {
        from: w.id,
        to: lead.id,
        kind: 'question',
        tone: 'amber',
        dashed: true,
        dot: true,
        width: EDGE_WIDTH,
        offset: EDGE_PAIR_OFFSET,
        label: t('edge_asking'),
      };
    } else if (w.status !== 'RUNNING' && !activeTask && completedTask) {
      back = {
        from: w.id,
        to: lead.id,
        kind: 'report',
        tone: 'emerald',
        dashed: true,
        dot: true,
        width: EDGE_WIDTH,
        offset: EDGE_PAIR_OFFSET,
      };
    }
    edges.push({
      from: lead.id,
      to: w.id,
      kind: 'assign',
      tone: 'indigo',
      dashed: false,
      width: EDGE_WIDTH,
      offset: back ? -EDGE_PAIR_OFFSET : 0,
    });
    if (back) edges.push(back);
  });

  subagents.forEach((sub) => {
    edges.push({
      from: sub.parent_seat_id || lead.id,
      to: sub.id,
      kind: 'subagent',
      tone: 'sky',
      dashed: false,
      width: EDGE_WIDTH,
    });
  });

  const taskMap = new Map((tasks || []).map((tk) => [tk.id, tk]));
  const seenPairs = new Set();
  for (const tk of tasks || []) {
    if (!tk.review_of_task_id) continue;
    const orig = taskMap.get(tk.review_of_task_id);
    if (!orig || !orig.assigned_seat_id || orig.assigned_seat_id === tk.assigned_seat_id) continue;
    if (closedIds.has(orig.assigned_seat_id) || closedIds.has(tk.assigned_seat_id)) continue;
    const pairKey = `${orig.assigned_seat_id}->${tk.assigned_seat_id}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    edges.push({
      from: orig.assigned_seat_id,
      to: tk.assigned_seat_id,
      kind: 'review',
      tone: 'purple',
      dashed: false,
      width: EDGE_WIDTH,
    });
  }

  return edges;
}

// ---------------------------------------------------------------------------
// Handlers registered by main.js
// ---------------------------------------------------------------------------

let emptyActionHandlers = {
  onOpenTeamsStudio: () => {},
  onNewTeam: () => {},
  onNewProject: () => {},
};
export function setGraphEmptyActionHandlers(handlers = {}) {
  emptyActionHandlers = { ...emptyActionHandlers, ...handlers };
}

function renderEmptyGraphOverlay() {
  const emptyHint = document.getElementById('graphEmptyHint');
  const titleEl = document.getElementById('graphEmptyTitle');
  const descEl = document.getElementById('graphEmptyDesc');
  const actionsEl = document.getElementById('graphEmptyActions');
  if (!emptyHint) return;

  const activeProj = getActiveProjectObj();
  if (!activeProj && state.savedProjects.length === 0) {
    if (titleEl) titleEl.textContent = t('graph_no_project_title');
    if (descEl) descEl.textContent = t('graph_no_project_desc');
    if (actionsEl) {
      actionsEl.innerHTML = `<button type="button" id="btnGraphEmptyNewProj" class="rig-btn rig-btn-sm rig-btn-primary">${escapeHtml(
        t('btn_new_project')
      )}</button>`;
      document.getElementById('btnGraphEmptyNewProj')?.addEventListener('click', emptyActionHandlers.onNewProject);
    }
  } else {
    if (titleEl) titleEl.textContent = t('graph_unassigned_title');
    if (descEl) descEl.textContent = t('graph_unassigned_desc');
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button type="button" id="btnGraphEmptyStudio" class="rig-btn rig-btn-sm rig-btn-primary">${escapeHtml(
          t('btn_open_teams_studio')
        )}</button>
        <button type="button" id="btnGraphEmptyNewTeam" class="rig-btn rig-btn-sm rig-btn-soft">${escapeHtml(
          t('btn_create_team_now')
        )}</button>
      `;
      document.getElementById('btnGraphEmptyStudio')?.addEventListener('click', emptyActionHandlers.onOpenTeamsStudio);
      document.getElementById('btnGraphEmptyNewTeam')?.addEventListener('click', emptyActionHandlers.onNewTeam);
    }
  }
  emptyHint.classList.remove('hidden');
}

function refreshGraphSelection() {
  document.querySelectorAll('#graphNodesLayer [data-seat-id]').forEach((el) => {
    el.classList.toggle('is-selected', el.dataset.seatId === state.selectedSeatId);
  });
}

function selectGraphSeat(seatId) {
  if (!seatId) return;
  state.selectedSeatId = seatId;
  refreshGraphSelection();
  openInspector(seatId);
}

export function renderNodeGraph() {
  const layer = document.getElementById('graphNodesLayer');
  if (!layer) return;
  const emptyHint = document.getElementById('graphEmptyHint');

  if (!state.teamData) {
    layer.innerHTML = '';
    state.graphEdges = [];
    state.graphTeamId = null;
    updateGraphEdges();
    renderEmptyGraphOverlay();
    return;
  }

  const { team, tasks, questions } = state.teamData;
  const seats = team.seats || [];
  const seatMap = new Map(seats.map((s) => [s.id, s]));
  const { lead, workers, subagents } = getGraphRoster();

  if (state.graphTeamId !== team.id) {
    state.graphTeamId = team.id;
    state.nodePositions =
      state.nodePositionsByTeam[team.id] || (state.nodePositionsByTeam[team.id] = {});
    state.graphNeedsFit = true;
  }

  if (!lead) {
    layer.innerHTML = '';
    state.graphEdges = [];
    updateGraphEdges();
    renderEmptyGraphOverlay();
    return;
  }
  emptyHint?.classList.add('hidden');

  const pendingUserQuestions = (questions || []).filter((q) => q.status === 'ESCALATED_TO_USER');
  const shortName = (seat) => String(seat.name || seat.id).split('(')[0].trim();
  const parentNameOf = (seat) => {
    const p = seat.parent_seat_id ? seatMap.get(seat.parent_seat_id) : null;
    return shortName(p || lead);
  };
  const currentTaskOf = (seatId) => {
    const seatTasks = (tasks || []).filter((tk) => tk.assigned_seat_id === seatId);
    return (
      seatTasks.find((tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER') ||
      seatTasks[0]
    );
  };
  const ctxOf = (seat) => ({
    isLead: seat.id === lead.id,
    parentName: seat.is_ephemeral ? parentNameOf(seat) : '',
    currentTask: currentTaskOf(seat.id),
  });
  const roster = [lead, ...workers, ...subagents];

  const nextNodeIds = roster.map((s) => s.id);
  const existingIds = [...layer.querySelectorAll('[data-node-id]')].map((el) => el.dataset.nodeId);
  const sameRoster =
    existingIds.length === nextNodeIds.length &&
    existingIds.every((id, idx) => id === nextNodeIds[idx]);

  if (sameRoster) {
    for (const seat of roster) patchSeatCardInPlace(seat, ctxOf(seat));
  } else {
    layer.innerHTML = roster.map((seat) => renderSeatNodeCard(seat, ctxOf(seat))).join('');
  }

  state.graphEdges = buildGraphEdges(
    lead,
    workers,
    tasks,
    questions,
    pendingUserQuestions,
    subagents
  );

  const hasAllPositions = nextNodeIds.every((id) => state.nodePositions[id]);
  if (!hasAllPositions) autoLayoutNodes(Object.keys(state.nodePositions).length > 0);
  applyNodePositions();
  updateGraphEdges();
  if (state.graphNeedsFit) fitGraphToViewport();
  else applyGraphViewport();
}

export function bindGraphCanvasEvents() {
  const canvas = getGraphCanvas();
  if (!canvas) return;

  const layer = document.getElementById('graphNodesLayer');
  layer?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-seat-id]');
    if (!card || state.graphSuppressClick) return;
    selectGraphSeat(card.dataset.seatId);
  });
  layer?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[data-seat-id]');
    if (!card || card !== e.target) return;
    e.preventDefault();
    selectGraphSeat(card.dataset.seatId);
  });

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0015);
      zoomGraphAt(state.graphView.zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('#graphControls, #graphStatusStrip, #graphEmptyHint, button, input, select, textarea')) return;

    const nodeEl = e.target.closest('[data-node-id]');
    if (nodeEl) {
      const p = state.nodePositions[nodeEl.dataset.nodeId];
      if (!p) return;
      state.graphDrag = {
        mode: 'node',
        nodeId: nodeEl.dataset.nodeId,
        startX: e.clientX,
        startY: e.clientY,
        originX: p.x,
        originY: p.y,
        moved: false,
      };
    } else {
      state.graphDrag = {
        mode: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        originX: state.graphView.panX,
        originY: state.graphView.panY,
        moved: false,
      };
    }
    canvas.classList.add('cursor-grabbing');
  });

  window.addEventListener('pointermove', (e) => {
    const drag = state.graphDrag;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;

    if (drag.mode === 'pan') {
      state.graphView.panX = drag.originX + dx;
      state.graphView.panY = drag.originY + dy;
      applyGraphViewport();
      return;
    }

    const zoom = state.graphView.zoom;
    const next = {
      x: Math.round(drag.originX + dx / zoom),
      y: Math.round(drag.originY + dy / zoom),
    };
    state.nodePositions[drag.nodeId] = next;
    const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(drag.nodeId)}"]`);
    if (el) {
      el.style.left = `${next.x}px`;
      el.style.top = `${next.y}px`;
      el.classList.add('is-dragging');
    }
    scheduleGraphEdgeUpdate();
  });

  const endDrag = () => {
    const drag = state.graphDrag;
    if (!drag) return;
    state.graphDrag = null;
    canvas.classList.remove('cursor-grabbing');
    document
      .querySelectorAll('#graphNodesLayer .is-dragging')
      .forEach((el) => el.classList.remove('is-dragging'));
    if (drag.moved) {
      if (drag.mode === 'node') updateGraphEdges();
      state.graphSuppressClick = true;
      setTimeout(() => {
        state.graphSuppressClick = false;
      }, 0);
    }
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  document.getElementById('btnGraphZoomIn')?.addEventListener('click', () => zoomGraphByStep(1.2));
  document.getElementById('btnGraphZoomOut')?.addEventListener('click', () => zoomGraphByStep(1 / 1.2));
  document.getElementById('graphZoomLabel')?.addEventListener('click', () => zoomGraphByStep(1 / state.graphView.zoom));
  document.getElementById('btnGraphFit')?.addEventListener('click', () => fitGraphToViewport());
  document.getElementById('btnGraphResetLayout')?.addEventListener('click', () => resetGraphLayout());
}
