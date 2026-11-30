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

function resolveSelectedStudioTeamAndSeat(teams) {
  if (!Array.isArray(teams) || teams.length === 0) {
    state.studioSelectedTeamId = null;
    state.studioSelectedSeatId = null;
    return { team: null, seat: null };
  }
  let team = teams.find((x) => x.id === state.studioSelectedTeamId) || teams[0];
  state.studioSelectedTeamId = team.id;

  const persistentSeats = (team.seats || []).filter((s) => !s.is_ephemeral);
  let seat = persistentSeats.find((s) => s.id === state.studioSelectedSeatId) || null;
  if (!seat) {
    // Also check if selected seat belongs to another team
    for (const tm of teams) {
      const match = (tm.seats || []).find((s) => !s.is_ephemeral && s.id === state.studioSelectedSeatId);
      if (match) {
        team = tm;
        state.studioSelectedTeamId = tm.id;
        seat = match;
        break;
      }
    }
  }
  if (!seat) {
    seat = persistentSeats.find((s) => !s.is_lead) || persistentSeats[0] || null;
  }
  state.studioSelectedSeatId = seat?.id || null;
  return { team, seat };
}

function renderModelOptionsHtml(cli, selectedModel = '') {
  const models = getModelsForCli(cli, selectedModel);
  const def = getDefaultModel(cli);
  const effective =
    selectedModel && models.includes(selectedModel)
      ? selectedModel
      : def && models.includes(def)
      ? def
      : models[0] || '';
  const opts = models
    .map(
      (m) =>
        `<option value="${escapeHtml(m)}" ${m === effective ? 'selected' : ''}>${escapeHtml(
          m
        )}</option>`
    )
    .join('');
  return `${opts}<option value="__custom__">${escapeHtml(t('model_custom_option'))}</option>`;
}

function renderInlineAgentEditor(team, seat, onSaveAgent) {
  const pane = document.getElementById('teamsAgentEditorPane');
  if (!pane) return;

  if (!team || !seat) {
    pane.innerHTML = `
      <div class="rig-card p-6 text-center space-y-2 text-xs rig-text-muted">
        <div class="w-10 h-10 rounded-xl mx-auto flex items-center justify-center rig-surface-alt rig-text-secondary">
          ${icon('users', 'w-5 h-5')}
        </div>
        <p class="leading-relaxed">${escapeHtml(t('editor_empty_hint'))}</p>
      </div>
    `;
    return;
  }

  let selectedCli = seat.cli || 'claude';
  const currentModel = seat.model || getDefaultModel(selectedCli);
  const leadSeat = (team.seats || []).find((s) => !s.is_ephemeral && s.is_lead);
  const availableProviders = PROVIDER_IDS.filter(
    (id) => isProviderEnabled(id) || id === selectedCli
  );

  const renderProviderPills = () =>
    availableProviders
      .map((id) => {
        const meta = CLI_META[id] || CLI_META.agy;
        const active = id === selectedCli;
        return `<button type="button" data-editor-cli="${escapeHtml(
          id
        )}" class="rig-seg-btn justify-center ${active ? 'is-active' : ''}">${escapeHtml(
          meta.shortLabel
        )}</button>`;
      })
      .join('');

  pane.innerHTML = `
    <form id="studioAgentEditorForm" class="rig-card p-5 flex flex-col gap-3.5">
      <div class="flex flex-col gap-1">
        <span class="text-[11px] font-semibold uppercase tracking-wider" style="color: var(--accent-text)">
          ${escapeHtml(t('editor_agent_eyebrow'))} · ${escapeHtml(team.name)}
        </span>
        <h2 class="rig-heading text-xl font-semibold rig-text-primary truncate" title="${escapeHtml(
          seat.name
        )}">${escapeHtml(seat.name)}</h2>
      </div>

      <label class="flex flex-col gap-1.5 text-xs font-semibold rig-text-secondary">
        <span>${escapeHtml(t('editor_role_name'))}</span>
        <input id="studioAgentName" type="text" class="rig-input" value="${escapeHtml(seat.name)}" />
      </label>

      <div class="flex flex-col gap-1.5">
        <span class="text-xs font-semibold rig-text-secondary">${escapeHtml(t('editor_provider'))}</span>
        <div id="studioEditorProviderRow" class="rig-segmented w-full grid" style="grid-template-columns: repeat(${Math.max(
          1,
          availableProviders.length
        )}, minmax(0, 1fr))">
          ${renderProviderPills()}
        </div>
      </div>

      <label class="flex flex-col gap-1.5 text-xs font-semibold rig-text-secondary">
        <span>${escapeHtml(t('editor_model'))}</span>
        <select id="studioAgentModel" class="rig-select font-mono text-xs">
          ${renderModelOptionsHtml(selectedCli, currentModel)}
        </select>
        <input id="studioAgentModelCustom" type="text" class="hidden rig-input font-mono text-xs mt-1" placeholder="${escapeHtml(
          t('model_custom_ph')
        )}" />
      </label>

      <label class="flex flex-col gap-1.5 text-xs font-semibold rig-text-secondary">
        <span>${escapeHtml(t('editor_responsibilities'))}</span>
        <textarea id="studioAgentRole" rows="2" class="rig-textarea resize-y">${escapeHtml(
          seat.role || ''
        )}</textarea>
      </label>

      <label class="flex flex-col gap-1.5 text-xs font-semibold rig-text-secondary">
        <span class="flex items-center justify-between">
          <span>${escapeHtml(t('editor_custom_prompt'))}</span>
          <span class="font-normal rig-text-muted">Markdown</span>
        </span>
        <textarea id="studioAgentPrompt" rows="7" class="rig-textarea resize-y font-mono text-xs leading-relaxed">${escapeHtml(
          seat.system_prompt || ''
        )}</textarea>
      </label>

      <label class="flex flex-col gap-1.5 text-xs font-semibold rig-text-secondary">
        <span>${escapeHtml(t('editor_reports_to'))}</span>
        <select id="studioAgentReportsTo" class="rig-select text-xs">
          <option value="__lead__" ${seat.is_lead ? 'selected' : ''}>${escapeHtml(
    t('editor_is_lead_option')
  )}</option>
          ${
            leadSeat && leadSeat.id !== seat.id
              ? `<option value="${escapeHtml(leadSeat.id)}" ${
                  !seat.is_lead ? 'selected' : ''
                }>${escapeHtml(leadSeat.name)}</option>`
              : `<option value="__worker__" ${!seat.is_lead ? 'selected' : ''}>Manager</option>`
          }
        </select>
      </label>

      <div class="flex gap-2 pt-1">
        <button id="btnStudioSaveAgent" type="submit" class="rig-btn rig-btn-primary flex-1 h-[38px]">
          ${escapeHtml(t('editor_save_agent'))}
        </button>
        <button id="btnStudioCancelAgent" type="button" class="rig-btn h-[38px] px-3.5">
          ${escapeHtml(t('cfg_cancel'))}
        </button>
      </div>
    </form>
  `;

  const providerRow = document.getElementById('studioEditorProviderRow');
  const modelSel = document.getElementById('studioAgentModel');
  const customInp = document.getElementById('studioAgentModelCustom');
  const form = document.getElementById('studioAgentEditorForm');
  const saveBtn = document.getElementById('btnStudioSaveAgent');

  providerRow?.querySelectorAll('[data-editor-cli]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedCli = btn.dataset.editorCli || 'claude';
      providerRow.querySelectorAll('[data-editor-cli]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.editorCli === selectedCli);
      });
      if (modelSel) {
        modelSel.innerHTML = renderModelOptionsHtml(selectedCli, getDefaultModel(selectedCli));
      }
      if (customInp) {
        customInp.classList.add('hidden');
        customInp.value = '';
      }
    });
  });

  modelSel?.addEventListener('change', () => {
    if (!customInp) return;
    if (modelSel.value === '__custom__') {
      customInp.classList.remove('hidden');
      customInp.focus();
    } else {
      customInp.classList.add('hidden');
    }
  });

  document.getElementById('btnStudioCancelAgent')?.addEventListener('click', () => {
    renderInlineAgentEditor(team, seat, onSaveAgent);
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!onSaveAgent) return;
    const rawModel = modelSel?.value || '';
    const customModel = (customInp?.value || '').trim();
    const resolvedModel =
      rawModel === '__custom__' ? customModel || getDefaultModel(selectedCli) : rawModel;
    const reportsVal = document.getElementById('studioAgentReportsTo')?.value || '';
    const isLead = reportsVal === '__lead__';

    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = t('modal_team_saving');
    }
    try {
      await onSaveAgent(team, {
        ...seat,
        name: document.getElementById('studioAgentName')?.value.trim() || seat.name,
        role: document.getElementById('studioAgentRole')?.value.trim() || seat.role,
        cli: selectedCli,
        model: resolvedModel,
        system_prompt: document.getElementById('studioAgentPrompt')?.value || '',
        is_lead: isLead,
      });
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = t('editor_save_agent');
      }
    }
  });
}

export function renderTeamsStudio({
  onCreateTeam,
  onEditTeam,
  onCloneTeam,
  onDeleteTeam,
  onAssignTeamToActiveProject,
  onSaveAgent,
}) {
  const container = document.getElementById('teamsStudioGrid');
  if (!container) return;

  const teams = state.teams || [];
  const activeProj = getActiveProjectObj();
  const { team: selectedTeam, seat: selectedSeat } = resolveSelectedStudioTeamAndSeat(teams);

  if (teams.length === 0) {
    container.innerHTML = `
      <div class="col-span-full rig-card p-10 text-center space-y-3">
        <div class="w-11 h-11 rounded-xl mx-auto flex items-center justify-center rig-surface-alt rig-text-secondary">
          ${icon('users', 'w-5 h-5')}
        </div>
        <div class="text-sm font-bold rig-text-primary">${escapeHtml(t('teams_studio_empty'))}</div>
        <div>
          <button type="button" id="btnStudioEmptyCreate" class="rig-btn rig-btn-primary">
            ${icon('plus', 'w-3.5 h-3.5')}
            <span>${escapeHtml(t('btn_studio_new_team'))}</span>
          </button>
        </div>
      </div>
    `;
    document.getElementById('btnStudioEmptyCreate')?.addEventListener('click', onCreateTeam);
    renderInlineAgentEditor(null, null, onSaveAgent);
    return;
  }

  container.innerHTML = teams
    .map((tm) => {
      const seats = (tm.seats || []).filter((s) => !s.is_ephemeral);
      const isFocused = tm.id === state.studioSelectedTeamId;
      const isAssignedToActive = Boolean(activeProj && activeProj.team_id === tm.id);
      const assignedProjects = (state.savedProjects || []).filter((p) => p.team_id === tm.id);

      const seatsHtml = seats
        .map((s) => {
          const cli = CLI_META[s.cli] || CLI_META.agy;
          const model = s.model || DEFAULT_MODELS[s.cli] || s.cli;
          const isSeatSel = s.id === selectedSeat?.id && tm.id === selectedTeam?.id;
          return `
            <li
              data-studio-select-team="${escapeHtml(tm.id)}"
              data-studio-select-seat="${escapeHtml(s.id)}"
              class="rig-studio-agent-row ${isSeatSel ? 'is-selected' : ''}"
            >
              <div class="${s.is_lead ? 'rig-avatar rig-avatar-lead' : 'rig-avatar'}">
                ${escapeHtml(getInitials(s.name))}
              </div>
              <div class="flex-1 min-w-0 flex flex-col gap-0.5">
                <span class="font-semibold text-xs rig-text-primary truncate">${escapeHtml(s.name)}</span>
                <span class="text-[11px] rig-text-muted truncate">${escapeHtml(s.role)}</span>
              </div>
              <div class="shrink-0 flex flex-col items-end gap-1">
                <span class="${cli.badgeClass}">${escapeHtml(cli.shortLabel)}</span>
                <span class="font-mono text-[10.5px] rig-text-secondary">${escapeHtml(model)}</span>
              </div>
            </li>
          `;
        })
        .join('');

      const footerStatus =
        assignedProjects.length > 0
          ? `<span class="rig-dot rig-dot--running shrink-0" aria-hidden="true"></span>
             <span class="truncate">${escapeHtml(
               assignedProjects.map((p) => p.name).join(', ')
             )}</span>`
          : `<span class="rig-dot rig-dot--idle shrink-0" aria-hidden="true"></span>
             <span>${escapeHtml(t('teams_assigned_none'))}</span>`;

      const subtitle =
        assignedProjects.length > 0
          ? `${t('mission_agents_count', { count: seats.length })} · ${assignedProjects
              .map((p) => p.name)
              .join(', ')}`
          : `${t('mission_agents_count', { count: seats.length })} · ${t('independent')}`;

      return `
        <section
          data-studio-team-id="${escapeHtml(tm.id)}"
          class="rig-card flex flex-col justify-between overflow-hidden transition ${
            isFocused ? 'is-focused' : ''
          }"
        >
          <div>
            <div class="p-[18px] pb-3.5 flex flex-col gap-2">
              <div class="flex items-center gap-2.5">
                <div class="w-[34px] h-[34px] rounded-[10px] flex items-center justify-center font-bold text-xs shrink-0" style="${
                  isAssignedToActive
                    ? 'background-color: var(--accent-soft); color: var(--accent-text);'
                    : 'background-color: var(--bg-surface-2); color: var(--text-secondary);'
                }">
                  ${escapeHtml(getInitials(tm.name))}
                </div>
                <div class="flex-1 min-w-0">
                  <h2 class="rig-heading text-[17px] font-semibold rig-text-primary truncate">${escapeHtml(
                    tm.name
                  )}</h2>
                  <div class="text-xs rig-text-muted truncate">${escapeHtml(subtitle)}</div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                  <button type="button" data-studio-edit="${escapeHtml(
                    tm.id
                  )}" class="btn-studio-edit rig-btn rig-btn-xs" title="${escapeHtml(
        t('teams_btn_edit')
      )}">
                    ${escapeHtml(t('teams_btn_edit'))}
                  </button>
                  <button type="button" data-studio-clone="${escapeHtml(
                    tm.id
                  )}" class="btn-studio-clone rig-btn rig-btn-xs" title="${escapeHtml(
        t('teams_btn_clone')
      )}">
                    ${icon('copy', 'w-3.5 h-3.5')}
                  </button>
                  <button type="button" data-studio-delete="${escapeHtml(
                    tm.id
                  )}" class="btn-studio-delete rig-btn rig-btn-xs rig-btn-danger" title="${escapeHtml(
        t('teams_btn_delete')
      )}">
                    ${icon('trash', 'w-3.5 h-3.5')}
                  </button>
                </div>
              </div>
              ${
                tm.description
                  ? `<p class="text-xs leading-relaxed rig-text-secondary line-clamp-2">${escapeHtml(
                      tm.description
                    )}</p>`
                  : ''
              }
            </div>

            <ul class="px-2.5 pb-2.5 space-y-0.5">${seatsHtml}</ul>
          </div>

          <div class="px-[18px] py-3 border-t rig-divider flex items-center justify-between gap-2 text-xs rig-text-muted">
            <div class="flex items-center gap-2 min-w-0">${footerStatus}</div>
            ${
              activeProj && !isAssignedToActive
                ? `<button type="button" data-studio-assign="${escapeHtml(
                    tm.id
                  )}" class="btn-studio-assign font-semibold hover:underline shrink-0" style="color: var(--accent-text)">
                    ${escapeHtml(t('teams_assign_link'))}
                  </button>`
                : isAssignedToActive
                ? `<span class="rig-pill rig-pill-success text-[10px] shrink-0">${escapeHtml(
                    t('teams_currently_assigned')
                  )}</span>`
                : ''
            }
          </div>
        </section>
      `;
    })
    .join('');

  renderInlineAgentEditor(selectedTeam, selectedSeat, onSaveAgent);

  container.querySelectorAll('[data-studio-select-seat]').forEach((row) => {
    row.addEventListener('click', () => {
      state.studioSelectedTeamId = row.dataset.studioSelectTeam || null;
      state.studioSelectedSeatId = row.dataset.studioSelectSeat || null;
      renderTeamsStudio({
        onCreateTeam,
        onEditTeam,
        onCloneTeam,
        onDeleteTeam,
        onAssignTeamToActiveProject,
        onSaveAgent,
      });
    });
  });

  container.querySelectorAll('.btn-studio-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tm = state.teams.find((x) => x.id === btn.dataset.studioEdit);
      if (tm) onEditTeam(tm);
    });
  });
  container.querySelectorAll('.btn-studio-clone').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tm = state.teams.find((x) => x.id === btn.dataset.studioClone);
      if (tm) onCloneTeam(tm);
    });
  });
  container.querySelectorAll('.btn-studio-delete').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tm = state.teams.find((x) => x.id === btn.dataset.studioDelete);
      if (tm) onDeleteTeam(tm);
    });
  });
  container.querySelectorAll('.btn-studio-assign').forEach((btn) => {
    btn.addEventListener('click', () => onAssignTeamToActiveProject(btn.dataset.studioAssign));
  });
}
