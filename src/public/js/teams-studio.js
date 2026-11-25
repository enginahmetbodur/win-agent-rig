import {
  state,
  CLI_META,
  DEFAULT_MODELS,
  escapeHtml,
  getRoleIcon,
  getActiveProjectObj,
} from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export function renderTeamsStudio({
  onCreateTeam,
  onEditTeam,
  onCloneTeam,
  onDeleteTeam,
  onAssignTeamToActiveProject,
}) {
  const container = document.getElementById('teamsStudioGrid');
  if (!container) return;

  const teams = state.teams || [];
  const activeProj = getActiveProjectObj();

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
    return;
  }

  container.innerHTML = teams
    .map((tm) => {
      const seats = tm.seats || [];
      const isFocused = tm.id === state.studioSelectedTeamId;
      const isAssignedToActive = Boolean(activeProj && activeProj.team_id === tm.id);
      const assignedProjects = (state.savedProjects || []).filter((p) => p.team_id === tm.id);

      const seatsHtml = seats
        .map((s) => {
          const cli = CLI_META[s.cli] || CLI_META.agy;
          const model = s.model || DEFAULT_MODELS[s.cli] || s.cli;
          return `
            <div class="rig-surface-alt rounded-lg px-2.5 py-2 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <span class="${
                  s.is_lead ? 'text-amber-500 dark:text-amber-300' : 'rig-text-muted'
                }">${getRoleIcon(s.role, s.is_lead, 'w-3.5 h-3.5')}</span>
                <div class="min-w-0">
                  <div class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(s.name)}</div>
                  <div class="text-[11px] rig-text-muted truncate">${escapeHtml(s.role)}</div>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                ${
                  s.system_prompt
                    ? `<span class="rig-pill text-[10px]" title="${escapeHtml(
                        s.system_prompt
                      )}">${escapeHtml(t('teams_prompt_badge'))}</span>`
                    : ''
                }
                <span class="${cli.badgeClass} text-[10px]">${escapeHtml(cli.shortLabel)}</span>
                <span class="rig-pill font-mono text-[10px]">${escapeHtml(model)}</span>
              </div>
            </div>
          `;
        })
        .join('');

      const assignedBadges =
        assignedProjects.length > 0
          ? assignedProjects
              .map(
                (p) =>
                  `<span class="rig-pill text-[10px]">${icon('folder', 'w-3 h-3')}<span>${escapeHtml(
                    p.name
                  )}</span></span>`
              )
              .join('')
          : `<span class="text-[11px] rig-text-muted">${escapeHtml(t('teams_assigned_none'))}</span>`;

      return `
        <article
          data-studio-team-id="${escapeHtml(tm.id)}"
          class="rig-card p-4 flex flex-col justify-between gap-3.5 transition ${
            isFocused ? 'ring-2 ring-blue-500/40' : ''
          }"
        >
          <div class="space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <h4 class="text-sm font-bold rig-text-primary truncate">${escapeHtml(tm.name)}</h4>
                  <span class="rig-pill text-[10px]">${escapeHtml(
                    t('agent_count', { count: seats.length })
                  )}</span>
                  ${
                    isAssignedToActive
                      ? `<span class="rig-pill rig-pill-success text-[10px]">${icon(
                          'check',
                          'w-3 h-3'
                        )}<span>${escapeHtml(t('teams_currently_assigned'))}</span></span>`
                      : ''
                  }
                </div>
                ${
                  tm.description
                    ? `<p class="text-xs rig-text-muted mt-1 line-clamp-2">${escapeHtml(
                        tm.description
                      )}</p>`
                    : ''
                }
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-studio-edit="${escapeHtml(
                  tm.id
                )}" class="btn-studio-edit rig-btn rig-btn-xs" title="${escapeHtml(
        t('teams_btn_edit')
      )}">
                  ${icon('edit', 'w-3 h-3')}
                  <span>${escapeHtml(t('teams_btn_edit'))}</span>
                </button>
                <button type="button" data-studio-clone="${escapeHtml(
                  tm.id
                )}" class="btn-studio-clone rig-btn rig-btn-xs rig-btn-ghost" title="${escapeHtml(
        t('teams_btn_clone')
      )}">
                  ${icon('copy', 'w-3 h-3')}
                </button>
                <button type="button" data-studio-delete="${escapeHtml(
                  tm.id
                )}" class="btn-studio-delete rig-btn rig-btn-xs rig-btn-danger" title="${escapeHtml(
        t('teams_btn_delete')
      )}">
                  ${icon('trash', 'w-3 h-3')}
                </button>
              </div>
            </div>

            <div class="space-y-1.5 max-h-60 overflow-y-auto pr-0.5">${seatsHtml}</div>
          </div>

          <div class="pt-3 border-t rig-divider flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 flex-wrap min-w-0">${assignedBadges}</div>
            ${
              activeProj && !isAssignedToActive
                ? `<button type="button" data-studio-assign="${escapeHtml(
                    tm.id
                  )}" class="btn-studio-assign rig-btn rig-btn-xs rig-btn-primary shrink-0">
                    ${icon('link', 'w-3 h-3')}
                    <span>${escapeHtml(t('teams_assign_to_active', { name: activeProj.name }))}</span>
                  </button>`
                : ''
            }
          </div>
        </article>
      `;
    })
    .join('');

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
