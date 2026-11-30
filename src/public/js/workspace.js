// Workspace mission card, lanes timeline and graph/lanes mode switch.
// The timeline maths lives in lanes-model.js (pure); this file only renders it.
import {
  state,
  CLI_META,
  escapeHtml,
  getInitials,
  getStatusMeta,
  getActiveProjectObj,
} from './state.js';
import { t } from './i18n.js';
import { renderNodeGraph } from './graph.js';
import { openInspector } from './layout.js';
import { buildLaneModel, buildMissionSummary, formatClock } from './lanes-model.js';

const LANES_REFRESH_MS = 30_000;
let lanesRefreshTimer = null;

// Bar kinds whose label is a fixed word (the model leaves label empty for them).
const BAR_KIND_LABEL_KEYS = {
  plan: 'lanes_bar_plan',
  report: 'legend_report',
  question: 'legend_question',
  review: 'legend_review',
  subagent: 'legend_subagent',
};

const STEP_STATUS_KEYS = {
  done: 'mission_step_done',
  blocked: 'mission_step_blocked',
  active: 'mission_step_active',
  queued: 'mission_step_queued',
  cancelled: 'mission_step_cancelled',
};

function formatElapsed(min) {
  if (min < 60) return t('mission_elapsed_min', { min });
  return t('mission_elapsed_hm', { h: Math.floor(min / 60), min: min % 60 });
}

export function renderWorkspaceMissionCard() {
  const card = document.getElementById('workspaceMissionCard');
  if (!card) return;

  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;
  const seats = (team?.seats || []).filter((s) => !s.is_ephemeral);
  const summary = buildMissionSummary(state.teamData, Date.now());

  const missionEyebrow = team
    ? `${t('mission_current')} · ${team.name}`
    : activeProj
    ? `${activeProj.name} · ${t('unassigned_team')}`
    : t('app_badge');
  const missionTitle = summary.title
    ? summary.title
    : activeProj
    ? `${activeProj.name} — ${t('mission_idle_title')}`
    : t('graph_no_project_title');

  const metaText =
    summary.startedMs !== null
      ? [
          t('mission_started', { time: formatClock(summary.startedMs) }),
          formatElapsed(summary.elapsedMin),
        ].join(' · ')
      : team
      ? t('mission_agents_count', { count: seats.length })
      : '';

  // No fake percentages: the track colour carries the state; "active" gets an
  // indeterminate moving segment, "blocked" a striped full fill.
  const stepsHtml = summary.steps
    .map((step) => {
      const status = `${t(STEP_STATUS_KEYS[step.state] || 'mission_step_queued')} · ${step.ownerName}`;
      const fill =
        step.state === 'active' || step.state === 'blocked' ? '<div class="rig-step-fill"></div>' : '';
      return `
        <li class="rig-step rig-step--${escapeHtml(step.state)}">
          <div class="rig-step-track" aria-hidden="true">${fill}</div>
          <span class="rig-step-title" title="${escapeHtml(step.title)}">${escapeHtml(step.title)}</span>
          <span class="rig-step-status" title="${escapeHtml(status)}">${escapeHtml(status)}</span>
        </li>`;
    })
    .join('');

  // Fill the static shell from index.html in place; its children (badges, pause / stop
  // buttons) must survive every render. Pause, bypass badge and paused pill stay hidden
  // until the backend wave that provides them.
  const eyebrowText = document.querySelector('#missionEyebrow > span:not([id])');
  if (eyebrowText) eyebrowText.textContent = missionEyebrow;
  const titleEl = document.getElementById('missionTitle');
  if (titleEl) {
    titleEl.textContent = missionTitle;
    titleEl.title = missionTitle;
  }
  const metaEl = document.getElementById('missionMeta');
  if (metaEl) metaEl.textContent = metaText;
  const stepsEl = document.getElementById('missionSteps');
  if (stepsEl) {
    stepsEl.innerHTML = stepsHtml;
    stepsEl.classList.toggle('hidden', !stepsHtml);
    stepsEl.setAttribute('aria-label', t('mission_steps_label'));
  }
  const stopBtn = document.getElementById('btnStopTeam');
  if (stopBtn) stopBtn.disabled = !team;
}

function barHtml(bar) {
  const label = bar.label || (BAR_KIND_LABEL_KEYS[bar.kind] ? t(BAR_KIND_LABEL_KEYS[bar.kind]) : '');
  const cls = `rig-lane-bar rig-lane-bar--${escapeHtml(bar.kind)}${bar.strong ? ' is-strong' : ''}`;
  return `<div class="${cls}" style="left: ${bar.leftPct}%; width: ${bar.widthPct}%" title="${escapeHtml(
    label
  )}">${escapeHtml(label)}</div>`;
}

function laneHtml(row) {
  const cli = CLI_META[row.cli] || CLI_META.agy;
  const st = getStatusMeta(row.status);
  const statusText = row.isWaiting ? t('lanes_needs_you') : st.shortLabel;
  const subText = `${row.isSubagent ? t('subagent_badge') : cli.shortLabel} · ${statusText}`;
  const classes = ['rig-lane'];
  if (row.isWaiting) classes.push('is-waiting');
  if (row.isSubagent) classes.push('is-subagent');
  if (row.isLead) classes.push('is-lead');
  if (state.selectedSeatId === row.seatId) classes.push('is-selected');

  const avatarCls = {
    lead: 'rig-avatar rig-avatar-lead',
    waiting: 'rig-avatar rig-avatar-warn',
    subagent: 'rig-avatar rig-avatar-subagent',
  }[row.tone] || 'rig-avatar';
  const marker = row.isSubagent
    ? '<span class="rig-lane-elbow" aria-hidden="true"></span>'
    : `<div class="${avatarCls} rig-lane-avatar" aria-hidden="true">${escapeHtml(getInitials(row.name))}</div>`;
  const connector = row.connector
    ? `<div class="rig-lane-connector" style="left: ${row.connector.leftPct}%; width: ${row.connector.widthPct}%"></div>`
    : '';

  return `
    <div data-lane-seat="${escapeHtml(row.seatId)}" class="${classes.join(' ')}" role="button" tabindex="0"
      aria-pressed="${state.selectedSeatId === row.seatId ? 'true' : 'false'}"
      aria-label="${escapeHtml(`${row.name} · ${subText}`)}">
      <div class="rig-lane-label">
        ${marker}
        <div class="rig-lane-names">
          <span class="rig-lane-name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</span>
          <span class="rig-lane-sub">${escapeHtml(subText)}</span>
        </div>
      </div>
      <div class="rig-lane-track">${connector}${row.bars.map(barHtml).join('')}</div>
    </div>`;
}

export function renderWorkspaceLanes() {
  const container = document.getElementById('viewLanesCanvas');
  const axis = document.getElementById('lanesAxis');
  const countBadge = document.getElementById('workspaceAgentCountBadge');
  const team = state.teamData?.team || null;
  const persistentSeats = (team?.seats || []).filter((s) => !s.is_ephemeral);

  if (countBadge) {
    countBadge.textContent = t('mission_agents_count', { count: persistentSeats.length });
  }
  if (!container) return;

  const model = team ? buildLaneModel(state.teamData, { nowMs: Date.now() }) : null;
  const hasRows = Boolean(model && model.rows.length);
  if (axis) {
    axis.classList.toggle('hidden', state.workspaceMode !== 'lanes' || !hasRows);
    axis.innerHTML = hasRows
      ? `<span class="rig-lanes-axis-gutter"></span><div class="rig-lanes-axis-track">${model.ticks
          .map(
            (tick) =>
              `<span class="rig-lanes-tick" style="left: ${tick.leftPct}%">${escapeHtml(tick.label)}</span>`
          )
          .join('')}</div>`
      : '';
  }

  if (!hasRows) {
    container.innerHTML = `<div class="rig-lanes-empty">${escapeHtml(t('lanes_empty'))}</div>`;
    return;
  }
  // Re-renders replace the rows; keep keyboard focus on the same lane.
  const focusedSeatId = document.activeElement?.closest?.('#viewLanesCanvas [data-lane-seat]')?.dataset
    .laneSeat;
  container.innerHTML = `<div class="rig-lanes-rows">${model.rows.map(laneHtml).join('')}</div>`;
  if (focusedSeatId) {
    container.querySelector(`[data-lane-seat="${CSS.escape(focusedSeatId)}"]`)?.focus();
  }
}

function selectLane(seatId) {
  if (!seatId) return;
  openInspector(seatId);
  renderWorkspaceLanes();
  renderNodeGraph();
}

function isWorkspaceVisible() {
  const ws = document.getElementById('viewWorkspace');
  return Boolean(ws) && !ws.classList.contains('hidden') && !document.hidden;
}

export function setWorkspaceMode(mode) {
  state.workspaceMode = mode === 'lanes' ? 'lanes' : 'graph';
  const isLanes = state.workspaceMode === 'lanes';
  document.getElementById('viewLanesCanvas')?.classList.toggle('hidden', !isLanes);
  document.getElementById('lanesAxis')?.classList.toggle('hidden', !isLanes);
  document.getElementById('viewGraphCanvas')?.classList.toggle('hidden', isLanes);
  for (const [id, active] of [
    ['btnWorkspaceModeLanes', isLanes],
    ['btnWorkspaceModeGraph', !isLanes],
  ]) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  const headingEl = document.getElementById('workspaceViewHeading');
  if (headingEl) {
    headingEl.textContent = isLanes ? t('lanes_title') : t('tab_graph');
  }
  if (isLanes) {
    renderWorkspaceLanes();
  } else {
    renderNodeGraph();
  }
}

export function bindWorkspaceEvents() {
  document
    .getElementById('btnWorkspaceModeLanes')
    ?.addEventListener('click', () => setWorkspaceMode('lanes'));
  document
    .getElementById('btnWorkspaceModeGraph')
    ?.addEventListener('click', () => setWorkspaceMode('graph'));

  const canvas = document.getElementById('viewLanesCanvas');
  canvas?.addEventListener('click', (e) => {
    const row = e.target.closest?.('[data-lane-seat]');
    if (row) selectLane(row.dataset.laneSeat);
  });
  canvas?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest?.('[data-lane-seat]');
    if (!row || row !== e.target) return;
    e.preventDefault();
    selectLane(row.dataset.laneSeat);
  });

  // Elapsed minutes and open bars move with the clock; repaint only what is on screen.
  if (!lanesRefreshTimer) {
    lanesRefreshTimer = setInterval(() => {
      if (!isWorkspaceVisible()) return;
      renderWorkspaceMissionCard();
      if (state.workspaceMode === 'lanes') renderWorkspaceLanes();
    }, LANES_REFRESH_MS);
  }
}
