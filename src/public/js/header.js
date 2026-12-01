// Title bar: screen title, project switcher menu, runtime summary (F2-W3b).
// No import of data.js here (data.js imports this module); data functions arrive via setHeaderHandlers.
import { state, escapeHtml, getActiveProjectObj } from './state.js';
import { t } from './i18n.js';
import { fetchJson } from './api.js';
import { showToast } from './toast.js';
import { icon } from './icons.js';
import {
  openProjectModal,
  deleteSavedProject,
  openFolderBrowser,
  renderTeamSelectOptions,
  saveProjectRequest,
} from './modals.js';
import { setCenterTab } from './layout.js';

// ---------------------------------------------------------------------------
// Late-bound data handlers (main.js): { loadTeams, activateProject,
// assignTeamToProject, openSettings, loadAvailableProjects }. Every call tolerates a missing key.
// ---------------------------------------------------------------------------
let handlers = {};

export function setHeaderHandlers(next) {
  handlers = next && typeof next === 'object' ? next : {};
  // Runs before bindModalEvents(): build the menu skeleton now so modals.js binds
  // #btnNewProject / #btnEditProject inside it.
  ensureSwitcherSkeleton({ early: true });
}

// ---------------------------------------------------------------------------
// Pure helpers (tested in test/header-model.test.mjs)
// ---------------------------------------------------------------------------
const WAITING_SEAT = new Set(['WAITING_USER', 'WAITING_MANAGER']);

function seatsTone(seats = [], questions = []) {
  if (
    (questions || []).some((q) => q?.status === 'ESCALATED_TO_USER') ||
    (seats || []).some((s) => WAITING_SEAT.has(s?.status))
  ) {
    return 'waiting';
  }
  if ((seats || []).some((s) => s?.status === 'RUNNING')) return 'running';
  return 'idle';
}

function cliStatusText(name, info) {
  if (!info?.installed) return t('cli_not_installed');
  if (info?.logged_in === false) {
    return ['ollama', 'nvidia'].includes(name)
      ? info?.auth_detail || t('cli_login_needed')
      : t('cli_login_needed');
  }
  if (info?.update_available && info?.latest_version) {
    return `${t('cli_update_avail')} ↑ ${info.latest_version}`;
  }
  return t('cli_logged_in');
}

// `healthInfo` null / undefined means no health result has arrived yet: tone 'checking'.
export function buildRuntimeSummary(healthInfo, enabledClis) {
  if (healthInfo == null) return { count: 0, tone: 'checking', tooltip: '' };
  const enabledList = Array.isArray(enabledClis) ? enabledClis : null;
  const entries = Object.entries(healthInfo || {}).filter(([name, info]) => {
    if (info?.enabled === false) return false;
    return enabledList ? enabledList.includes(name) : true;
  });
  let count = 0;
  let issues = 0;
  const lines = [];
  for (const [name, info] of entries) {
    const installed = Boolean(info?.installed);
    const loggedOut = info?.logged_in === false;
    const hasUpdate = Boolean(info?.update_available && info?.latest_version);
    const ok = installed && !loggedOut;
    if (ok) count += 1;
    if (!ok || hasUpdate) issues += 1;
    const ver = info?.version ? ` v${info.version}` : '';
    const where = info?.path ? ` (${info.path})` : '';
    lines.push(`${name}${ver}: ${cliStatusText(name, info)}${where}`);
  }
  const tone = count === 0 ? 'error' : issues === 0 ? 'ok' : 'warn';
  return { count, tone, tooltip: lines.join('\n') };
}

export function buildProjectSwitcherItems(savedProjects, activeProjectId, teams) {
  const teamsById = new Map((teams || []).map((tm) => [tm.id, tm]));
  return (savedProjects || []).map((p) => {
    const team = (p.team_id && teamsById.get(p.team_id)) || p.team || null;
    const seats = p.seats?.length ? p.seats : team?.seats || [];
    return {
      id: p.id,
      name: p.name || p.id,
      path: p.project_path || '',
      teamName: team?.name || '',
      isActive: Boolean(activeProjectId) && p.id === activeProjectId,
      statusTone: seatsTone(seats),
    };
  });
}

// ---------------------------------------------------------------------------
// Screen title (Studio / Matrix / Tasks) vs. workspace group
// ---------------------------------------------------------------------------
const SCREEN_KEYS = {
  teams: ['hdr_studio_title', 'hdr_studio_sub'],
  matrix: ['hdr_matrix_title', 'hdr_matrix_sub'],
  tasks: ['hdr_tasks_title', 'hdr_tasks_sub'],
};

export function setHeaderScreen(tab) {
  const keys = SCREEN_KEYS[tab] || null; // 'graph' (Workspace) and anything unknown -> workspace group
  const wsGroup = document.getElementById('headerWorkspaceGroup');
  const screenGroup = document.getElementById('headerScreenGroup');
  wsGroup?.classList.toggle('hidden', Boolean(keys));
  screenGroup?.classList.toggle('hidden', !keys);
  if (keys) {
    const titleEl = document.getElementById('headerScreenTitle');
    const subEl = document.getElementById('headerScreenSub');
    if (titleEl) titleEl.textContent = t(keys[0]);
    if (subEl) subEl.textContent = t(keys[1]);
    closeSwitcherMenu();
  }
}

// ---------------------------------------------------------------------------
// Project switcher
// ---------------------------------------------------------------------------
const MENU_ITEM_SEL = '[role="menuitem"]:not([disabled]):not(.hidden)';

function getMenu() {
  return document.getElementById('projectSwitcherMenu');
}

function isMenuOpen() {
  const menu = getMenu();
  return Boolean(menu) && !menu.hidden && !menu.classList.contains('hidden');
}

function setMenuOpen(open, { focus = '' } = {}) {
  const menu = getMenu();
  const btn = document.getElementById('projectSwitcherBtn');
  if (!menu) return;
  menu.hidden = !open;
  menu.classList.toggle('hidden', !open);
  btn?.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    renderProjectSwitcher(); // list + team select render only while open
    const items = [...menu.querySelectorAll(MENU_ITEM_SEL)];
    const target =
      focus === 'last'
        ? items[items.length - 1]
        : menu.querySelector('[data-project-id].is-active') || items[0];
    target?.focus();
  }
}

function closeSwitcherMenu({ returnFocus = false } = {}) {
  if (!isMenuOpen()) return;
  setMenuOpen(false);
  if (returnFocus) document.getElementById('projectSwitcherBtn')?.focus();
}

// Builds the static parts of the menu once. #btnNewProject / #btnEditProject are bound by
// modals.js (bindModalEvents); buttons created after that ran carry data-late="1" and are
// handled here instead.
function ensureSwitcherSkeleton({ early = false } = {}) {
  const menu = getMenu();
  if (!menu) return null;
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-labelledby', 'projectSwitcherBtn');
  menu.classList.add('rig-switcher-menu');

  const btn = document.getElementById('projectSwitcherBtn');
  if (btn) {
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-controls', 'projectSwitcherMenu');
    if (!btn.hasAttribute('aria-expanded')) btn.setAttribute('aria-expanded', 'false');
  }

  if (!document.getElementById('projectSwitcherList')) {
    menu.insertAdjacentHTML(
      'afterbegin',
      `<div id="projectSwitcherList" class="rig-switcher-list" role="group"></div>`
    );
  }
  // Footer: reuse the one index.html ships (it holds #btnNewProject / #btnEditProject).
  let footer =
    document.getElementById('projectSwitcherFooter') ||
    menu.querySelector('.rig-project-menu-footer');
  if (!footer) {
    const newBtnParent = document.getElementById('btnNewProject')?.parentElement;
    footer = newBtnParent && newBtnParent !== menu && menu.contains(newBtnParent) ? newBtnParent : null;
  }
  if (!footer) {
    menu.insertAdjacentHTML(
      'beforeend',
      `<div id="projectSwitcherFooter" class="rig-switcher-footer" role="none"></div>`
    );
    footer = document.getElementById('projectSwitcherFooter');
  }
  footer.setAttribute('role', 'none');
  footer.classList.add('rig-switcher-footer');
  if (!document.getElementById('projectTeamSelect')) {
    footer.insertAdjacentHTML(
      'beforebegin',
      `<div class="rig-switcher-section" role="none">
        <label for="projectTeamSelect" class="rig-switcher-label" data-i18n="hdr_assigned_team">${escapeHtml(
          t('hdr_assigned_team')
        )}</label>
        <select id="projectTeamSelect" data-assign-team class="rig-select rig-switcher-select"></select>
      </div>`
    );
  }
  if (!menu.querySelector('[data-change-dir]')) {
    footer.insertAdjacentHTML(
      'beforeend',
      `<button type="button" id="btnSwitcherChangeDir" role="menuitem" data-change-dir class="rig-switcher-action">
        ${icon('folder', 'rig-switcher-icon')}<span data-i18n="hdr_change_dir">${escapeHtml(
          t('hdr_change_dir')
        )}</span>
      </button>`
    );
  }
  const late = early ? '' : ' data-late="1"';
  const placeButton = (id, html) => {
    const existing = document.getElementById(id);
    if (existing) {
      if (!menu.contains(existing)) footer.appendChild(existing); // moving keeps listeners
      existing.setAttribute('role', 'menuitem');
      return;
    }
    footer.insertAdjacentHTML('beforeend', html);
  };
  placeButton(
    'btnEditProject',
    `<button type="button" id="btnEditProject" role="menuitem"${late} class="rig-switcher-action">
      ${icon('settings', 'rig-switcher-icon')}<span data-i18n="btn_project_settings">${escapeHtml(
        t('btn_project_settings')
      )}</span>
    </button>`
  );
  placeButton(
    'btnNewProject',
    `<button type="button" id="btnNewProject" role="menuitem"${late} class="rig-switcher-action rig-switcher-action--primary">
      ${icon('plus', 'rig-switcher-icon')}<span data-i18n="btn_new_project">${escapeHtml(
        t('btn_new_project')
      )}</span>
    </button>`
  );
  return menu;
}

function activeTone() {
  const team = state.teamData?.team || null;
  if (!team) return 'idle';
  return seatsTone(team.seats || [], state.teamData?.questions || []);
}

export function renderProjectSwitcher() {
  const activeProj = getActiveProjectObj();
  const team = state.teamData?.team || null;

  const titleEl = document.getElementById('activeProjectTitle');
  if (titleEl) titleEl.textContent = activeProj ? activeProj.name : team ? team.name : '-';
  const dot = document.getElementById('activeProjectStatusDot');
  if (dot) dot.className = `rig-dot rig-dot--${activeTone()}`;
  const switcherBtn = document.getElementById('projectSwitcherBtn');
  if (switcherBtn) {
    switcherBtn.title = activeProj?.project_path || '';
    switcherBtn.setAttribute(
      'aria-label',
      `${t('project_switcher_title')}: ${activeProj?.name || team?.name || '-'}`
    );
  }

  const branchEl = document.getElementById('activeProjectBranch');
  if (branchEl) {
    const branch = String(activeProj?.branch || '').trim();
    branchEl.classList.toggle('hidden', !branch);
    branchEl.innerHTML = branch
      ? `<svg class="rig-branch-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="2.5"></circle><circle cx="6" cy="18" r="2.5"></circle><circle cx="18" cy="8" r="2.5"></circle><path d="M6 8.5v7M18 10.5c0 4-6 3-11 6"></path></svg><span>${escapeHtml(
          branch
        )}</span>`
      : '';
    branchEl.title = branch ? t('hdr_branch_title', { branch }) : '';
  }

  const menu = ensureSwitcherSkeleton();
  if (!menu) return;

  const editProjBtn = document.getElementById('btnEditProject');
  if (editProjBtn) editProjBtn.disabled = !activeProj;
  const changeDirBtn = menu.querySelector('[data-change-dir]');
  if (changeDirBtn) changeDirBtn.disabled = !activeProj && !team;

  // The list and the team select render only while the menu is open (setMenuOpen renders on
  // open), so frequent realtime re-renders never rebuild a closed menu or collapse an open select.
  if (!isMenuOpen()) return;

  // Keep keyboard focus across re-renders (realtime events re-render while the menu is open).
  const focused = menu.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = focused
    ? ['data-project-id', 'data-edit-project', 'data-delete-project']
        .map((attr) => (focused.hasAttribute(attr) ? attrSelector(attr, focused.getAttribute(attr)) : ''))
        .find(Boolean) || ''
    : '';

  const list = document.getElementById('projectSwitcherList');
  if (list) {
    const items = buildProjectSwitcherItems(
      state.savedProjects,
      state.activeProjectId,
      state.teams
    ).map((it) => (it.isActive && team ? { ...it, statusTone: activeTone() } : it));
    list.innerHTML = items.length
      ? items
          .map((it) => {
            const id = escapeHtml(it.id);
            const name = escapeHtml(it.name);
            const shortPath = escapeHtml(it.path.replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~\\'));
            return `<div class="rig-switcher-row${it.isActive ? ' is-active' : ''}" role="none">
              <button type="button" role="menuitem" data-project-id="${id}" class="rig-switcher-item${
                it.isActive ? ' is-active' : ''
              }" ${it.isActive ? 'aria-current="true"' : ''} title="${escapeHtml(it.path)}">
                <span class="rig-dot rig-dot--${it.statusTone}" aria-hidden="true"></span>
                <span class="rig-switcher-item-text">
                  <span class="rig-switcher-item-name">${name}</span>
                  <span class="rig-switcher-item-meta">${shortPath || '-'}</span>
                </span>
                <span class="rig-switcher-item-team${it.teamName ? '' : ' is-empty'}">${escapeHtml(
                  it.teamName || t('unassigned_team')
                )}</span>
              </button>
              <button type="button" role="menuitem" data-edit-project="${id}" class="rig-switcher-icon-btn" title="${escapeHtml(
                t('btn_project_settings')
              )}" aria-label="${escapeHtml(`${t('btn_project_settings')}: ${it.name}`)}">${icon(
                'settings',
                'rig-switcher-icon'
              )}</button>
              <button type="button" role="menuitem" data-delete-project="${id}" class="rig-switcher-icon-btn is-danger" title="${escapeHtml(
                t('modal_proj_delete')
              )}" aria-label="${escapeHtml(`${t('modal_proj_delete')}: ${it.name}`)}">${icon(
                'trash',
                'rig-switcher-icon'
              )}</button>
            </div>`;
          })
          .join('')
      : `<div class="rig-switcher-empty" role="none">${escapeHtml(t('dock_projects_empty'))}</div>`;
  }

  const teamSel = document.getElementById('projectTeamSelect');
  if (teamSel && document.activeElement !== teamSel) {
    const selectedTeamId = activeProj ? activeProj.team_id || '' : team?.id || '';
    teamSel.innerHTML = renderTeamSelectOptions(selectedTeamId);
    teamSel.value = selectedTeamId;
    teamSel.disabled = !activeProj && (state.teams || []).length === 0;
  }

  if (focusKey) menu.querySelector(focusKey)?.focus();
}

async function activateProject(projectId) {
  const proj = (state.savedProjects || []).find((x) => x.id === projectId);
  if (!proj) return;
  state.activeProjectId = proj.id;
  try {
    await fetchJson(`/api/saved-projects/${proj.id}/activate`, {
      method: 'POST',
      body: JSON.stringify({ team_id: proj.team_id || '' }),
    });
  } catch {}
  try {
    // data.js activateProject: the project's team, or none (never the previous project's team).
    await handlers.activateProject?.(proj.id);
  } catch (err) {
    showToast(err.message, 'error');
  }
  if (state.centerTab !== 'graph') setCenterTab('graph');
}

/** `[attr="value"]` with the value escaped (CSS.escape; a minimal fallback where it is missing). */
export function attrSelector(attr, value) {
  const v = String(value ?? '');
  const esc =
    typeof globalThis.CSS?.escape === 'function'
      ? globalThis.CSS.escape(v)
      : v.replace(/[\\"]/g, (ch) => `\\${ch}`);
  return `[${attr}="${esc}"]`;
}

/**
 * "Change directory": with a team, POST /api/teams/:id/project; without one, re-post the saved
 * project. Both go through saveProjectRequest, so a folder inside another repository asks first.
 */
export function changeDirectoryRequest(
  { teamId, projectId, activeProj, selectedPath },
  { send = fetchJson, confirm } = {}
) {
  const opts = confirm ? { confirm } : {};
  if (teamId) {
    return saveProjectRequest(
      { project_path: selectedPath, project_id: projectId || '' },
      {
        ...opts,
        send: (b) => send(`/api/teams/${teamId}/project`, { method: 'POST', body: JSON.stringify(b) }),
      }
    );
  }
  if (!activeProj) return Promise.resolve(null);
  return saveProjectRequest(
    {
      id: activeProj.id,
      name: activeProj.name,
      project_path: selectedPath,
      team_id: activeProj.team_id || '',
      use_worktrees: activeProj.use_worktrees,
    },
    { ...opts, send: (b) => send('/api/saved-projects', { method: 'POST', body: JSON.stringify(b) }) }
  );
}

function changeProjectDirectory() {
  const activeProj = getActiveProjectObj();
  if (!activeProj && !state.activeTeamId) return;
  const currentPath = activeProj?.project_path || state.teamData?.team?.project_path || '';
  openFolderBrowser(currentPath, async (selectedPath) => {
    try {
      await changeDirectoryRequest({
        teamId: state.activeTeamId,
        projectId: state.activeProjectId,
        activeProj,
        selectedPath,
      });
      await handlers.loadAvailableProjects?.();
      await handlers.loadTeams?.(state.activeTeamId, state.activeProjectId);
      showToast(t('toast_dir_updated'), 'success');
    } catch (err) {
      showToast(t('toast_dir_update_failed', { error: err.message }), 'error');
    }
  });
}

async function onTeamSelectChange(nextTeamId) {
  if (state.activeProjectId) {
    await handlers.assignTeamToProject?.(state.activeProjectId, nextTeamId);
  } else if (nextTeamId) {
    state.activeTeamId = nextTeamId;
    await handlers.loadTeams?.(nextTeamId, null);
  }
}

function onMenuClick(e) {
  const findProj = (pid) => (state.savedProjects || []).find((x) => x.id === pid);
  const editBtn = e.target.closest('[data-edit-project]');
  if (editBtn) {
    const proj = findProj(editBtn.dataset.editProject);
    closeSwitcherMenu();
    if (proj) openProjectModal('edit', proj);
    return;
  }
  const delBtn = e.target.closest('[data-delete-project]');
  if (delBtn) {
    const proj = findProj(delBtn.dataset.deleteProject);
    closeSwitcherMenu();
    if (proj) deleteSavedProject(proj);
    return;
  }
  const row = e.target.closest('[data-project-id]');
  if (row) {
    closeSwitcherMenu({ returnFocus: true });
    activateProject(row.dataset.projectId);
    return;
  }
  if (e.target.closest('[data-change-dir]')) {
    closeSwitcherMenu();
    changeProjectDirectory();
    return;
  }
  const lateBtn = e.target.closest('[data-late="1"]');
  if (lateBtn?.id === 'btnNewProject') openProjectModal('new');
  else if (lateBtn?.id === 'btnEditProject') openProjectModal('edit');
  if (e.target.closest('[role="menuitem"]')) closeSwitcherMenu();
}

function onMenuKeydown(e) {
  const menu = getMenu();
  if (!menu) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeSwitcherMenu({ returnFocus: true });
    return;
  }
  if (e.target.tagName === 'SELECT') return; // the team select keeps its own arrow keys
  const items = [...menu.querySelectorAll(MENU_ITEM_SEL)];
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement);
  let next = null;
  if (e.key === 'ArrowDown') next = items[(idx + 1) % items.length];
  else if (e.key === 'ArrowUp') next = items[(idx - 1 + items.length) % items.length];
  else if (e.key === 'Home') next = items[0];
  else if (e.key === 'End') next = items[items.length - 1];
  else if (e.key === 'Tab') closeSwitcherMenu();
  if (next) {
    e.preventDefault();
    next.focus();
  }
}

// ---------------------------------------------------------------------------
// Runtime summary (#runtimeSummary replaces the old #cliBadges)
// ---------------------------------------------------------------------------
// Never replaces the container's innerHTML: #wsBadge (owned by ws.js) lives inside it.
function ensureRuntimeSummaryParts(container) {
  let text = container.querySelector('.rig-runtime-summary-text, .rig-runtime-text');
  if (!text) {
    container.insertAdjacentHTML('beforeend', `<span class="rig-runtime-summary-text"></span>`);
    text = container.querySelector('.rig-runtime-summary-text');
  }
  let dot = container.querySelector('.rig-runtime-dot');
  if (!dot) {
    text.insertAdjacentHTML('beforebegin', `<span class="rig-runtime-dot" aria-hidden="true"></span>`);
    dot = container.querySelector('.rig-runtime-dot');
  }
  return { dot, text };
}

// Name kept: the smoke test and data.js/main.js refer to renderCliBadges.
export function renderCliBadges() {
  const container = document.getElementById('runtimeSummary');
  if (!container) return;
  // null until loadHealth has stored its first result: show "checking", not "0 runtimes ready".
  const health = state.cliHealthLoaded ? state.cliHealth || {} : null;
  const enabled = Object.keys(health || {}).filter(
    (name) => state.config?.providers?.[name]?.enabled !== false
  );
  const summary = buildRuntimeSummary(health, enabled);
  const { dot, text } = ensureRuntimeSummaryParts(container);
  container.classList.add('rig-runtime-summary');
  container.dataset.tone = summary.tone;
  dot.dataset.tone = summary.tone;
  const label =
    summary.tone === 'checking'
      ? t('runtimes_checking')
      : t('runtimes_ready', { count: summary.count });
  text.textContent = label;
  container.title = summary.tooltip || label;
  container.setAttribute('aria-label', `${label}. ${t('hdr_runtime_open_settings')}`);
}

// ---------------------------------------------------------------------------
// Header bar (called by renderAll and realtime events)
// ---------------------------------------------------------------------------
export function renderHeaderBar() {
  const team = state.teamData?.team || null;
  const tasks = state.teamData?.tasks || [];
  const questions = state.teamData?.questions || [];
  const seats = team?.seats || [];
  const activeProj = getActiveProjectObj();

  setHeaderScreen(state.centerTab || 'graph');
  renderProjectSwitcher();

  const stopTeamBtn = document.getElementById('btnStopTeam');
  if (stopTeamBtn) stopTeamBtn.disabled = !team;

  const summaryEl = document.getElementById('statsSummary');
  if (summaryEl) {
    const activeTasks = tasks.filter(
      (tk) => tk.status === 'IN_PROGRESS' || tk.status === 'BLOCKED_MANAGER'
    ).length;
    const openQuestions = questions.filter((q) => q.status !== 'ANSWERED').length;
    summaryEl.textContent = team
      ? `${seats.length} Nodes (${team.name}) • ${activeTasks} Active Tasks • ${openQuestions} Open Questions`
      : activeProj
      ? `${activeProj.name} • ${t('unassigned_team')}`
      : '0 Nodes';
  }
  const countTab = document.getElementById('taskCountTab');
  if (countTab) countTab.textContent = String(tasks.length + questions.length);
}

// ---------------------------------------------------------------------------
// Event wiring (once)
// ---------------------------------------------------------------------------
let headerEventsBound = false;

export function bindHeaderEvents() {
  if (headerEventsBound) return;
  headerEventsBound = true;
  ensureSwitcherSkeleton();

  const btn = document.getElementById('projectSwitcherBtn');
  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(!isMenuOpen());
  });
  btn?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setMenuOpen(true, { focus: e.key === 'ArrowUp' ? 'last' : '' });
    }
  });

  const menu = getMenu();
  menu?.addEventListener('click', onMenuClick);
  menu?.addEventListener('keydown', onMenuKeydown);
  menu?.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-assign-team]');
    if (sel) onTeamSelectChange(sel.value);
  });

  // pointerdown too: a title-bar press starts an OS window drag that swallows the click.
  const closeOnOutside = (e) => {
    if (!isMenuOpen()) return;
    if (e.target.closest?.('#projectSwitcherMenu, #projectSwitcherBtn')) return;
    closeSwitcherMenu();
  };
  document.addEventListener('pointerdown', closeOnOutside, { capture: true });
  document.addEventListener('click', closeOnOutside);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isMenuOpen()) return;
    // One layer per Escape press: an open modal sits above the menu and closes first.
    if (document.querySelector('.rig-modal-backdrop:not(.hidden)')) return;
    closeSwitcherMenu({ returnFocus: true });
  });

  const runtime = document.getElementById('runtimeSummary');
  if (runtime) {
    if (runtime.tagName !== 'BUTTON') {
      runtime.setAttribute('role', 'button');
      if (!runtime.hasAttribute('tabindex')) runtime.tabIndex = 0;
    }
    const openProviders = () => {
      state.configTab = 'providers';
      handlers.openSettings?.('providers');
    };
    runtime.addEventListener('click', openProviders);
    runtime.addEventListener('keydown', (e) => {
      if (runtime.tagName === 'BUTTON') return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openProviders();
      }
    });
  }
}
