import {
  state,
  CLI_META,
  DEFAULT_MODELS,
  getStatusMeta,
  getPhaseMeta,
  escapeHtml,
  getRoleIcon,
  getActiveProjectObj,
} from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

const GRAPH_ZOOM_MIN = 0.35;
const GRAPH_ZOOM_MAX = 1.8;
const GRAPH_GRID_SIZE = 22;
const USER_NODE_ID = 'user-node';
const NODE_DEFAULT_SIZE = {
  user: { w: 290, h: 76 },
  lead: { w: 336, h: 244 },
  worker: { w: 316, h: 244 },
  subagent: { w: 276, h: 214 },
};

const NEON_BORDER = {
  IDLE: 'border-slate-500/35',
  RUNNING: 'border-indigo-500 shadow-[0_0_24px_-6px_rgba(99,102,241,0.55)]',
  WAITING_MANAGER: 'border-amber-500 shadow-[0_0_24px_-6px_rgba(245,158,11,0.5)]',
  WAITING_USER: 'border-rose-500 shadow-[0_0_24px_-6px_rgba(244,63,94,0.5)]',
  ERROR: 'border-rose-600 shadow-[0_0_24px_-6px_rgba(244,63,94,0.55)]',
  CLOSED: 'border-slate-500/30',
};

const EDGE_TONES = {
  dark: {
    pill: '#161922',
    defaultText: '#f3f4f6',
    neutral: { stroke: '#475569', text: '#cbd5e1' },
    muted: { stroke: '#334155', text: '#cbd5e1' },
    indigo: { stroke: '#818cf8', text: '#c7d2fe' },
    amber: { stroke: '#f59e0b', text: '#fde68a' },
    sky: { stroke: '#22d3ee', text: '#a5f3fc' },
    emerald: { stroke: '#10b981', text: '#a7f3d0' },
    purple: { stroke: '#a855f7', text: '#e9d5ff' },
  },
  light: {
    pill: '#ffffff',
    defaultText: '#0f172a',
    neutral: { stroke: '#94a3b8', text: '#334155' },
    muted: { stroke: '#cbd5e1', text: '#334155' },
    indigo: { stroke: '#4f46e5', text: '#3730a3' },
    amber: { stroke: '#d97706', text: '#92400e' },
    sky: { stroke: '#0284c7', text: '#075985' },
    emerald: { stroke: '#059669', text: '#065f46' },
    purple: { stroke: '#9333ea', text: '#6b21a8' },
  },
};

function renderStageBar(sub) {
  const stepNames = [t('phase_TASK'), t('phase_THOUGHT'), t('phase_TOOL'), t('phase_REPORT')];
  return `
    <div class="mt-2.5 grid grid-cols-4 gap-1">
      ${stepNames
        .map((name, idx) => {
          const n = idx + 1;
          const reached = n <= sub.step;
          const isCurrent = n === sub.step && !sub.done;
          const bar = reached
            ? sub.done
              ? 'bg-emerald-500'
              : isCurrent
              ? 'bg-blue-500 animate-pulse'
              : 'bg-blue-500/70'
            : 'bg-slate-400/25';
          const textCls = reached ? 'rig-text-primary font-semibold' : 'rig-text-muted';
          return `
            <div class="flex flex-col gap-1">
              <span class="h-1 rounded-full ${bar}"></span>
              <span class="text-[10px] text-center ${textCls}">${escapeHtml(name)}</span>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function getCardBorderClass(seat, isLead, isSelected) {
  if (isSelected) {
    return isLead
      ? 'border-amber-400 ring-2 ring-amber-400/35'
      : 'border-blue-500 ring-2 ring-blue-500/35';
  }
  if (isLead && seat.status === 'IDLE') {
    return 'border-amber-500/65 shadow-[0_0_24px_-8px_rgba(245,158,11,0.38)]';
  }
  return NEON_BORDER[seat.status] || NEON_BORDER.IDLE;
}

function canStopSeat(seat) {
  return ['RUNNING', 'WAITING_MANAGER', 'WAITING_USER'].includes(seat?.status);
}

function renderNodeActionsHtml(seat) {
  const stopBtn = canStopSeat(seat)
    ? `<button type="button" data-stop-seat="${escapeHtml(
        seat.id
      )}" class="btn-stop-node rig-btn rig-btn-xs rig-btn-danger">
        <svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>
        <span>${escapeHtml(t('btn_stop_agent'))}</span>
      </button>`
    : '';
  return `
    ${stopBtn}
    <button type="button" data-inspect-seat="${escapeHtml(
      seat.id
    )}" class="btn-open-inspector rig-btn rig-btn-xs">
      ${icon('eye', 'w-3 h-3')}
      <span>${escapeHtml(t('btn_inspect'))}</span>
    </button>
  `;
}

function renderSeatCardInnerHtml(
  seat,
  { isLead, isEphemeral = false, leadName, parentName = '', currentTask, workerCount = 0, pendingCount = 0 }
) {
  const cli = CLI_META[seat.cli] || CLI_META.agy;
  const st = getStatusMeta(seat.status);
  const sub = getPhaseMeta(seat);
  const modelName = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  const gitCount = (seat.git_changes || []).length;

  return `
    <div class="flex items-start justify-between gap-2">
      <div class="flex items-center gap-2.5 min-w-0">
        <div class="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style="background-color: ${
          isLead ? 'var(--warn-soft)' : isEphemeral ? 'var(--accent-soft)' : 'var(--bg-surface-2)'
        }; border: 1px solid ${
          isLead ? 'var(--warn-border)' : isEphemeral ? 'var(--accent-border)' : 'var(--border-default)'
        }; color: ${
          isLead ? 'var(--warn-text)' : isEphemeral ? 'var(--accent-text)' : 'var(--text-secondary)'
        }">
          ${getRoleIcon(seat.role, isLead, 'w-4 h-4')}
        </div>
        <div class="min-w-0">
          ${
            isLead
              ? `<div class="text-[10px] font-bold uppercase tracking-wider" style="color: var(--warn-text)">${escapeHtml(
                  t('lead_badge')
                )}</div>`
              : isEphemeral
              ? `<div class="text-[10px] font-bold uppercase tracking-wider" style="color: var(--accent-text)">${escapeHtml(
                  t('subagent_badge')
                )}</div>`
              : ''
          }
          <div class="text-[13px] font-semibold rig-text-primary truncate" title="${escapeHtml(seat.name)}">${escapeHtml(
    seat.name
  )}</div>
          <div class="text-[11px] rig-text-muted truncate" title="${escapeHtml(seat.role)}">${escapeHtml(
    seat.role
  )}</div>
        </div>
      </div>
      <span data-slot="status-badge" class="${st.badge} shrink-0">
        <span class="w-1.5 h-1.5 rounded-full ${st.dot}"></span>
        <span>${escapeHtml(st.shortLabel)}</span>
      </span>
    </div>

    <div data-slot="cli-row" class="mt-2.5 flex flex-wrap items-center gap-1.5">
      <span class="${cli.badgeClass}">${escapeHtml(cli.shortLabel)}</span>
      <span class="rig-pill font-mono">${escapeHtml(modelName)}</span>
      ${
        gitCount > 0
          ? `<span class="rig-pill rig-pill-warn">${escapeHtml(
              t('files_changed_badge', { count: gitCount })
            )}</span>`
          : ''
      }
    </div>

    <div class="mt-2.5 rig-surface-alt rounded-lg px-2.5 py-2 space-y-1.5">
      <div data-slot="sub-row" class="flex items-center justify-between gap-2 text-[11px]">
        <span class="font-semibold inline-flex items-center gap-1 ${sub.tone}">${sub.iconHtml}<span>${escapeHtml(
    sub.label
  )}</span></span>
        ${
          isLead
            ? `<span class="rig-text-secondary font-medium">${workerCount} workers${
                pendingCount > 0 ? ` • ${pendingCount} pending` : ''
              }</span>`
            : isEphemeral
            ? `<span class="rig-text-muted truncate max-w-[130px]">↳ ${escapeHtml(
                parentName || leadName
              )}</span>`
            : `<span class="rig-text-muted truncate max-w-[130px]">→ ${escapeHtml(leadName)}</span>`
        }
      </div>
      <div data-slot="action-line" class="text-[11px] font-mono rig-text-secondary truncate" title="${escapeHtml(
        seat.current_action || t('ready_idle')
      )}">▸ ${escapeHtml(seat.current_action || t('ready_idle'))}</div>
      <div data-slot="task-line" class="text-[11px] rig-text-primary truncate" title="${escapeHtml(
        currentTask ? currentTask.title : t('ready_waiting_task')
      )}">${escapeHtml(currentTask ? currentTask.title : t('ready_waiting_task'))}</div>
      <div data-slot="stage-bar">${renderStageBar(sub)}</div>
    </div>

    <div data-slot="node-actions" class="mt-2.5 flex items-center justify-end gap-1.5">
      ${renderNodeActionsHtml(seat)}
    </div>
  `;
}

function renderSeatNodeCard(seat, ctx) {
  const isLead = ctx.isLead;
  const isEphemeral = Boolean(seat.is_ephemeral);
  const isClosed = seat.status === 'CLOSED' || Boolean(seat.closed_at);
  const isSelected = state.selectedSeatId === seat.id;
  const width = isLead
    ? NODE_DEFAULT_SIZE.lead.w
    : isEphemeral
      ? NODE_DEFAULT_SIZE.subagent.w
      : NODE_DEFAULT_SIZE.worker.w;
  const border = getCardBorderClass(seat, isLead, isSelected);

  return `
    <div
      data-node-id="${escapeHtml(seat.id)}"
      data-seat-id="${escapeHtml(seat.id)}"
      style="width:${width}px"
      class="graph-node-card rig-node-card absolute cursor-grab p-3.5 transition-[border-color,box-shadow] ${border} ${
        seat.status === 'RUNNING' ? 'node-running' : ''
      } ${isEphemeral ? 'rig-node-ephemeral' : ''} ${isClosed ? 'rig-node-closed' : ''}"
    >
      ${renderSeatCardInnerHtml(seat, ctx)}
    </div>
  `;
}

function renderUserNodeInner(pendingCount) {
  return `
    <div class="w-9 h-9 rounded-lg flex items-center justify-center shrink-0" style="background-color: var(--accent-soft); color: var(--accent-text)">
      ${icon('users', 'w-4 h-4')}
    </div>
    <div class="min-w-0 flex-1">
      <div class="text-[13px] font-semibold rig-text-primary">${escapeHtml(t('user_node_title'))}</div>
      <div class="text-[11px] rig-text-muted">${escapeHtml(t('user_node_sub'))}</div>
    </div>
    ${
      pendingCount > 0
        ? `<span class="rig-pill rig-pill-warn font-bold animate-bounce shrink-0">${pendingCount}</span>`
        : ''
    }
  `;
}

function renderUserNodeCard(pendingCount) {
  return `
    <div
      data-node-id="${USER_NODE_ID}"
      style="width:${NODE_DEFAULT_SIZE.user.w}px"
      class="graph-node-card rig-node-user rounded-xl absolute cursor-grab px-3.5 py-2.5 flex items-center gap-3 shadow-md ${
        pendingCount > 0 ? '!border-amber-500' : ''
      }"
    >
      ${renderUserNodeInner(pendingCount)}
    </div>
  `;
}

export function patchSeatCardInPlace(seat, ctx) {
  const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(seat.id)}"]`);
  if (!el) return false;
  const isEphemeral = Boolean(seat.is_ephemeral);
  const isClosed = seat.status === 'CLOSED' || Boolean(seat.closed_at);
  const width = ctx.isLead
    ? NODE_DEFAULT_SIZE.lead.w
    : isEphemeral
      ? NODE_DEFAULT_SIZE.subagent.w
      : NODE_DEFAULT_SIZE.worker.w;
  const isSelected = state.selectedSeatId === seat.id;
  const border = getCardBorderClass(seat, ctx.isLead, isSelected);
  const draggingCls = el.classList.contains('z-10') ? ' z-10' : '';
  el.className = `graph-node-card rig-node-card absolute cursor-grab p-3.5 transition-[border-color,box-shadow] ${border} ${
    seat.status === 'RUNNING' ? 'node-running' : ''
  } ${isEphemeral ? 'rig-node-ephemeral' : ''} ${isClosed ? 'rig-node-closed' : ''}${draggingCls}`;
  el.style.width = `${width}px`;

  const st = getStatusMeta(seat.status);
  const badgeEl = el.querySelector('[data-slot="status-badge"]');
  if (badgeEl) {
    badgeEl.className = `${st.badge} shrink-0`;
    badgeEl.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${st.dot}"></span><span>${escapeHtml(
      st.shortLabel
    )}</span>`;
  }

  const cli = CLI_META[seat.cli] || CLI_META.agy;
  const modelName = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  const gitCount = (seat.git_changes || []).length;
  const cliRow = el.querySelector('[data-slot="cli-row"]');
  if (cliRow) {
    cliRow.innerHTML = `
      <span class="${cli.badgeClass}">${escapeHtml(cli.shortLabel)}</span>
      <span class="rig-pill font-mono">${escapeHtml(modelName)}</span>
      ${
        gitCount > 0
          ? `<span class="rig-pill rig-pill-warn">${escapeHtml(
              t('files_changed_badge', { count: gitCount })
            )}</span>`
          : ''
      }
    `;
  }

  const sub = getPhaseMeta(seat);
  const subRow = el.querySelector('[data-slot="sub-row"]');
  if (subRow) {
    subRow.innerHTML = `
      <span class="font-semibold inline-flex items-center gap-1 ${sub.tone}">${sub.iconHtml}<span>${escapeHtml(
      sub.label
    )}</span></span>
      ${
        ctx.isLead
          ? `<span class="rig-text-secondary font-medium">${ctx.workerCount} workers${
              ctx.pendingCount > 0 ? ` • ${ctx.pendingCount} pending` : ''
            }</span>`
          : isEphemeral
          ? `<span class="rig-text-muted truncate max-w-[130px]">↳ ${escapeHtml(
              ctx.parentName || ctx.leadName
            )}</span>`
          : `<span class="rig-text-muted truncate max-w-[130px]">→ ${escapeHtml(ctx.leadName)}</span>`
      }
    `;
  }

  const actionEl = el.querySelector('[data-slot="action-line"]');
  if (actionEl) {
    const act = seat.current_action || t('ready_idle');
    actionEl.title = act;
    actionEl.textContent = `▸ ${act}`;
  }

  const taskEl = el.querySelector('[data-slot="task-line"]');
  if (taskEl) {
    const tTitle = ctx.currentTask ? ctx.currentTask.title : t('ready_waiting_task');
    taskEl.title = tTitle;
    taskEl.textContent = tTitle;
  }

  const stageEl = el.querySelector('[data-slot="stage-bar"]');
  if (stageEl) {
    stageEl.innerHTML = renderStageBar(sub);
  }
  const actionsSlot = el.querySelector('[data-slot="node-actions"]');
  if (actionsSlot) {
    actionsSlot.innerHTML = renderNodeActionsHtml(seat);
  }
  return true;
}

function getGraphCanvas() {
  return document.getElementById('viewGraphCanvas');
}

function measureGraphNode(nodeId, fallback) {
  const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(nodeId)}"]`);
  const w = el?.offsetWidth || fallback.w;
  const h = el?.offsetHeight || fallback.h;
  return { w, h };
}

function getGraphLead() {
  const seats = state.teamData?.team?.seats || [];
  return seats.find((s) => s.is_lead) || seats[0] || null;
}

function graphNodeKind(nodeId) {
  if (nodeId === USER_NODE_ID) return 'user';
  const seats = state.teamData?.team?.seats || [];
  const seat = seats.find((s) => s.id === nodeId);
  if (seat?.is_ephemeral) return 'subagent';
  const lead = getGraphLead();
  return lead && lead.id === nodeId ? 'lead' : 'worker';
}

function getGraphNodeIds() {
  const seats = state.teamData?.team?.seats || [];
  const lead = getGraphLead();
  if (!lead) return [];
  const workers = seats.filter((s) => s.id !== lead.id && !s.is_ephemeral);
  const subagents = seats.filter((s) => s.is_ephemeral);
  return [USER_NODE_ID, lead.id, ...workers.map((s) => s.id), ...subagents.map((s) => s.id)];
}

function autoLayoutNodes(onlyMissing = false) {
  const seats = state.teamData?.team?.seats || [];
  const lead = getGraphLead();
  if (!lead) return;
  const workers = seats.filter((s) => s.id !== lead.id && !s.is_ephemeral);
  const subagents = seats.filter((s) => s.is_ephemeral);
  const pos = state.nodePositions;
  const place = (id, x, y) => {
    if (!onlyMissing || !pos[id]) pos[id] = { x: Math.round(x), y: Math.round(y) };
  };

  const userSize = measureGraphNode(USER_NODE_ID, NODE_DEFAULT_SIZE.user);
  const leadSize = measureGraphNode(lead.id, NODE_DEFAULT_SIZE.lead);
  const workerSizes = workers.map((w) => measureGraphNode(w.id, NODE_DEFAULT_SIZE.worker));
  const workerW = Math.max(NODE_DEFAULT_SIZE.worker.w, ...workerSizes.map((s) => s.w));
  const workerH = Math.max(NODE_DEFAULT_SIZE.worker.h, ...workerSizes.map((s) => s.h));

  const GAP_X = 64;
  const LEVEL_GAP = 110;
  const WORKER_GAP = 160;
  const ROW_GAP = 76;
  const SUB_GAP_X = 34;
  const SUB_GAP_Y = 92;
  const perRow = 5;

  place(USER_NODE_ID, -userSize.w / 2, 0);
  const leadY = userSize.h + LEVEL_GAP;
  place(lead.id, -leadSize.w / 2, leadY);
  const workersY = leadY + leadSize.h + WORKER_GAP;

  workers.forEach((w, idx) => {
    const row = Math.floor(idx / perRow);
    const rowCount = Math.min(perRow, workers.length - row * perRow);
    const col = idx - row * perRow;
    const rowWidth = rowCount * workerW + (rowCount - 1) * GAP_X;
    place(w.id, -rowWidth / 2 + col * (workerW + GAP_X), workersY + row * (workerH + ROW_GAP));
  });

  // Recursively position ephemeral sub-agents under their supervising parent seat
  const placedSubIds = new Set();
  const layoutChildren = (parentId) => {
    const children = subagents.filter((s) => s.parent_seat_id === parentId && !placedSubIds.has(s.id));
    if (children.length === 0) return;
    const parentPos = pos[parentId] || { x: 0, y: workersY };
    const parentSize = measureGraphNode(
      parentId,
      NODE_DEFAULT_SIZE[graphNodeKind(parentId)] || NODE_DEFAULT_SIZE.worker
    );
    const childW = NODE_DEFAULT_SIZE.subagent.w;
    const childH = NODE_DEFAULT_SIZE.subagent.h;
    const totalW = children.length * childW + (children.length - 1) * SUB_GAP_X;
    const startX = parentPos.x + parentSize.w / 2 - totalW / 2;
    const childY = parentPos.y + parentSize.h + SUB_GAP_Y;

    children.forEach((ch, idx) => {
      placedSubIds.add(ch.id);
      place(ch.id, startX + idx * (childW + SUB_GAP_X), childY);
      layoutChildren(ch.id);
    });
    // Guarantee non-zero used height reference
    void childH;
  };

  layoutChildren(lead.id);
  workers.forEach((w) => layoutChildren(w.id));

  // Fallback for any orphaned ephemeral subagent
  subagents
    .filter((s) => !placedSubIds.has(s.id))
    .forEach((orphan, idx) => {
      place(orphan.id, idx * (NODE_DEFAULT_SIZE.subagent.w + 32), workersY + workerH + SUB_GAP_Y);
    });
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
  const canvas = getGraphCanvas();
  if (!viewport || !canvas) return;
  const { panX, panY, zoom } = state.graphView;
  viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  canvas.style.backgroundSize = `${GRAPH_GRID_SIZE * zoom}px ${GRAPH_GRID_SIZE * zoom}px`;
  canvas.style.backgroundPosition = `${panX}px ${panY}px`;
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
    const s = measureGraphNode(id, NODE_DEFAULT_SIZE[graphNodeKind(id)]);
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
  const PAD = 56;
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

export function updateGraphEdges() {
  const svg = document.getElementById('graphEdgesSvg');
  if (!svg) return;
  const pos = state.nodePositions;
  const box = (id) => {
    const p = pos[id];
    if (!p) return null;
    const s = measureGraphNode(id, NODE_DEFAULT_SIZE[graphNodeKind(id)]);
    return { x: p.x, y: p.y, w: s.w, h: s.h, cx: p.x + s.w / 2, cy: p.y + s.h / 2 };
  };

  const palette = EDGE_TONES[state.theme] || EDGE_TONES.dark;
  const paths = [];
  const labels = [];
  state.graphEdges.forEach((edge) => {
    const tone = palette[edge.tone] || palette.neutral;
    const a = box(edge.from);
    const b = box(edge.to);
    if (!a || !b) return;

    let d;
    let mid;
    if (edge.kind === 'review') {
      const x1 = a.cx;
      const y1 = a.y + a.h;
      const x2 = b.cx;
      const y2 = b.y + b.h;
      const dip = Math.max(y1, y2) + 70 + Math.abs(x2 - x1) * 0.08;
      d = `M ${x1} ${y1} C ${x1} ${dip}, ${x2} ${dip}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: dip - 18 };
    } else {
      const below = b.cy >= a.cy;
      const x1 = a.cx + (edge.offset || 0);
      const y1 = below ? a.y + a.h : a.y;
      const x2 = b.cx + (edge.offset || 0);
      const y2 = below ? b.y : b.y + b.h;
      const bend = Math.max(40, Math.abs(y2 - y1) * 0.5) * (below ? 1 : -1);
      d = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
      paths.push(`<circle cx="${x2}" cy="${y2}" r="4" fill="${tone.stroke}" />`);
      paths.push(`<circle cx="${x1}" cy="${y1}" r="3" fill="${tone.stroke}" opacity="0.8" />`);
    }

    paths.unshift(
      `<path d="${d}" fill="none" stroke="${tone.stroke}" stroke-width="${edge.width || 2.2}" stroke-linecap="round" ${
        edge.cls ? `class="${edge.cls}"` : edge.dashed ? 'stroke-dasharray="5 6"' : ''
      } />`
    );

    if (edge.label) {
      const w = Math.max(66, [...edge.label].length * 6.5 + 16);
      labels.push(`
        <rect x="${mid.x - w / 2}" y="${mid.y - 11}" width="${w}" height="21" rx="6" fill="${palette.pill}" fill-opacity="0.96" stroke="${tone.stroke}" stroke-width="1.2" />
        <text x="${mid.x}" y="${mid.y + 3.5}" text-anchor="middle" fill="${tone.text || palette.defaultText}" font-size="11" font-weight="600" font-family="Segoe UI, system-ui, sans-serif">${escapeHtml(
          edge.label
        )}</text>
      `);
    }
  });

  svg.innerHTML = paths.join('') + labels.join('');
}

export function buildGraphEdges(
  lead,
  workers,
  tasks,
  questions,
  pendingUserQuestions,
  extraSubagents = []
) {
  const persistentWorkers = (workers || []).filter((w) => !w.is_ephemeral);
  const subagents = [
    ...(workers || []).filter((w) => w.is_ephemeral),
    ...(extraSubagents || []),
  ];

  const edges = [
    { from: USER_NODE_ID, to: lead.id, tone: 'indigo', cls: 'edge-down', offset: -10 },
    {
      from: USER_NODE_ID,
      to: lead.id,
      tone: pendingUserQuestions.length > 0 ? 'amber' : 'muted',
      cls: pendingUserQuestions.length > 0 ? 'edge-up' : '',
      offset: 10,
      label: pendingUserQuestions.length > 0 ? t('waiting_reply_badge') : t('goal_report_flow'),
    },
  ];

  persistentWorkers.forEach((w) => {
    const workerTasks = (tasks || []).filter((tk) => tk.assigned_seat_id === w.id);
    const activeTask = workerTasks.find(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    );
    const completedTask = workerTasks.find((tk) => tk.status === 'COMPLETED');
    const openWorkerQ = (questions || []).find(
      (q) => q.from_seat_id === w.id && q.status !== 'ANSWERED' && q.status !== 'CANCELLED'
    );

    let edge = { from: lead.id, to: w.id, tone: 'neutral', dashed: true, label: t('edge_connected') };
    if (w.status === 'WAITING_MANAGER' || openWorkerQ) {
      edge = { ...edge, tone: 'amber', cls: 'edge-up', label: t('edge_asking') };
    } else if (w.status === 'RUNNING' || activeTask) {
      edge = {
        ...edge,
        tone: 'sky',
        cls: 'edge-down',
        label: activeTask ? activeTask.id : t('legend_task'),
      };
    } else if (completedTask) {
      edge = { ...edge, tone: 'emerald', dashed: false, label: t('edge_report') };
    }
    edges.push(edge);
  });

  // Connect ephemeral sub-agents directly to their parent agent
  subagents.forEach((sub) => {
    const parentId = sub.parent_seat_id || lead.id;
    const subTasks = (tasks || []).filter((tk) => tk.assigned_seat_id === sub.id);
    const activeTask = subTasks.find(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    );
    const isClosed = sub.status === 'CLOSED' || Boolean(sub.closed_at);
    const edge = {
      from: parentId,
      to: sub.id,
      kind: 'subagent',
      tone:
        sub.status === 'WAITING_MANAGER'
          ? 'amber'
          : sub.status === 'RUNNING' || activeTask
            ? 'sky'
            : isClosed
              ? 'emerald'
              : 'neutral',
      dashed: true,
      width: 1.9,
      cls: sub.status === 'RUNNING' || activeTask ? 'edge-down' : '',
      label: activeTask ? `${t('edge_subagent')}: ${activeTask.id}` : t('edge_subagent'),
    };
    edges.push(edge);
  });

  const taskMap = new Map((tasks || []).map((tk) => [tk.id, tk]));
  const seenPairs = new Set();
  for (const tk of tasks || []) {
    if (!tk.review_of_task_id) continue;
    const orig = taskMap.get(tk.review_of_task_id);
    if (!orig || !orig.assigned_seat_id || orig.assigned_seat_id === tk.assigned_seat_id) continue;
    const pairKey = `${orig.assigned_seat_id}->${tk.assigned_seat_id}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    edges.push({
      from: orig.assigned_seat_id,
      to: tk.assigned_seat_id,
      kind: 'review',
      tone: 'purple',
      dashed: tk.status !== 'COMPLETED',
      width: 1.8,
      label: t('edge_review'),
    });
  }

  return edges;
}

let onSeatSelectedCb = () => {};
export function setGraphSelectionHandler(fn) {
  onSeatSelectedCb = fn || (() => {});
}

let onStopSeatCb = () => {};
export function setGraphStopSeatHandler(fn) {
  onStopSeatCb = fn || (() => {});
}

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
  const lead = getGraphLead();
  const workers = seats.filter((s) => s.id !== lead?.id && !s.is_ephemeral);
  const subagents = seats.filter((s) => s.is_ephemeral);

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
  const leadName = lead.name.split('(')[0].trim();
  const parentNameOf = (seat) => {
    const p = seat.parent_seat_id ? seatMap.get(seat.parent_seat_id) : null;
    return p ? p.name.split('(')[0].trim() : leadName;
  };
  const currentTaskOf = (seatId) => {
    const seatTasks = (tasks || []).filter((tk) => tk.assigned_seat_id === seatId);
    return (
      seatTasks.find((tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER') ||
      seatTasks[0]
    );
  };

  const nextNodeIds = getGraphNodeIds();
  const existingIds = [...layer.querySelectorAll('[data-node-id]')].map((el) => el.dataset.nodeId);
  const sameRoster =
    existingIds.length === nextNodeIds.length &&
    existingIds.every((id, idx) => id === nextNodeIds[idx]);

  if (sameRoster) {
    const userEl = layer.querySelector(`[data-node-id="${USER_NODE_ID}"]`);
    if (userEl) {
      userEl.className = `graph-node-card rig-node-user rounded-xl absolute cursor-grab px-3.5 py-2.5 flex items-center gap-3 shadow-md ${
        pendingUserQuestions.length > 0 ? '!border-amber-500' : ''
      }`;
      userEl.innerHTML = renderUserNodeInner(pendingUserQuestions.length);
    }

    patchSeatCardInPlace(lead, {
      isLead: true,
      leadName,
      currentTask: currentTaskOf(lead.id),
      workerCount: workers.length,
      pendingCount: pendingUserQuestions.length,
    });
    for (const w of workers) {
      patchSeatCardInPlace(w, {
        isLead: false,
        leadName,
        currentTask: currentTaskOf(w.id),
      });
    }
    for (const sub of subagents) {
      patchSeatCardInPlace(sub, {
        isLead: false,
        isEphemeral: true,
        leadName,
        parentName: parentNameOf(sub),
        currentTask: currentTaskOf(sub.id),
      });
    }
  } else {
    layer.innerHTML = [
      renderUserNodeCard(pendingUserQuestions.length),
      renderSeatNodeCard(lead, {
        isLead: true,
        leadName,
        currentTask: currentTaskOf(lead.id),
        workerCount: workers.length,
        pendingCount: pendingUserQuestions.length,
      }),
      ...workers.map((w) =>
        renderSeatNodeCard(w, {
          isLead: false,
          leadName,
          currentTask: currentTaskOf(w.id),
        })
      ),
      ...subagents.map((sub) =>
        renderSeatNodeCard(sub, {
          isLead: false,
          isEphemeral: true,
          leadName,
          parentName: parentNameOf(sub),
          currentTask: currentTaskOf(sub.id),
        })
      ),
    ].join('');

    layer.querySelectorAll('.graph-node-card[data-seat-id]').forEach((card) => {
      card.addEventListener('click', (e) => {
        const stopBtn = e.target.closest('.btn-stop-node');
        if (stopBtn) {
          e.stopPropagation();
          onStopSeatCb(stopBtn.dataset.stopSeat);
          return;
        }
        if (state.graphSuppressClick) return;
        state.selectedSeatId = card.dataset.seatId;
        renderNodeGraph();
        onSeatSelectedCb(Boolean(e.target.closest('.btn-open-inspector')));
      });
    });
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
      el.classList.add('z-10');
    }
    updateGraphEdges();
  });

  const endDrag = () => {
    const drag = state.graphDrag;
    if (!drag) return;
    state.graphDrag = null;
    canvas.classList.remove('cursor-grabbing');
    document.querySelectorAll('#graphNodesLayer .z-10').forEach((el) => el.classList.remove('z-10'));
    if (drag.moved) {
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
