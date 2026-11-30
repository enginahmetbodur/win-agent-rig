// Left dock: projects and teams lists (moved verbatim from main.js; temporary module).
import { fetchJson } from './api.js';
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { openTeamModal, openProjectModal, deleteSavedProject } from './modals.js';
import { loadTeamState, updateNavCounters } from './data.js';
import { setCenterTab } from './layout.js';

// Late-bound: main.js registers its renderAll at start-up.
let renderAll = () => {};

export function setDockRenderAll(fn) {
  renderAll = fn;
}

export function renderProjectsDock() {
  const container = document.getElementById('projectsDockList');
  if (!container) return;

  const projectsList = state.savedProjects || [];
  updateNavCounters();

  if (projectsList.length === 0) {
    container.innerHTML = `<div class="rig-surface-alt text-xs rig-text-muted text-center py-4 px-2.5 rounded-xl border-dashed">${escapeHtml(
      t('dock_projects_empty')
    )}</div>`;
    return;
  }

  container.innerHTML = projectsList
    .map((p) => {
      const isActive = p.id === state.activeProjectId;
      const assignedTeam = state.teams.find((tm) => tm.id === p.team_id) || p.team || null;
      const seats = p.seats?.length ? p.seats : assignedTeam?.seats || [];
      const shortPath = String(p.project_path || '').replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~\\');

      return `
        <div data-project-id="${escapeHtml(p.id)}" class="dock-project-card rig-dock-card ${
        isActive ? 'is-active' : ''
      }">
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="w-1.5 h-1.5 rounded-full shrink-0 ${
                isActive ? 'bg-blue-500' : 'bg-slate-400'
              }"></span>
              <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(
                p.name
              )}</span>
            </div>
            <div class="flex items-center gap-0.5 shrink-0">
              <button type="button" data-edit-project="${escapeHtml(
                p.id
              )}" class="btn-dock-edit-proj rig-btn rig-btn-xs rig-btn-ghost !p-1" title="${escapeHtml(
        t('btn_project_settings')
      )}">
                ${icon('settings', 'w-3 h-3')}
              </button>
              <button type="button" data-delete-project="${escapeHtml(
                p.id
              )}" class="btn-dock-del-proj rig-btn rig-btn-xs rig-btn-ghost hover:!text-rose-500 !p-1" title="${escapeHtml(
        t('modal_proj_delete')
      )}">
                ${icon('trash', 'w-3 h-3')}
              </button>
            </div>
          </div>
          <div class="text-[11px] rig-text-muted font-mono truncate mt-0.5" title="${escapeHtml(
            p.project_path
          )}">
            ${escapeHtml(shortPath)}
          </div>
          <div class="mt-1.5 pt-1.5 border-t rig-divider flex items-center justify-between gap-1 text-[10.5px]">
            <span class="${
              assignedTeam ? 'font-semibold' : 'rig-text-muted italic'
            } truncate" style="${assignedTeam ? 'color: var(--accent-text)' : ''}">
              ${escapeHtml(assignedTeam ? assignedTeam.name : t('unassigned_team'))}
            </span>
            <span class="rig-text-muted shrink-0">${escapeHtml(
              assignedTeam ? t('agent_count', { count: seats.length || assignedTeam?.seat_count || 0 }) : '-'
            )}</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.dock-project-card').forEach((card) => {
    card.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-dock-edit-proj, .btn-dock-del-proj')) return;
      const pid = card.dataset.projectId;
      const proj = state.savedProjects.find((x) => x.id === pid);
      if (!proj) return;
      state.activeProjectId = proj.id;
      try {
        await fetchJson(`/api/saved-projects/${proj.id}/activate`, {
          method: 'POST',
          body: JSON.stringify({ team_id: proj.team_id || '' }),
        });
      } catch {}
      if (proj.team_id && state.teams.some((tm) => tm.id === proj.team_id)) {
        state.activeTeamId = proj.team_id;
        await loadTeamState(proj.team_id, proj.id);
      } else {
        state.activeTeamId = null;
        state.teamData = null;
        state.selectedSeatId = null;
        renderAll();
      }
      if (state.centerTab !== 'graph') setCenterTab('graph');
    });
  });

  container.querySelectorAll('.btn-dock-edit-proj').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proj = state.savedProjects.find((x) => x.id === btn.dataset.editProject);
      if (proj) openProjectModal('edit', proj);
    });
  });

  container.querySelectorAll('.btn-dock-del-proj').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proj = state.savedProjects.find((x) => x.id === btn.dataset.deleteProject);
      if (proj) deleteSavedProject(proj);
    });
  });
}

export function renderTeamsDock() {
  const container = document.getElementById('teamsDockList');
  if (!container) return;
  updateNavCounters();

  if (state.teams.length === 0) {
    container.innerHTML = `<div class="rig-surface-alt text-xs rig-text-muted text-center py-4 px-2.5 rounded-xl border-dashed">${escapeHtml(
      t('dock_teams_empty')
    )}</div>`;
    return;
  }

  container.innerHTML = state.teams
    .map((tm) => {
      const isFocused =
        state.centerTab === 'teams'
          ? tm.id === state.studioSelectedTeamId
          : tm.id === state.activeTeamId;
      const seats = tm.seats || [];
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const assignedCount = state.savedProjects.filter((p) => p.team_id === tm.id).length;

      return `
        <div data-team-id="${escapeHtml(tm.id)}" class="dock-team-card rig-dock-card ${
        isFocused ? 'is-active' : ''
      }">
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="rig-text-secondary">${icon('users', 'w-3.5 h-3.5')}</span>
              <span class="text-xs font-semibold rig-text-primary truncate">${escapeHtml(
                tm.name
              )}</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <span class="rig-pill text-[10px]">${seats.length}</span>
              <button type="button" data-edit-team="${escapeHtml(
                tm.id
              )}" class="btn-dock-edit-team rig-btn rig-btn-xs rig-btn-ghost !p-1" title="${escapeHtml(
        t('teams_btn_edit')
      )}">
                ${icon('edit', 'w-3 h-3')}
              </button>
            </div>
          </div>
          <div class="mt-1 flex items-center justify-between gap-2 text-[10.5px] rig-text-muted">
            <span class="truncate">${escapeHtml(lead ? lead.name.split('(')[0].trim() : '-')}</span>
            <span class="shrink-0 font-medium" style="${
              assignedCount > 0 ? 'color: var(--accent-text)' : ''
            }">
              ${escapeHtml(
                assignedCount > 0
                  ? t('in_projects_count', { count: assignedCount })
                  : t('independent')
              )}
            </span>
          </div>
        </div>
      `;
    })
    .join('');

  // Clicking an independent team opens Teams Studio focused on that team WITHOUT hijacking the active project!
  container.querySelectorAll('.dock-team-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-dock-edit-team')) return;
      const tid = card.dataset.teamId;
      if (!tid) return;
      state.studioSelectedTeamId = tid;
      setCenterTab('teams');
      renderTeamsDock();
    });
  });

  container.querySelectorAll('.btn-dock-edit-team').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const teamObj = state.teams.find((x) => x.id === btn.dataset.editTeam);
      if (teamObj) openTeamModal('edit', teamObj);
    });
  });
}
