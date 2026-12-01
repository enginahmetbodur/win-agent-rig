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
import { showToast } from './toast.js';
import { haltView, guardBadgeFor, pauseTeam, resumeTeam, applyTeamHalt } from './team-halt.js';
import { renderMissionReply } from './inbox.js';

const LANES_REFRESH_MS = 30_000;
let lanesRefreshTimer = null;
// True while a pause / resume request is open; the button stays disabled until it settles.
let pauseRequestInFlight = false;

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

/** Pure: 950 -> '950', 12345 -> '12.3k', 1234567 -> '1.2M'. */
export function formatTokenCount(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0';
  if (v < 1000) return String(Math.round(v));
  const short = (x) => {
    const r = Math.round(x * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
  };
  if (v < 999_950) return `${short(v / 1000)}k`;
  return `${short(v / 1_000_000)}M`;
}

/**
 * Pure: the usage text of the meta line ('' when the mission has no turns yet):
 * '12 turns · 12.3k tokens' plus ' · $0.42' (prefixed '≥ ' when the cost is incomplete).
 */
export function missionUsageText(usage, tr = t) {
  const turns = Number(usage?.turns);
  if (!usage || !Number.isFinite(turns) || turns <= 0) return '';
  const tokens = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
  const turnsKey = turns === 1 ? 'mission_usage_turn' : 'mission_usage_turns';
  const tokensKey = tokens === 1 ? 'mission_usage_token' : 'mission_usage_tokens';
  let text = `${tr(turnsKey, { turns })} · ${tr(tokensKey, { tokens: formatTokenCount(tokens) })}`;
  const cost = Number(usage.cost_usd);
  if (Number.isFinite(cost) && cost > 0) {
    text += ` · ${usage.cost_known === false ? '≥ ' : ''}$${cost.toFixed(2)}`;
  }
  return text;
}

const LIMIT_NOTE_KEYS = {
  turns: 'mission_limit_note_turns',
  minutes: 'mission_limit_note_minutes',
  cost: 'mission_limit_note_cost',
};

function formatTook(min) {
  if (min < 60) return t('mission_took_min', { min });
  return t('mission_took_hm', { h: Math.floor(min / 60), min: min % 60 });
}

// Mission status pill: [i18n key, pill style] by mission status; waiting overrides ACTIVE.
const STATUS_PILLS = {
  ACTIVE: ['mission_status_working', 'rig-pill-accent'],
  DONE: ['mission_status_done', 'rig-pill-success'],
  INCOMPLETE: ['mission_status_incomplete', 'rig-pill-warn'],
  STOPPED: ['mission_status_stopped', 'rig-pill-danger'],
};
const STATUS_PILL_STYLES = ['rig-pill-accent', 'rig-pill-success', 'rig-pill-warn', 'rig-pill-danger'];

/** Pure: [i18n key, pill style] for the mission status pill, or null (no mission). */
export function missionStatusPillSpec(summary) {
  let spec = STATUS_PILLS[summary?.status] || null;
  if (spec && summary.status === 'ACTIVE') {
    if (summary.limitHit) spec = ['mission_status_limit', 'rig-pill-warn'];
    else if (summary.waitingForUser > 0) spec = ['mission_waiting_user', 'rig-pill-warn'];
  }
  return spec;
}

/** Pure: i18n key of the note under the meta line (limit reached while ACTIVE), or ''. */
export function missionLimitNoteKey(summary) {
  return summary?.limitHit && summary.status === 'ACTIVE' ? LIMIT_NOTE_KEYS[summary.limitHit] || '' : '';
}

function renderMissionStatusPill(summary) {
  const pill = document.getElementById('missionStatusPill');
  if (!pill) return;
  const spec = missionStatusPillSpec(summary);
  pill.classList.remove(...STATUS_PILL_STYLES);
  pill.classList.toggle('hidden', !spec);
  pill.textContent = spec ? t(spec[0]) : '';
  if (spec) pill.classList.add(spec[1]);
}

export function renderWorkspaceMissionCard() {
  const card = document.getElementById('workspaceMissionCard');
  if (!card) return;

  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;
  const seats = (team?.seats || []).filter((s) => !s.is_ephemeral);
  const summary = buildMissionSummary(state.teamData, Date.now());

  // With a team the name is the #missionTeamLink button after this text.
  const ended = Boolean(summary.status && summary.status !== 'ACTIVE');
  const missionEyebrow = team
    ? `${t(ended ? 'mission_last' : 'mission_current')} ·`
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
          ended ? formatTook(summary.elapsedMin) : formatElapsed(summary.elapsedMin),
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

  // Fill the static shell from index.html in place; its children (team link, badges,
  // pause / stop buttons) must survive every render.
  const eyebrowText = document.querySelector('#missionEyebrow > span:not([id])');
  if (eyebrowText) eyebrowText.textContent = missionEyebrow;
  renderMissionHaltControls(team);
  renderMissionStatusPill(summary);
  const titleEl = document.getElementById('missionTitle');
  if (titleEl) {
    titleEl.textContent = missionTitle;
    titleEl.title = missionTitle;
  }
  const metaEl = document.getElementById('missionMeta');
  const usageText = missionUsageText(summary.usage);
  if (metaEl) metaEl.textContent = [metaText, usageText].filter(Boolean).join(' · ');
  const limitEl = document.getElementById('missionLimitNote');
  if (limitEl) {
    const key = missionLimitNoteKey(summary);
    limitEl.classList.toggle('hidden', !key);
    limitEl.textContent = key ? t(key) : '';
  }
  const stepsEl = document.getElementById('missionSteps');
  if (stepsEl) {
    stepsEl.innerHTML = stepsHtml;
    stepsEl.classList.toggle('hidden', !stepsHtml);
    stepsEl.setAttribute('aria-label', t('mission_steps_label'));
  }
  renderMissionReply();
  const stopBtn = document.getElementById('btnStopTeam');
  if (stopBtn) stopBtn.disabled = !team;
}

// Team link, bypass badge, paused / stopped pill and the pause / resume button.
function renderMissionHaltControls(team) {
  const view = haltView(team, state.activeProjectId);

  const link = document.getElementById('missionTeamLink');
  if (link) {
    link.classList.toggle('hidden', !team);
    link.textContent = team ? team.name || '' : '';
    if (team) link.setAttribute('aria-label', t('mission_team_link_aria', { name: team.name || '' }));
    else link.removeAttribute('aria-label');
  }

  const badge = document.getElementById('missionBypassBadge');
  if (badge) {
    const guard = guardBadgeFor(team);
    badge.classList.toggle('hidden', guard.kind === 'none');
    if (guard.kind === 'bypass') {
      badge.textContent = t('mission_bypass_badge');
      badge.title = t('mission_bypass_title');
    } else if (guard.kind === 'partial') {
      badge.textContent = t('mission_partly_guarded');
      badge.title = t('mission_not_confined', { names: guard.names.join(', ') });
    } else {
      badge.textContent = '';
      badge.removeAttribute('title');
    }
  }

  const pill = document.getElementById('missionPausedPill');
  if (pill) {
    pill.classList.toggle('hidden', !view.pillKey);
    pill.classList.toggle('rig-pill-warn', view.state === 'paused');
    pill.classList.toggle('rig-pill-danger', view.state === 'stopped');
    pill.textContent = view.pillKey ? t(view.pillKey) : '';
  }

  const btn = document.getElementById('btnPauseTeam');
  if (btn) {
    btn.classList.toggle('hidden', !view.canToggle);
    // Keep data-i18n in step so a language switch re-labels with the current action.
    btn.setAttribute('data-i18n', view.buttonKey);
    btn.textContent = t(view.buttonKey);
    btn.setAttribute('aria-pressed', view.state === 'paused' ? 'true' : 'false');
    btn.disabled = !view.canToggle || pauseRequestInFlight;
    btn.setAttribute('aria-busy', pauseRequestInFlight ? 'true' : 'false');
  }
}

export async function togglePauseActiveTeam() {
  const team = state.teamData?.team;
  const view = haltView(team, state.activeProjectId);
  if (!view.canToggle || pauseRequestInFlight) return;
  const teamId = team.id;
  const resuming = view.state !== 'running';
  // Disabling a focused button drops focus to <body>; give it back to a keyboard user.
  const btn = document.getElementById('btnPauseTeam');
  const hadFocus = Boolean(btn) && document.activeElement === btn;
  pauseRequestInFlight = true;
  renderWorkspaceMissionCard();
  try {
    const res = resuming ? await resumeTeam(teamId) : await pauseTeam(teamId);
    const halted = res && 'halted' in res ? res.halted : resuming ? null : 'paused';
    applyTeamHalt(state, teamId, halted);
    showToast(
      resuming ? t('toast_team_resumed') : t('toast_team_paused', { count: res?.held_turns ?? 0 }),
      'success'
    );
  } catch (err) {
    showToast(t('toast_pause_failed', { error: err?.message || '' }), 'error');
  } finally {
    pauseRequestInFlight = false;
    renderWorkspaceMissionCard();
    if (hadFocus && !btn.disabled && !btn.classList.contains('hidden')) btn.focus();
  }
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

// The agent count badge sits in the card header and shows in both workspace modes.
export function renderWorkspaceAgentCount() {
  if (typeof document === 'undefined') return;
  const countBadge = document.getElementById('workspaceAgentCountBadge');
  if (!countBadge) return;
  const seats = (state.teamData?.team?.seats || []).filter((s) => !s.is_ephemeral);
  countBadge.textContent = t('mission_agents_count', { count: seats.length });
}

export function renderWorkspaceLanes() {
  const container = document.getElementById('viewLanesCanvas');
  const axis = document.getElementById('lanesAxis');
  const team = state.teamData?.team || null;

  renderWorkspaceAgentCount();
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

  // One heading for both modes (design: the lanes card title); the switch shows the mode.
  const headingEl = document.getElementById('workspaceViewHeading');
  if (headingEl) headingEl.textContent = t('lanes_title');
  // Hidden views are not repainted by realtime events; catch up on (re)entry.
  renderWorkspaceMissionCard();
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
  document.getElementById('btnPauseTeam')?.addEventListener('click', togglePauseActiveTeam);
  // The team's latest answer opens that seat's conversation in the inspector.
  const reply = document.getElementById('missionReply');
  if (reply && !reply.dataset.bound) {
    reply.dataset.bound = '1';
    reply.addEventListener('click', () => {
      const seatId = reply.getAttribute('data-seat-id');
      if (seatId) openInspector(seatId, 'chat');
    });
  }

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
