// Teams Studio (F1-W1): the only team editor. Team cards (with an inline edit mode) on the left,
// the seat editor on the right (a drawer below 1024px). All writes go through teams-service.js
// with the team's current version; a 409 shows a stale banner instead of overwriting.
import {
  state,
  PROVIDER_IDS,
  CLI_META,
  DEFAULT_MODELS,
  escapeHtml,
  getInitials,
  getModelsForCli,
  getActiveProjectObj,
} from './state.js';
import { isProviderEnabled, getDefaultModel } from './config.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { showToast, showConfirmDialog } from './toast.js';
import {
  StaleVersionError,
  ValidationError,
  addSeat,
  buildNewSeatDraft,
  cloneTeam,
  createTeamFromTemplate,
  deleteTeam,
  errorMessage,
  fetchProviderModels,
  patchSeat,
  reloadTeams,
  removeSeat,
  renderModelOptionsHtml,
  saveTeamMeta,
  teamVersion,
} from './teams-service.js';
import { trapFocus } from './focus-trap.js';
import { guardBadgeFor, seatConfinementTag } from './team-halt.js';

const DRAWER_QUERY = '(max-width: 1023.98px)';
const MODEL_FETCH_PROVIDERS = new Set(['ollama', 'nvidia']);

let handlers = { onAssign: null, onChanged: null };
// Seat editor: `key` = "teamId:seatId" currently in the pane; `dirty` = user typed since render (E3);
// `version` = the team version the form was rendered from (sent as expected_version, H2).
let editor = { key: null, dirty: false, version: undefined };
// Team card edit mode (one card at a time), its draft values and the version it was opened at.
let cardEdit = { teamId: null, name: '', desc: '', perm: '', dirty: false, focusName: false, version: undefined };

/**
 * Pure (H2): editor state after a render. A kept form (dirty, or focused on a background refresh)
 * keeps the version it was rendered from; a form rendered from server data takes `version`.
 */
export function editorAfterRender(prev, { key, version, keep }) {
  if (keep && prev) return prev;
  return { key: key ?? null, dirty: false, version };
}

/** Pure (H2): the user typed into the form for `key`; the render-time version stays. */
export function editorMarkedDirty(prev, key) {
  return { key, dirty: true, version: prev?.key === key ? prev.version : undefined };
}

/** Pure (H3): true when the seat editor or an open team card holds unsaved edits. */
export function shouldConfirmDiscard(ed, card) {
  return Boolean(ed?.dirty || (card?.teamId && card?.dirty));
}

/**
 * Pure (H2): after the Studio's OWN successful write to a team, an open form on that team moves to
 * the version the server returned (our write did not touch its fields). A foreign refresh never
 * goes through here, so it still ends in a 409.
 */
export function adoptVersion(form, onTeam, version) {
  return form && onTeam ? { ...form, version } : form;
}

function adoptOwnWrite(teamId) {
  const v = teamVersion(teamId);
  cardEdit = adoptVersion(cardEdit, cardEdit.teamId === teamId, v);
  editor = adoptVersion(editor, Boolean(editor.key?.startsWith(`${teamId}:`)), v);
}

function resetEditor() {
  editor = { key: null, dirty: false, version: undefined };
}

/**
 * H3 guard before anything that resets the seat editor or a team card. Returns `true` at once
 * when nothing is dirty, else a Promise of the user's answer; on "discard" the edits are dropped.
 */
export function confirmDiscardIfDirty({ confirm = showConfirmDialog, scope = 'all' } = {}) {
  // scope 'editor': only the seat editor is about to be reset (a team card draft survives).
  const card = scope === 'editor' ? null : cardEdit;
  if (!shouldConfirmDiscard(editor, card)) return true;
  return Promise.resolve(
    confirm({
      title: t('studio_discard_title'),
      message: t('studio_discard_message'),
      confirmLabel: t('studio_discard_ok'),
      danger: false,
    })
  ).then((ok) => {
    if (!ok) return false;
    resetEditor();
    if (card) resetCardEdit();
    return true;
  });
}
let openPickerTeamId = null;
let busy = false;
let docListenersBound = false;

const persistent = (team) => (team?.seats || []).filter((s) => !s.is_ephemeral);
const findTeam = (teamId) => (state.teams || []).find((tm) => tm.id === teamId) || null;

/**
 * Pure (E2): the team stays when valid and is never replaced from `seatId`. A seat that is not in
 * that team falls back to the team's first non-lead persistent seat (else its first seat).
 */
export function resolveStudioSelection(teams, teamId, seatId) {
  if (!Array.isArray(teams) || teams.length === 0) return { teamId: null, seatId: null };
  const team = teams.find((tm) => tm.id === teamId) || teams[0];
  const seats = persistent(team);
  const seat =
    (seatId && seats.find((s) => s.id === seatId)) || seats.find((s) => !s.is_lead) || seats[0] || null;
  return { teamId: team.id, seatId: seat ? seat.id : null };
}

/**
 * External setter (quick jump, after create / clone): selects the team and clears the seat.
 * `{ edit: true }` opens that card in edit mode with the name focused.
 */
export function focusStudioTeam(teamId, { edit = false } = {}) {
  state.studioSelectedTeamId = teamId || null;
  state.studioSelectedSeatId = null;
  resetEditor();
  if (edit && teamId) {
    const tm = findTeam(teamId);
    cardEdit = {
      teamId,
      name: tm?.name || '',
      desc: tm?.description || '',
      perm: tm?.permission_mode || '',
      dirty: false,
      focusName: true,
      version: teamVersion(teamId),
    };
  }
  if (state.centerTab === 'teams') paint({ force: true });
}

/** True while the seat editor or a team card has unsaved edits. */
export function isStudioDirty() {
  return shouldConfirmDiscard(editor, cardEdit);
}

function setHandlers(opts) {
  if (!opts || Object.keys(opts).length === 0) return;
  handlers = { onAssign: opts.onAssign || null, onChanged: opts.onChanged || null };
}

const PERMISSION_MODES = ['guarded', 'bypass', 'workspace', 'readonly'];
const EXPERIMENTAL_MODES = new Set(['workspace', 'readonly']);

/**
 * Pure: the team permission <select> options. `''` inherits the app default (named in its label;
 * an unknown default reads as bypass); workspace / readonly carry the Experimental suffix.
 */
export function permissionOptions(appDefaultMode, tr = t) {
  const appDefault = PERMISSION_MODES.includes(appDefaultMode) ? appDefaultMode : 'guarded';
  return [
    { value: '', label: tr('studio_permission_inherit', { mode: tr(`cfg_sec_mode_${appDefault}`) }), experimental: false },
    ...PERMISSION_MODES.map((mode) => {
      const experimental = EXPERIMENTAL_MODES.has(mode);
      const base = tr(`cfg_sec_mode_${mode}`);
      return { value: mode, label: experimental ? `${base} (${tr('cfg_sec_experimental')})` : base, experimental };
    }),
  ];
}

/**
 * Pure: the "Save agent" patch. Base fields are always sent; `is_lead` only when promoting and
 * `can_spawn_subagents` only when it differs from the seat (a missing value counts as true).
 */
export function seatPatchFromForm(original, v) {
  const patch = { name: v.name, role: v.role, cli: v.cli, model: v.model, system_prompt: v.system_prompt };
  if (v.makeLead) patch.is_lead = true;
  const canSpawn = Boolean(v.canSpawn);
  if (canSpawn !== (original?.can_spawn_subagents !== false)) patch.can_spawn_subagents = canSpawn;
  return patch;
}

/** Pure: the bypass chip (effective mode only) and the Paused / Stopped pill for a team card. */
export function teamStatusBadgesHtml(team, tr = t) {
  if (!team) return '';
  let html = '';
  const guard = guardBadgeFor(team);
  if (guard.kind === 'bypass') {
    html += `<span class="rig-badge-bypass" title="${escapeHtml(tr('mission_bypass_title'))}">${escapeHtml(
      tr('mission_bypass_badge')
    )}</span>`;
  } else if (guard.kind === 'partial') {
    html += `<span class="rig-badge-bypass" title="${escapeHtml(
      tr('mission_not_confined', { names: guard.names.join(', ') })
    )}">${escapeHtml(tr('mission_partly_guarded'))}</span>`;
  }
  if (team.halted === 'paused') {
    html += `<span class="rig-pill rig-pill-warn">${escapeHtml(tr('mission_paused'))}</span>`;
  } else if (team.halted === 'stopped') {
    html += `<span class="rig-pill rig-pill-danger">${escapeHtml(tr('mission_stopped'))}</span>`;
  }
  return html;
}

const appPermissionMode = () => state.config?.security?.permission_mode || 'guarded';

async function notifyChanged(teamId) {
  try {
    await handlers.onChanged?.({ teamId });
  } catch {}
}

function resetCardEdit() {
  cardEdit = { teamId: null, name: '', desc: '', perm: '', dirty: false, focusName: false, version: undefined };
}

function modelOptions(cli, selected) {
  return renderModelOptionsHtml(cli, selected, getModelsForCli(cli, selected), getDefaultModel(cli));
}

// ---------------------------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------------------------

/** Renders the Studio. Handlers: `onAssign(projectId, teamId)`, `onChanged({ teamId })`. */
export function renderTeamsStudio(opts = {}) {
  setHandlers(opts);
  paint({ force: false });
}

/**
 * Internal render. `force: false` is a background refresh (main.js renderAll): it keeps a team
 * card whose edit form has focus (caret and typing survive) and a dirty seat editor (E3).
 */
function paint({ force = false } = {}) {
  if (state.centerTab !== 'teams') return;
  const container = document.getElementById('teamsStudioGrid');
  if (!container) return;
  bindDocumentListeners();

  const teams = state.teams || [];
  const sel = resolveStudioSelection(teams, state.studioSelectedTeamId, state.studioSelectedSeatId);
  state.studioSelectedTeamId = sel.teamId;
  state.studioSelectedSeatId = sel.seatId;
  if (cardEdit.teamId && !teams.some((tm) => tm.id === cardEdit.teamId)) resetCardEdit();
  if (openPickerTeamId && !teams.some((tm) => tm.id === openPickerTeamId)) openPickerTeamId = null;

  const editForm = container.querySelector('form[data-team-edit]');
  const keepGrid =
    !force &&
    Boolean(cardEdit.teamId) &&
    editForm?.dataset.teamEdit === cardEdit.teamId &&
    editForm.contains(document.activeElement);
  if (!keepGrid) {
    container.innerHTML =
      teams.length === 0 ? renderEmptyState() : teams.map((tm) => renderTeamCard(tm, sel)).join('');
    bindGrid(container);
  }
  renderEditorPane(teams, sel, force);

  if (cardEdit.teamId && cardEdit.focusName) {
    cardEdit.focusName = false;
    const input = container.querySelector(`form[data-team-edit] .team-edit-name`);
    input?.closest('section')?.scrollIntoView?.({ block: 'nearest' });
    input?.focus();
    input?.select?.();
  }
}

function renderEmptyState() {
  return `
    <div class="rig-studio-empty rig-card">
      <div class="rig-studio-empty-icon">${icon('users', 'w-5 h-5')}</div>
      <div class="rig-studio-empty-title">${escapeHtml(t('teams_studio_empty'))}</div>
      <button type="button" id="btnStudioEmptyCreate" class="rig-btn rig-btn-primary">
        ${icon('plus', 'w-3.5 h-3.5')}<span>${escapeHtml(t('btn_studio_new_team'))}</span>
      </button>
    </div>`;
}

/** Pure: the "not confined" / "cannot run in this mode" tag HTML ('' when none applies). */
export function confinementTagHtml(seat, effectiveMode, tr = t) {
  const tag = seatConfinementTag(seat, effectiveMode);
  if (!tag) return '';
  return `<span class="rig-studio-confine-tag rig-studio-confine-tag--${tag.tone}">${escapeHtml(tr(tag.key))}</span>`;
}

function renderSeatRow(tm, s, sel, editing, seatCount) {
  const cli = CLI_META[s.cli] || CLI_META.agy;
  const model = s.model || DEFAULT_MODELS[s.cli] || s.cli;
  const selected = tm.id === sel.teamId && s.id === sel.seatId;
  const removable = !s.is_lead && seatCount > 1;
  return `
    <li data-studio-select-team="${escapeHtml(tm.id)}" data-studio-select-seat="${escapeHtml(s.id)}"
      class="rig-studio-agent-row ${selected ? 'is-selected' : ''}" tabindex="0" role="button"
      aria-pressed="${selected ? 'true' : 'false'}">
      <div class="${s.is_lead ? 'rig-avatar rig-avatar-lead' : 'rig-avatar'}">${escapeHtml(getInitials(s.name))}</div>
      <div class="rig-studio-seat-text">
        <span class="rig-studio-seat-name">${escapeHtml(s.name)}${
          s.is_lead ? ` <span class="rig-studio-lead-tag">${escapeHtml(t('studio_lead_tag'))}</span>` : ''
        }</span>
        <span class="rig-studio-seat-role">${escapeHtml(s.role || '')}</span>
      </div>
      <div class="rig-studio-seat-meta">
        <span class="rig-provider-badge rig-provider-${escapeHtml(s.cli || 'agy')}">${escapeHtml(cli.shortLabel)}</span>
        <span class="rig-studio-seat-model">${escapeHtml(model)}</span>
        ${confinementTagHtml(s, tm.effective_permission_mode)}
      </div>
      ${
        editing
          ? `<button type="button" data-seat-remove="${escapeHtml(s.id)}" class="rig-studio-btn rig-studio-btn--icon rig-studio-btn--danger"
              aria-label="${escapeHtml(t('studio_remove_agent', { name: s.name }))}" title="${escapeHtml(
                s.is_lead ? t('err_seat_is_lead') : removable ? t('studio_remove_agent', { name: s.name }) : t('err_seat_last')
              )}" ${removable ? '' : 'disabled'}>${icon('trash', 'w-3.5 h-3.5')}</button>`
          : ''
      }
    </li>`;
}

function renderAssign(tm) {
  const open = openPickerTeamId === tm.id;
  const projects = state.savedProjects || [];
  const picker = open
    ? `<div class="rig-studio-picker" data-assign-picker="${escapeHtml(tm.id)}" role="menu" aria-label="${escapeHtml(
        t('teams_assign_link')
      )}">${
        projects.length === 0
          ? `<div class="rig-studio-picker-empty">${escapeHtml(t('teams_assign_no_projects'))}</div>`
          : projects
              .map(
                (p) => `<button type="button" role="menuitem" class="rig-studio-picker-item ${
                  p.team_id === tm.id ? 'is-current' : ''
                }" data-assign-project="${escapeHtml(p.id)}" data-assign-team="${escapeHtml(tm.id)}">
                  <span class="truncate">${escapeHtml(p.name)}</span>${
                    p.team_id === tm.id ? icon('check', 'w-3.5 h-3.5') : ''
                  }</button>`
              )
              .join('')
      }</div>`
    : '';
  return `
    <div class="rig-studio-assign">
      <button type="button" data-studio-assign="${escapeHtml(tm.id)}" class="rig-studio-link"
        aria-haspopup="true" aria-expanded="${open ? 'true' : 'false'}">${escapeHtml(t('teams_assign_link'))}</button>
      ${picker}
    </div>`;
}

function renderTeamCard(tm, sel) {
  const seats = persistent(tm);
  const editing = cardEdit.teamId === tm.id;
  const activeProj = getActiveProjectObj();
  const isAssignedToActive = Boolean(activeProj && activeProj.team_id === tm.id);
  const assigned = (state.savedProjects || []).filter((p) => p.team_id === tm.id);
  const assignedNames = assigned.map((p) => p.name).join(', ');
  const subtitle = `${t('mission_agents_count', { count: seats.length })} · ${
    assigned.length > 0 ? assignedNames : t('independent')
  }`;
  const seatsHtml = seats.map((s) => renderSeatRow(tm, s, sel, editing, seats.length)).join('');
  const chips = teamStatusBadgesHtml(tm);
  const footerStatus =
    assigned.length > 0
      ? `<span class="rig-dot rig-dot--running" aria-hidden="true"></span><span class="truncate">${escapeHtml(assignedNames)}</span>`
      : `<span class="rig-dot rig-dot--idle" aria-hidden="true"></span><span class="truncate">${escapeHtml(
          t('teams_assigned_none')
        )}</span>`;
  const avatar = `<div class="rig-studio-team-avatar ${isAssignedToActive ? 'is-active' : ''}">${escapeHtml(
    getInitials(tm.name)
  )}</div>`;

  if (editing) {
    return `
      <section data-studio-team-id="${escapeHtml(tm.id)}" class="rig-card rig-studio-card is-focused is-editing">
        <form class="rig-team-edit" data-team-edit="${escapeHtml(tm.id)}" novalidate>
          <div class="rig-studio-card-head">
            <div class="rig-studio-card-title">${avatar}
              <span class="rig-studio-edit-eyebrow">${escapeHtml(t('studio_edit_team'))}</span>
            </div>
            <label class="rig-studio-field">
              <span>${escapeHtml(t('studio_team_name'))}</span>
              <input type="text" class="team-edit-name rig-input" maxlength="120" required
                value="${escapeHtml(cardEdit.name)}" />
            </label>
            <label class="rig-studio-field">
              <span>${escapeHtml(t('studio_team_desc'))}</span>
              <textarea rows="2" class="team-edit-desc rig-textarea">${escapeHtml(cardEdit.desc)}</textarea>
            </label>
            <label class="rig-studio-field">
              <span>${escapeHtml(t('studio_permission_label'))}</span>
              <select class="team-edit-permission rig-select">${permissionOptions(appPermissionMode())
                .map(
                  (o) =>
                    `<option value="${escapeHtml(o.value)}"${o.value === cardEdit.perm ? ' selected' : ''}>${escapeHtml(
                      o.label
                    )}</option>`
                )
                .join('')}</select>
            </label>
          </div>
          <ul class="rig-studio-seat-list">${seatsHtml}</ul>
          <div class="rig-studio-add-row">
            <button type="button" data-seat-add="${escapeHtml(tm.id)}" class="rig-studio-btn">
              ${icon('plus', 'w-3.5 h-3.5')}<span>${escapeHtml(t('studio_add_agent'))}</span>
            </button>
          </div>
          <div class="rig-studio-card-foot">
            <div class="rig-studio-foot-status">${footerStatus}</div>
            <button type="button" data-team-edit-cancel class="rig-studio-btn">${escapeHtml(t('cfg_cancel'))}</button>
            <button type="submit" data-team-edit-save class="rig-studio-btn rig-studio-btn--primary">${escapeHtml(
              t('studio_save_team')
            )}</button>
          </div>
        </form>
      </section>`;
  }

  return `
    <section data-studio-team-id="${escapeHtml(tm.id)}" class="rig-card rig-studio-card ${
      tm.id === sel.teamId ? 'is-focused' : ''
    }">
      <div class="rig-studio-card-head">
        <div class="rig-studio-card-title">
          ${avatar}
          <div class="rig-studio-card-name">
            <div class="rig-studio-card-name-row">
              <h2 class="rig-heading">${escapeHtml(tm.name)}</h2>
              ${chips ? `<span class="rig-studio-chips">${chips}</span>` : ''}
            </div>
            <span>${escapeHtml(subtitle)}</span>
          </div>
          <button type="button" data-studio-edit="${escapeHtml(tm.id)}" class="rig-studio-btn"
            aria-label="${escapeHtml(t('studio_edit_team'))}">${escapeHtml(t('teams_btn_edit'))}</button>
          <button type="button" data-studio-clone="${escapeHtml(tm.id)}" class="rig-studio-btn rig-studio-btn--icon"
            aria-label="${escapeHtml(t('studio_clone_team'))}" title="${escapeHtml(t('teams_btn_clone'))}">${icon(
              'copy',
              'w-3.5 h-3.5'
            )}</button>
          <button type="button" data-studio-delete="${escapeHtml(tm.id)}" class="rig-studio-btn rig-studio-btn--icon rig-studio-btn--danger"
            aria-label="${escapeHtml(t('modal_team_delete'))}" title="${escapeHtml(t('teams_btn_delete'))}">${icon(
              'trash',
              'w-3.5 h-3.5'
            )}</button>
        </div>
        ${tm.description ? `<p class="rig-studio-card-desc">${escapeHtml(tm.description)}</p>` : ''}
      </div>
      <ul class="rig-studio-seat-list">${seatsHtml}</ul>
      <div class="rig-studio-card-foot">
        <div class="rig-studio-foot-status">${footerStatus}</div>
        ${renderAssign(tm)}
      </div>
    </section>`;
}

// ---------------------------------------------------------------------------------------------
// Seat editor (right pane / drawer)
// ---------------------------------------------------------------------------------------------

function renderEditorPane(teams, sel, force = false) {
  const pane = document.getElementById('teamsAgentEditorPane');
  if (!pane) return;
  const team = teams.find((tm) => tm.id === sel.teamId) || null;
  const seat = persistent(team).find((s) => s.id === sel.seatId) || null;
  const key = team && seat ? `${team.id}:${seat.id}` : null;

  // E3: a background refresh never wipes a dirty form while the same seat still exists.
  const sameForm = key && key === editor.key && pane.querySelector('#studioAgentEditorForm');
  const keep = Boolean(sameForm && (editor.dirty || (!force && pane.contains(document.activeElement))));
  editor = editorAfterRender(editor, { key, version: team ? teamVersion(team.id) : undefined, keep });
  if (keep) return;

  if (!team || !seat) {
    pane.innerHTML = `
      <div class="rig-card rig-studio-editor-empty">
        <button type="button" id="btnStudioEditorClose" class="rig-studio-btn rig-studio-btn--icon rig-studio-close"
          aria-label="${escapeHtml(t('studio_close_editor'))}">${icon('x', 'w-3.5 h-3.5')}</button>
        <div class="rig-studio-empty-icon">${icon('users', 'w-5 h-5')}</div>
        <p>${escapeHtml(t('editor_empty_hint'))}</p>
      </div>`;
    document.getElementById('btnStudioEditorClose')?.addEventListener('click', requestCloseDrawer);
    return;
  }

  const lead = persistent(team).find((s) => s.is_lead);
  const cli = seat.cli || 'claude';
  const model = seat.model || getDefaultModel(cli);
  const providers = PROVIDER_IDS.filter((id) => isProviderEnabled(id) || id === cli);

  pane.innerHTML = `
    <form id="studioAgentEditorForm" class="rig-card rig-studio-editor" data-cli="${escapeHtml(cli)}" novalidate>
      <div class="rig-studio-editor-head">
        <div class="rig-studio-editor-titles">
          <span class="rig-studio-eyebrow">${escapeHtml(t('editor_agent_eyebrow'))} · ${escapeHtml(team.name)}</span>
          <h2 class="rig-heading" title="${escapeHtml(seat.name)}">${escapeHtml(seat.name)}</h2>
          ${confinementTagHtml(seat, team.effective_permission_mode)}
        </div>
        <button type="button" id="btnStudioEditorClose" class="rig-studio-btn rig-studio-btn--icon rig-studio-close"
          aria-label="${escapeHtml(t('studio_close_editor'))}">${icon('x', 'w-3.5 h-3.5')}</button>
      </div>

      <div id="studioStaleBanner" class="rig-studio-stale hidden" role="alert">
        <span>${escapeHtml(t('studio_stale_text'))}</span>
        <button type="button" id="btnStudioStaleReload" class="rig-studio-btn">${escapeHtml(t('studio_stale_reload'))}</button>
      </div>
      <p id="studioAgentError" class="rig-studio-error hidden" role="alert"></p>

      <label class="rig-studio-field">
        <span>${escapeHtml(t('editor_role_name'))}</span>
        <input id="studioAgentName" type="text" class="rig-input" maxlength="120" required value="${escapeHtml(seat.name)}" />
      </label>

      <fieldset class="rig-studio-fieldset">
        <legend>${escapeHtml(t('editor_provider'))}</legend>
        <div id="studioEditorProviderRow" class="rig-segmented rig-studio-providers" role="radiogroup"
          aria-label="${escapeHtml(t('editor_provider'))}">
          ${providers
            .map((id) => {
              const meta = CLI_META[id] || CLI_META.agy;
              const active = id === cli;
              return `<button type="button" data-editor-cli="${escapeHtml(id)}" role="radio" aria-checked="${
                active ? 'true' : 'false'
              }" class="rig-seg-btn ${active ? 'is-active' : ''}">${escapeHtml(meta.shortLabel)}</button>`;
            })
            .join('')}
        </div>
      </fieldset>

      <label class="rig-studio-field">
        <span>${escapeHtml(t('editor_model'))}</span>
        <select class="row-model rig-select font-mono text-xs" id="studioAgentModel">${modelOptions(cli, model)}</select>
        <input id="studioAgentModelCustom" type="text" class="hidden rig-input font-mono text-xs"
          aria-label="${escapeHtml(t('model_custom_ph'))}" placeholder="${escapeHtml(t('model_custom_ph'))}" />
      </label>

      <label class="rig-studio-field">
        <span>${escapeHtml(t('editor_responsibilities'))}</span>
        <textarea id="studioAgentRole" rows="2" class="rig-textarea">${escapeHtml(seat.role || '')}</textarea>
      </label>

      <label class="rig-studio-field">
        <span class="rig-studio-field-row"><span>${escapeHtml(t('editor_custom_prompt'))}</span><span class="rig-studio-muted">${escapeHtml(t('editor_markdown'))}</span></span>
        <textarea id="studioAgentPrompt" rows="7" class="rig-textarea font-mono text-xs">${escapeHtml(
          seat.system_prompt || ''
        )}</textarea>
      </label>

      <div class="rig-studio-lead">
        <label class="rig-studio-check">
          <input type="checkbox" id="studioSeatLead" ${seat.is_lead ? 'checked disabled' : ''} />
          <span>${escapeHtml(t('editor_lead_coordinator'))}</span>
        </label>
        <span class="rig-studio-muted">${escapeHtml(
          seat.is_lead
            ? t('editor_lead_reports_user')
            : lead
            ? t('editor_reports_to_name', { name: lead.name })
            : t('editor_no_lead')
        )}</span>
      </div>
      <div class="rig-studio-spawn">
        <label class="rig-studio-check">
          <input type="checkbox" id="studioAgentCanSpawn" aria-describedby="studioAgentCanSpawnHelp" ${
            seat.can_spawn_subagents !== false ? 'checked' : ''
          } />
          <span>${escapeHtml(t('studio_can_spawn'))}</span>
        </label>
        <span id="studioAgentCanSpawnHelp" class="rig-studio-muted">${escapeHtml(t('studio_can_spawn_help'))}</span>
      </div>

      <div class="rig-studio-editor-actions">
        <button id="btnStudioSaveAgent" type="submit" class="rig-btn rig-btn-primary">${escapeHtml(t('editor_save_agent'))}</button>
        <button id="btnStudioCancelAgent" type="button" class="rig-btn">${escapeHtml(t('cfg_cancel'))}</button>
      </div>
    </form>`;

  bindEditor(team.id, seat.id);
  if (MODEL_FETCH_PROVIDERS.has(cli)) refreshModelsAfterFetch(cli);
}

function editorEls() {
  return {
    form: document.getElementById('studioAgentEditorForm'),
    name: document.getElementById('studioAgentName'),
    role: document.getElementById('studioAgentRole'),
    prompt: document.getElementById('studioAgentPrompt'),
    model: document.getElementById('studioAgentModel'),
    custom: document.getElementById('studioAgentModelCustom'),
    lead: document.getElementById('studioSeatLead'),
    canSpawn: document.getElementById('studioAgentCanSpawn'),
    providers: document.getElementById('studioEditorProviderRow'),
    banner: document.getElementById('studioStaleBanner'),
    error: document.getElementById('studioAgentError'),
    save: document.getElementById('btnStudioSaveAgent'),
  };
}

function selectProvider(cli, selectedModel) {
  const el = editorEls();
  if (!el.form) return;
  el.form.dataset.cli = cli;
  el.providers?.querySelectorAll('[data-editor-cli]').forEach((b) => {
    const on = b.dataset.editorCli === cli;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  if (el.model) el.model.innerHTML = modelOptions(cli, selectedModel || getDefaultModel(cli));
  if (el.custom) {
    el.custom.classList.add('hidden');
    el.custom.value = '';
  }
}

/** E8: after the ollama / nvidia model probe, refresh the options if that provider is still selected. */
function refreshModelsAfterFetch(cli) {
  fetchProviderModels(cli).then((models) => {
    const el = editorEls();
    if (!models.length || !el.form?.isConnected || el.form.dataset.cli !== cli || !el.model) return;
    const keep = el.model.value;
    el.model.innerHTML = modelOptions(cli, keep && keep !== '__custom__' ? keep : getDefaultModel(cli));
    if (keep === '__custom__') el.model.value = '__custom__';
  });
}

function readEditorValues() {
  const el = editorEls();
  const cli = el.form?.dataset.cli || 'claude';
  const raw = el.model?.value || '';
  const custom = (el.custom?.value || '').trim();
  return {
    name: (el.name?.value || '').trim(),
    role: (el.role?.value || '').trim(),
    cli,
    model: raw === '__custom__' ? custom || getDefaultModel(cli) : raw || getDefaultModel(cli),
    system_prompt: el.prompt?.value || '',
    makeLead: Boolean(el.lead?.checked && !el.lead?.disabled),
    canSpawn: el.canSpawn ? el.canSpawn.checked : true,
  };
}

function applyEditorValues(v) {
  const el = editorEls();
  if (!el.form) return;
  if (el.name) el.name.value = v.name;
  if (el.role) el.role.value = v.role;
  if (el.prompt) el.prompt.value = v.system_prompt;
  selectProvider(v.cli, v.model);
  if (el.model) el.model.value = v.model;
  if (el.lead && !el.lead.disabled) el.lead.checked = v.makeLead;
  if (el.canSpawn) el.canSpawn.checked = v.canSpawn;
}

function showEditorError(msg) {
  const el = editorEls().error;
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

function markEditorDirty(teamId, seatId) {
  editor = editorMarkedDirty(editor, `${teamId}:${seatId}`);
}

function bindEditor(teamId, seatId) {
  const el = editorEls();
  if (!el.form) return;
  const markDirty = () => markEditorDirty(teamId, seatId);
  el.form.addEventListener('input', markDirty);
  el.form.addEventListener('change', markDirty);

  el.providers?.querySelectorAll('[data-editor-cli]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cli = btn.dataset.editorCli || 'claude';
      selectProvider(cli, getDefaultModel(cli));
      markDirty();
      if (MODEL_FETCH_PROVIDERS.has(cli)) refreshModelsAfterFetch(cli);
    });
  });

  el.model?.addEventListener('change', () => {
    if (!el.custom) return;
    const custom = el.model.value === '__custom__';
    el.custom.classList.toggle('hidden', !custom);
    if (custom) el.custom.focus();
  });

  document.getElementById('btnStudioCancelAgent')?.addEventListener('click', () => {
    resetEditor();
    paint({ force: true });
  });
  document.getElementById('btnStudioEditorClose')?.addEventListener('click', requestCloseDrawer);
  document.getElementById('btnStudioStaleReload')?.addEventListener('click', () => reloadAfterConflict(teamId, seatId));

  el.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    showEditorError('');
    const v = readEditorValues();
    if (!v.name) {
      showEditorError(t('err_seat_name_required'));
      el.name?.focus();
      return;
    }
    const original = persistent(findTeam(teamId)).find((s) => s.id === seatId);
    const patch = seatPatchFromForm(original, v);
    busy = true;
    if (el.save) {
      el.save.disabled = true;
      el.save.textContent = t('modal_team_saving');
    }
    try {
      await patchSeat(teamId, seatId, patch, editor.version);
      resetEditor();
      adoptOwnWrite(teamId);
      state.studioSelectedTeamId = teamId;
      state.studioSelectedSeatId = seatId;
      showToast(t('toast_agent_saved', { name: v.name }), 'success');
      paint({ force: true });
      await notifyChanged(teamId);
    } catch (err) {
      if (err instanceof StaleVersionError) {
        editorEls().banner?.classList.remove('hidden');
      } else {
        showEditorError(errorMessage(err));
      }
    } finally {
      busy = false;
      const save = editorEls().save;
      if (save) {
        save.disabled = false;
        save.textContent = t('editor_save_agent');
      }
    }
  });
}

/** 409 "Reload": fetch fresh teams, re-render the seat and put the user's values back on top. */
async function reloadAfterConflict(teamId, seatId) {
  const values = readEditorValues();
  try {
    await reloadTeams();
  } catch (err) {
    showToast(errorMessage(err), 'error');
    return;
  }
  resetEditor();
  paint({ force: true });
  const stillThere = persistent(findTeam(teamId)).some((s) => s.id === seatId);
  if (stillThere && state.studioSelectedTeamId === teamId && state.studioSelectedSeatId === seatId) {
    applyEditorValues(values);
    markEditorDirty(teamId, seatId);
  } else {
    showToast(t('studio_seat_gone'), 'warning');
  }
  await notifyChanged(teamId);
}

// ---------------------------------------------------------------------------------------------
// Drawer (E7, below 1024px)
// ---------------------------------------------------------------------------------------------

function isNarrow() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.(DRAWER_QUERY).matches);
}

function backdropEl() {
  const host = document.getElementById('viewTeamsStudio');
  if (!host) return null;
  let el = host.querySelector('.rig-studio-backdrop');
  if (!el) {
    el = document.createElement('div');
    el.className = 'rig-studio-backdrop';
    el.setAttribute('aria-hidden', 'true');
    el.addEventListener('click', requestCloseDrawer);
    host.appendChild(el);
  }
  return el;
}

// Focus trap of the open drawer (M4): Tab stays inside, Escape asks to close, focus returns to
// the seat row (or whatever opened it) on close.
let releaseDrawerTrap = null;

function openDrawer() {
  const pane = document.getElementById('teamsAgentEditorPane');
  if (!pane || !isNarrow()) return;
  pane.classList.remove('hidden');
  pane.classList.add('is-drawer-open');
  pane.setAttribute('role', 'dialog');
  pane.setAttribute('aria-modal', 'true');
  backdropEl()?.classList.add('is-open');
  if (!releaseDrawerTrap) {
    releaseDrawerTrap = trapFocus(pane, {
      initialFocus: () => document.getElementById('studioAgentName') || undefined,
      onEscape: () => {
        if (!openPickerTeamId) requestCloseDrawer();
      },
    });
  } else {
    document.getElementById('studioAgentName')?.focus();
  }
}

function closeDrawer() {
  const pane = document.getElementById('teamsAgentEditorPane');
  if (!pane?.classList.contains('is-drawer-open')) return;
  pane.classList.remove('is-drawer-open');
  pane.classList.add('hidden');
  pane.removeAttribute('role');
  pane.removeAttribute('aria-modal');
  backdropEl()?.classList.remove('is-open');
  const release = releaseDrawerTrap;
  releaseDrawerTrap = null;
  release?.();
  // The opener (a seat row) is usually re-rendered by then: fall back to the selected seat's row.
  const active = document.activeElement;
  if (!active || active === document.body || pane.contains(active)) {
    const rows = document.querySelectorAll('#teamsStudioGrid [data-studio-select-seat]');
    Array.from(rows)
      .find((r) => r.dataset.studioSelectSeat === state.studioSelectedSeatId)
      ?.focus();
  }
}

/** Closes the drawer without asking (the caller already did): used when the Studio tab is left. */
export function closeStudioDrawer() {
  if (typeof document !== 'undefined') closeDrawer();
}

/** Close button / backdrop / Escape: asks before an open drawer with unsaved edits goes away (H3). */
async function requestCloseDrawer() {
  const pane = document.getElementById('teamsAgentEditorPane');
  if (!pane?.classList.contains('is-drawer-open')) return;
  if (!(await confirmDiscardIfDirty({ scope: 'editor' }))) return;
  closeDrawer();
  paint({ force: true });
}

function bindDocumentListeners() {
  if (docListenersBound || typeof document === 'undefined') return;
  docListenersBound = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || state.centerTab !== 'teams') return;
    if (openPickerTeamId) {
      openPickerTeamId = null;
      paint({ force: true });
      return;
    }
    // The open drawer's Escape is handled by its focus trap (top-most layer only, M4).
  });
  document.addEventListener('click', (e) => {
    if (!openPickerTeamId || e.target?.closest?.('.rig-studio-assign')) return;
    openPickerTeamId = null;
    if (state.centerTab === 'teams') paint({ force: true });
  });
}

// ---------------------------------------------------------------------------------------------
// Grid actions
// ---------------------------------------------------------------------------------------------

async function runAction(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } catch (err) {
    if (err instanceof StaleVersionError) {
      await reloadTeams().catch(() => {});
      paint({ force: true });
    }
    showToast(errorMessage(err), err instanceof ValidationError ? 'warning' : 'error');
  } finally {
    busy = false;
  }
}

async function selectSeat(teamId, seatId) {
  const same = state.studioSelectedTeamId === teamId && state.studioSelectedSeatId === seatId;
  // The seat already in the editor: keep the form (and its typing), only open the drawer.
  if (same && editor.dirty) {
    openDrawer();
    return;
  }
  if (!(await confirmDiscardIfDirty({ scope: 'editor' }))) return;
  state.studioSelectedTeamId = teamId || null;
  state.studioSelectedSeatId = seatId || null;
  resetEditor();
  paint({ force: true });
  openDrawer();
}

function bindGrid(container) {
  document.getElementById('btnStudioEmptyCreate')?.addEventListener('click', () =>
    runAction(async () => {
      const team = await createTeamFromTemplate({});
      focusStudioTeam(team.id, { edit: true });
      showToast(t('toast_team_saved', { name: team.name }), 'success');
      await notifyChanged(team.id);
    })
  );

  container.querySelectorAll('[data-studio-select-seat]').forEach((row) => {
    const pick = () => selectSeat(row.dataset.studioSelectTeam, row.dataset.studioSelectSeat);
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-seat-remove]')) return;
      pick();
    });
    row.addEventListener('keydown', (e) => {
      if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      pick();
    });
  });

  container.querySelectorAll('[data-studio-edit]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!(await confirmDiscardIfDirty())) return;
      focusStudioTeam(btn.dataset.studioEdit, { edit: true });
    });
  });

  container.querySelectorAll('[data-studio-clone]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runAction(async () => {
        const src = findTeam(btn.dataset.studioClone);
        if (!src) return;
        const copy = await cloneTeam(src.id, { name: t('team_clone_name', { name: src.name }) });
        focusStudioTeam(copy.id, { edit: true });
        showToast(t('toast_team_cloned', { name: copy.name }), 'success');
        await notifyChanged(copy.id);
      })
    );
  });

  container.querySelectorAll('[data-studio-delete]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runAction(async () => {
        const tm = findTeam(btn.dataset.studioDelete);
        if (!tm) return;
        const ok = await showConfirmDialog({
          title: t('modal_team_delete'),
          message: t('confirm_delete_team', { name: tm.name || tm.id }),
          confirmLabel: t('teams_btn_delete'),
          danger: true,
        });
        if (!ok) return;
        await deleteTeam(tm);
        if (cardEdit.teamId === tm.id) resetCardEdit();
        showToast(t('toast_team_deleted'), 'success');
        paint({ force: true });
        await notifyChanged(tm.id);
      })
    );
  });

  container.querySelectorAll('[data-studio-assign]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.studioAssign;
      openPickerTeamId = openPickerTeamId === id ? null : id;
      paint({ force: true });
      container.querySelector('[data-assign-picker] [data-assign-project]')?.focus();
    });
  });

  container.querySelectorAll('[data-assign-project]').forEach((btn) => {
    btn.addEventListener('click', () =>
      runAction(async () => {
        const projectId = btn.dataset.assignProject;
        const teamId = btn.dataset.assignTeam;
        openPickerTeamId = null;
        paint({ force: true });
        if (!handlers.onAssign) return;
        await handlers.onAssign(projectId, teamId);
      })
    );
  });

  const editForm = container.querySelector('form[data-team-edit]');
  if (!editForm) return;
  const teamId = editForm.dataset.teamEdit;
  const nameInp = editForm.querySelector('.team-edit-name');
  const descInp = editForm.querySelector('.team-edit-desc');
  const permSel = editForm.querySelector('.team-edit-permission');
  const syncDraft = () => {
    cardEdit.name = nameInp?.value ?? '';
    cardEdit.desc = descInp?.value ?? '';
    cardEdit.perm = permSel?.value ?? '';
    cardEdit.dirty = true;
  };
  editForm.addEventListener('input', syncDraft);
  editForm.addEventListener('change', syncDraft);
  editForm.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      resetCardEdit();
      paint({ force: true });
    }
  });
  editForm.querySelector('[data-team-edit-cancel]')?.addEventListener('click', () => {
    resetCardEdit();
    paint({ force: true });
  });
  editForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runAction(async () => {
      const saved = await saveTeamMeta(
        teamId,
        {
          name: nameInp?.value ?? '',
          description: descInp?.value ?? '',
          permission_mode: permSel?.value ?? '',
        },
        // Read when the card opened (H2); the live version only if that was unknown.
        cardEdit.version ?? teamVersion(teamId)
      );
      resetCardEdit();
      adoptOwnWrite(teamId);
      showToast(t('toast_team_saved', { name: saved?.name || '' }), 'success');
      paint({ force: true });
      await notifyChanged(teamId);
    });
  });
  editForm.querySelector('[data-seat-add]')?.addEventListener('click', () =>
    runAction(async () => {
      // Adding selects the new seat, which resets the seat editor: ask first (H3).
      if (!(await confirmDiscardIfDirty({ scope: 'editor' }))) return;
      const draft = buildNewSeatDraft(isProviderEnabled, getDefaultModel);
      const { seat } = await addSeat(teamId, draft, teamVersion(teamId));
      adoptOwnWrite(teamId);
      state.studioSelectedTeamId = teamId;
      state.studioSelectedSeatId = seat?.id || null;
      resetEditor();
      paint({ force: true });
      openDrawer();
      document.getElementById('studioAgentName')?.focus();
      await notifyChanged(teamId);
    })
  );
  editForm.querySelectorAll('[data-seat-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      runAction(async () => {
        const seat = persistent(findTeam(teamId)).find((s) => s.id === btn.dataset.seatRemove);
        if (!seat) return;
        const ok = await showConfirmDialog({
          title: t('studio_remove_agent', { name: seat.name }),
          message: t('confirm_remove_seat', { name: seat.name }),
          confirmLabel: t('teams_btn_delete'),
          danger: true,
        });
        if (!ok) return;
        await removeSeat(teamId, seat.id, teamVersion(teamId));
        adoptOwnWrite(teamId);
        if (state.studioSelectedSeatId === seat.id) state.studioSelectedSeatId = null;
        paint({ force: true });
        await notifyChanged(teamId);
      });
    });
  });
}
