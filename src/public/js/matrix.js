import { state, CLI_META, DEFAULT_MODELS, escapeHtml, getInitials, getStatusMeta } from './state.js';
import { t, tCount } from './i18n.js';
import { icon } from './icons.js';

// ---- Pure model helpers ------------------------------------------------------

/** Team chip colours. Each tone maps to a token pair in css/matrix.css. */
export const MATRIX_TEAM_TONES = Object.freeze(['accent', 'neutral', 'task', 'review', 'subagent']);

/** Deterministic team chip tone keyed on the team id (FNV-1a). Empty id -> 'neutral'. */
export function teamTone(teamId) {
  const id = teamId == null ? '' : String(teamId);
  if (!id) return 'neutral';
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return MATRIX_TEAM_TONES[h % MATRIX_TEAM_TONES.length];
}

const SHORT_PATH_RE = /^[A-Za-z]:\\Users\\[^\\]+\\/i;

function seatView(s) {
  const name = String(s?.name || '');
  const status = s?.closed_at ? 'CLOSED' : s?.status || 'IDLE';
  return {
    id: s?.id,
    name,
    shortName: name.split('(')[0].trim(),
    cli: s?.cli || '',
    model: String(s?.model || DEFAULT_MODELS[s?.cli] || s?.cli || ''),
    status,
    currentAction: String(s?.current_action || ''),
  };
}

/**
 * Builds the Project Matrix view model.
 * @returns {{projects: object[], counts: {projects, teams, agentsReady, runningTasks, escalations}}}
 */
export function buildMatrixModel(savedProjects, teams) {
  const projectList = Array.isArray(savedProjects) ? savedProjects : [];
  const teamList = Array.isArray(teams) ? teams : [];
  const counts = { projects: projectList.length, teams: teamList.length, agentsReady: 0, runningTasks: 0, escalations: 0 };

  const projects = projectList.map((p) => {
    const teamObj = teamList.find((tm) => tm && tm.id === p.team_id) || p.team || null;
    const rawSeats = p.seats?.length ? p.seats : teamObj?.seats || [];
    const seats = rawSeats.filter((s) => s && !s.is_ephemeral);
    const leadRaw = seats.find((s) => s.is_lead) || seats[0] || null;
    const workersRaw = leadRaw ? seats.filter((s) => s !== leadRaw) : seats;
    const pendingQuestions = (p.questions || []).filter((q) => q && q.status === 'ESCALATED_TO_USER');
    const runningCount = seats.filter((s) => s.status === 'RUNNING').length;
    const hasError = seats.some((s) => s.status === 'ERROR');

    // "Agents ready" = idle seats (closed seats count as CLOSED, a missing status as IDLE).
    counts.agentsReady += seats.filter((s) => seatView(s).status === 'IDLE').length;
    counts.runningTasks += runningCount;
    counts.escalations += pendingQuestions.length;

    let tone = 'idle';
    if (pendingQuestions.length > 0) tone = 'waiting';
    else if (hasError) tone = 'error';
    else if (teamObj) tone = 'running';

    const path = String(p.project_path || '');
    return {
      id: p.id,
      name: String(p.name || ''),
      path,
      shortPath: path.replace(SHORT_PATH_RE, '~\\'),
      useWorktrees: Boolean(p.use_worktrees),
      teamId: teamObj?.id ?? p.team_id ?? null,
      team: teamObj
        ? {
            id: teamObj.id,
            name: String(teamObj.name || ''),
            initials: getInitials(teamObj.name),
            tone: teamTone(teamObj.id),
          }
        : null,
      lead: teamObj && leadRaw ? seatView(leadRaw) : null,
      workers: teamObj ? workersRaw.map(seatView) : [],
      seatCount: seats.length,
      runningCount,
      pendingQuestions,
      tone,
    };
  });

  return { projects, counts };
}

// ---- Rendering ---------------------------------------------------------------

function statusText(seat) {
  const meta = getStatusMeta(seat.status);
  const showAction = seat.currentAction && seat.status !== 'IDLE' && seat.status !== 'CLOSED';
  return { dot: meta.dot, label: showAction ? seat.currentAction : meta.shortLabel };
}

function renderWorker(w) {
  const cli = CLI_META[w.cli] || CLI_META.agy;
  const st = statusText(w);
  return `
    <div class="rig-matrix-worker${w.status === 'RUNNING' ? ' rig-matrix-worker--running' : ''}">
      <span class="rig-matrix-worker-name" title="${escapeHtml(w.name)}">${escapeHtml(w.shortName)}</span>
      <span class="rig-matrix-worker-model-row">
        <span class="${cli.badgeClass} rig-matrix-provider">${escapeHtml(cli.shortLabel)}</span>
        <span class="rig-matrix-mono rig-matrix-worker-model" title="${escapeHtml(w.model)}">${escapeHtml(w.model)}</span>
      </span>
      <span class="rig-matrix-worker-status">
        <span class="${st.dot} rig-matrix-worker-dot" aria-hidden="true"></span>
        <span class="rig-matrix-truncate" title="${escapeHtml(st.label)}">${escapeHtml(st.label)}</span>
      </span>
    </div>`;
}

function renderTeamStrip(p) {
  if (!p.team) {
    return `<div class="rig-matrix-team-strip rig-matrix-team-strip--empty">${escapeHtml(t('graph_unassigned_title'))}</div>`;
  }
  const active = p.runningCount > 0;
  return `
    <div class="rig-matrix-team-strip">
      <span class="rig-matrix-avatar rig-matrix-avatar--${p.team.tone}" aria-hidden="true">${escapeHtml(p.team.initials)}</span>
      <span class="rig-matrix-team-name" title="${escapeHtml(p.team.name)}">${escapeHtml(p.team.name)}</span>
      <span class="rig-matrix-muted rig-matrix-nowrap">· ${escapeHtml(t('mission_agents_count', { count: p.seatCount }))}</span>
      <span class="rig-matrix-spacer"></span>
      <span class="rig-matrix-team-state ${active ? 'rig-matrix-team-state--active' : 'rig-tone-success'}">${escapeHtml(
        active ? t('matrix_team_active', { count: p.runningCount }) : t('matrix_all_ready')
      )}</span>
    </div>`;
}

function renderTree(p) {
  if (!p.team || !p.lead) return '';
  const lead = p.lead;
  const st = getStatusMeta(lead.status);
  const workers = p.workers.length
    ? `<div class="rig-matrix-connector-v" aria-hidden="true"></div>
       <div class="rig-matrix-connector-h" aria-hidden="true"></div>
       <div class="rig-matrix-workers">${p.workers.map(renderWorker).join('')}</div>`
    : '';
  return `
    <div class="rig-matrix-tree">
      <div class="rig-matrix-lead">
        <span class="rig-matrix-avatar rig-matrix-avatar--accent" aria-hidden="true">${escapeHtml(getInitials(lead.name))}</span>
        <span class="rig-matrix-lead-name">${escapeHtml(lead.shortName || lead.name)}</span>
        <span class="rig-matrix-mono rig-matrix-lead-model">${escapeHtml(lead.model)}</span>
        <span class="rig-matrix-muted rig-matrix-small">· ${escapeHtml(st.shortLabel)}</span>
      </div>
      ${workers}
    </div>`;
}

function projectStateLabel(tone) {
  if (tone === 'waiting') return t('matrix_project_state_waiting');
  if (tone === 'error') return t('matrix_project_state_error');
  if (tone === 'running') return t('matrix_project_state_running');
  return t('matrix_project_state_idle');
}

function renderProjectCard(p, isFocused) {
  const pid = escapeHtml(p.id);
  const goalText = p.team ? t('matrix_send_task_ph', { name: p.name }) : t('matrix_send_no_team', { name: p.name });
  const dotLabel = projectStateLabel(p.tone);
  return `
    <section class="rig-matrix-card${isFocused ? ' is-focused' : ''}" aria-labelledby="matrixProjectTitle-${pid}">
      <div class="rig-matrix-card-head">
        <div class="rig-matrix-card-title-wrap">
          <div class="rig-matrix-card-title-row">
            <span class="rig-dot rig-dot--${p.tone} rig-matrix-project-dot" role="img" aria-label="${escapeHtml(dotLabel)}" title="${escapeHtml(dotLabel)}"></span>
            <h2 id="matrixProjectTitle-${pid}" class="rig-heading rig-matrix-card-title">${escapeHtml(p.name)}</h2>
            <span class="rig-matrix-badge">${escapeHtml(p.useWorktrees ? t('matrix_isolated_badge') : t('matrix_direct_badge'))}</span>
          </div>
          <span class="rig-matrix-mono rig-matrix-path" title="${escapeHtml(p.path)}">${escapeHtml(p.shortPath)}</span>
        </div>
        <button type="button" data-focus-project="${pid}" class="btn-matrix-focus rig-btn rig-btn-xs rig-matrix-open">
          <span>${escapeHtml(t('matrix_open_workspace'))}</span>
          ${icon('arrow-right', 'w-3 h-3')}
        </button>
      </div>
      ${renderTeamStrip(p)}
      ${renderTree(p)}
      <div class="rig-matrix-composer">
        <input
          type="text"
          id="matrixChatInput-${pid}"
          class="rig-matrix-composer-input"
          aria-label="${escapeHtml(t('matrix_goal_label', { name: p.name }))}"
          placeholder="${escapeHtml(goalText)}"
          ${p.team ? '' : 'disabled'}
        />
        <button
          type="button"
          data-chat-project="${pid}"
          data-chat-team="${escapeHtml(p.teamId || '')}"
          class="btn-matrix-send rig-btn rig-btn-xs rig-btn-primary rig-matrix-send"
          ${p.team ? '' : 'disabled'}
        >${escapeHtml(t('matrix_send_btn'))}</button>
      </div>
    </section>`;
}

// `onAnswerQuestion` stays in the signature for main.js; escalations are answered in #matrixInbox.
export function renderMatrixView({ onFocusProject, onAnswerQuestion, onSendChat } = {}) {
  void onAnswerQuestion;
  if (typeof document === 'undefined') return;
  const container = document.getElementById('matrixGridContainer');
  if (!container) return;

  const { projects, counts } = buildMatrixModel(state.savedProjects, state.teams);

  const headingEl = document.getElementById('matrixSummaryHeading');
  if (headingEl) {
    // The static data-i18n key would overwrite this computed heading on a locale switch.
    headingEl.removeAttribute('data-i18n');
    headingEl.textContent = t('matrix_heading', {
      projects: tCount('noun_project', counts.projects),
      teams: tCount('noun_team', counts.teams),
    });
  }

  const kpiRow = document.getElementById('matrixKpiRow');
  if (kpiRow) {
    kpiRow.innerHTML = [
      [t('matrix_kpi_projects'), counts.projects],
      [t('matrix_kpi_agents'), counts.agentsReady],
      [t('matrix_kpi_running'), counts.runningTasks],
      [t('matrix_kpi_escalations'), counts.escalations],
    ]
      .map(
        ([label, value]) => `
          <div class="rig-kpi-card">
            <span class="rig-matrix-kpi-label">${escapeHtml(label)}</span>
            <span class="rig-matrix-kpi-value">${value}</span>
          </div>`
      )
      .join('');
  }

  if (projects.length === 0) {
    container.innerHTML = `<div class="rig-matrix-empty">${escapeHtml(t('matrix_empty'))}</div>`;
    return;
  }

  // Keep typed goals and caret position across live re-renders.
  const activeEl = document.activeElement;
  const drafts = new Map();
  let focusedId = null;
  let selStart = null;
  let selEnd = null;
  container.querySelectorAll('input[id^="matrixChatInput-"]').forEach((inp) => {
    if (inp.value) drafts.set(inp.id, inp.value);
    if (inp === activeEl) {
      focusedId = inp.id;
      selStart = inp.selectionStart;
      selEnd = inp.selectionEnd;
    }
  });

  container.innerHTML = projects.map((p) => renderProjectCard(p, p.id === state.activeProjectId)).join('');

  for (const [id, val] of drafts.entries()) {
    const inp = document.getElementById(id);
    if (inp) inp.value = val;
  }
  if (focusedId) {
    const target = document.getElementById(focusedId);
    if (target) {
      target.focus();
      if (selStart !== null && typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(selStart, selEnd ?? selStart);
      }
    }
  }

  container.querySelectorAll('.btn-matrix-focus').forEach((btn) => {
    btn.addEventListener('click', () => onFocusProject?.(btn.dataset.focusProject));
  });

  container.querySelectorAll('.btn-matrix-send').forEach((btn) => {
    const pid = btn.dataset.chatProject;
    const tid = btn.dataset.chatTeam;
    const input = document.getElementById(`matrixChatInput-${pid}`);
    const send = async () => {
      const msg = input?.value.trim();
      if (!msg || !tid) return;
      input.value = '';
      await onSendChat?.(tid, pid, msg);
    };
    btn.addEventListener('click', send);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
  });
}
