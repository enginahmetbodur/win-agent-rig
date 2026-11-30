import { fetchJson } from './api.js';
import { state, escapeHtml, getActiveProjectObj } from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { showToast, showConfirmDialog } from './toast.js';
import { pushSessionActivity } from './inbox.js';
import { createTeamFromTemplate, errorMessage } from './teams-service.js';
import { trapFocus } from './focus-trap.js';

// Focus traps of the open dialogs (M4); null while closed.
let releaseProjectTrap = null;
let releaseFolderTrap = null;

function showProjectModal(modal) {
  if (!modal) return;
  modal.classList.remove('hidden');
  if (!releaseProjectTrap) {
    releaseProjectTrap = trapFocus(modal, {
      initialFocus: () => document.getElementById('formProjName'),
      onEscape: closeProjectModal,
    });
  }
}

function closeProjectModal() {
  document.getElementById('projectModal')?.classList.add('hidden');
  const release = releaseProjectTrap;
  releaseProjectTrap = null;
  release?.();
}

let fbCurrentData = null;
let fbOnSelectCallback = null;
let onDataChangedCb = async () => {};
let isSavingProject = false;
let isCreatingTeamInProjectModal = false;

export function setModalsRefreshHandler(fn) {
  onDataChangedCb = fn || (async () => {});
}

function showModalError(elId, msg) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

async function resolveDefaultProjectDir() {
  const activeProj = getActiveProjectObj();
  const baseFromActive = activeProj?.project_path || state.availableProjects[0]?.path || '';
  if (baseFromActive) {
    const sep = baseFromActive.includes('\\') ? '\\' : '/';
    const parts = baseFromActive.split(/[\\/]/).filter(Boolean);
    if (parts.length > 1) {
      parts.pop();
      const parent = baseFromActive.startsWith('/') ? `/${parts.join(sep)}` : parts.join(sep);
      return `${parent}${sep}NewProject-${state.savedProjects.length + 1}`;
    }
  }
  try {
    const fsData = await fetchJson('/api/fs/browse');
    if (fsData?.current_path) {
      const sep = fsData.current_path.includes('\\') ? '\\' : '/';
      return `${fsData.current_path.replace(/[\\/]+$/, '')}${sep}NewProject-${
        state.savedProjects.length + 1
      }`;
    }
  } catch {}
  return `./workspace-project-${state.savedProjects.length + 1}`;
}

export function renderTeamSelectOptions(selectedTeamId = '') {
  const unassigned = `<option value="" ${!selectedTeamId ? 'selected' : ''}>${escapeHtml(
    t('team_unassigned_opt')
  )}</option>`;
  const teamOpts = (state.teams || [])
    .map((tm) => {
      const seatCount = (tm.seats || []).filter((s) => !s.is_ephemeral).length;
      const label = seatCount > 0 ? `${tm.name} (${seatCount})` : tm.name;
      return `<option value="${escapeHtml(tm.id)}" ${
        tm.id === selectedTeamId ? 'selected' : ''
      }>${escapeHtml(label)}</option>`;
    })
    .join('');
  return `${unassigned}${teamOpts}`;
}

// Project modal "+ New Team": creates a team from the template without leaving the modal,
// selects it in #formProjTeamSelect and points the user to Teams Studio for editing.
async function createTeamInProjectModal() {
  if (isCreatingTeamInProjectModal) return;
  isCreatingTeamInProjectModal = true;
  const btn = document.getElementById('btnQuickNewTeamFromProject');
  if (btn) btn.disabled = true;
  showModalError('projectModalError', '');
  try {
    const team = await createTeamFromTemplate();
    if (!team?.id) return;
    await onDataChangedCb({ keepProjectTeamUnchanged: true });
    const projSelect = document.getElementById('formProjTeamSelect');
    if (projSelect) {
      projSelect.innerHTML = renderTeamSelectOptions(team.id);
      projSelect.value = team.id;
    }
    showToast(t('toast_team_created_in_studio', { name: team.name || team.id }), 'success');
  } catch (err) {
    const msg = errorMessage(err);
    showModalError('projectModalError', msg);
    showToast(msg, 'error');
  } finally {
    isCreatingTeamInProjectModal = false;
    if (btn) btn.disabled = false;
  }
}

export async function openProjectModal(mode = 'new', targetProj = null) {
  const modal = document.getElementById('projectModal');
  const titleEl = document.getElementById('projectModalTitle');
  const delBtn = document.getElementById('btnDeleteProject');
  const teamSelect = document.getElementById('formProjTeamSelect');
  const currentProj = targetProj || getActiveProjectObj();
  showModalError('projectModalError', '');

  if (mode === 'edit' && currentProj) {
    titleEl.textContent = `${t('modal_proj_title')}: ${currentProj.name}`;
    document.getElementById('formProjId').value = currentProj.id;
    document.getElementById('formProjName').value = currentProj.name;
    document.getElementById('formProjPath').value = currentProj.project_path;
    document.getElementById('formProjWorktrees').checked = Boolean(currentProj.use_worktrees);
    const validTeam =
      currentProj.team_id && state.teams.some((tm) => tm.id === currentProj.team_id)
        ? currentProj.team_id
        : '';
    teamSelect.innerHTML = renderTeamSelectOptions(validTeam);
    teamSelect.value = validTeam;
    delBtn.classList.remove('hidden');
  } else {
    titleEl.textContent = t('modal_proj_title');
    document.getElementById('formProjId').value = '';
    document.getElementById('formProjName').value = `New Project #${state.savedProjects.length + 1}`;
    document.getElementById('formProjPath').value = '';
    document.getElementById('formProjWorktrees').checked = true;
    const defaultTeamId =
      state.activeTeamId && state.teams.some((tm) => tm.id === state.activeTeamId)
        ? state.activeTeamId
        : '';
    teamSelect.innerHTML = renderTeamSelectOptions(defaultTeamId);
    teamSelect.value = defaultTeamId;
    delBtn.classList.add('hidden');
    showProjectModal(modal);
    const resolvedDir = await resolveDefaultProjectDir();
    const pathEl = document.getElementById('formProjPath');
    if (pathEl && !pathEl.value.trim()) {
      pathEl.value = resolvedDir;
    }
    return;
  }

  showProjectModal(modal);
}

const NESTED_REPO_CODE = 'project_inside_other_repo';

/**
 * Pure: the server refused a project folder that lies inside another git repository. api.js
 * fetchJson keeps only the server message (no `code`), so the `allow_nested_repo` token in that
 * message is the fallback.
 */
export function isNestedRepoError(err) {
  if (!err) return false;
  if (err.code === NESTED_REPO_CODE) return true;
  return /\ballow_nested_repo\b/.test(String(err.message || ''));
}

function confirmNestedRepo() {
  return showConfirmDialog({
    title: t('confirm_nested_repo_title'),
    message: t('confirm_nested_repo_message'),
    confirmLabel: t('confirm_nested_repo_ok'),
    danger: false,
  });
}

/**
 * POST /api/saved-projects. A nested-repository refusal asks the user once; on confirm the same
 * body is sent again with `allow_nested_repo: true`, on cancel the original error is rethrown.
 */
export async function saveProjectRequest(
  body,
  {
    send = (b) => fetchJson('/api/saved-projects', { method: 'POST', body: JSON.stringify(b) }),
    confirm = confirmNestedRepo,
  } = {}
) {
  try {
    return await send(body);
  } catch (err) {
    if (body?.allow_nested_repo || !isNestedRepoError(err)) throw err;
    if (!(await confirm())) throw err;
    return send({ ...body, allow_nested_repo: true });
  }
}

async function saveProjectFromModal() {
  if (isSavingProject) return;
  showModalError('projectModalError', '');

  const id = document.getElementById('formProjId').value.trim();
  const name = document.getElementById('formProjName').value.trim();
  const project_path = document.getElementById('formProjPath').value.trim();
  const team_id = document.getElementById('formProjTeamSelect').value;
  const use_worktrees = document.getElementById('formProjWorktrees').checked;

  if (!name || !project_path) {
    showModalError('projectModalError', 'Please provide both a project name and directory path.');
    return;
  }

  const saveBtn = document.getElementById('btnSaveProject');
  isSavingProject = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = t('modal_proj_saving');
  }

  try {
    const res = await saveProjectRequest({
      id: id || undefined,
      name,
      project_path,
      team_id,
      use_worktrees,
    });
    closeProjectModal();
    pushSessionActivity({ kind: 'project_saved', actorName: res.project?.name || name, refId: res.project?.id || '' });
    await onDataChangedCb({
      preferTeamId: team_id || null,
      preferProjectId: res.project?.id,
    });
    showToast(t('toast_project_saved', { name: res.project?.name || name }), 'success');
  } catch (err) {
    showModalError('projectModalError', err.message);
    showToast(err.message, 'error');
  } finally {
    isSavingProject = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = t('modal_proj_save');
    }
  }
}

export async function deleteSavedProject(projObj) {
  if (!projObj?.id) return false;
  const ok = await showConfirmDialog({
    title: t('modal_proj_delete'),
    message: t('confirm_delete_project', { name: projObj.name || projObj.id }),
    confirmLabel: t('modal_proj_delete'),
    danger: true,
  });
  if (!ok) return false;

  try {
    await fetchJson(`/api/saved-projects/${projObj.id}`, { method: 'DELETE' });
  } catch (err) {
    showToast(err.message, 'error');
    return false;
  }
  if (state.activeProjectId === projObj.id) {
    state.activeProjectId = null;
  }
  closeProjectModal();
  await onDataChangedCb({ preferProjectId: state.activeProjectId });
  showToast(t('toast_project_deleted'), 'success');
  return true;
}

export async function openFolderBrowser(initialPath, onSelect) {
  fbOnSelectCallback = onSelect;
  const filterInp = document.getElementById('fbFilterInput');
  if (filterInp) filterInp.value = '';
  document.getElementById('fbNewFolderRow')?.classList.add('hidden');
  const modal = document.getElementById('folderBrowserModal');
  modal?.classList.remove('hidden');
  if (modal && !releaseFolderTrap) {
    releaseFolderTrap = trapFocus(modal, {
      initialFocus: () => document.getElementById('fbPathInput'),
      onEscape: closeFolderBrowser,
    });
  }
  await navigateFolderBrowser(initialPath || '');
}

function closeFolderBrowser() {
  document.getElementById('folderBrowserModal')?.classList.add('hidden');
  document.getElementById('fbNewFolderRow')?.classList.add('hidden');
  fbOnSelectCallback = null;
  const release = releaseFolderTrap;
  releaseFolderTrap = null;
  release?.();
}

async function navigateFolderBrowser(targetPath) {
  try {
    const data = await fetchJson(`/api/fs/browse?path=${encodeURIComponent(targetPath || '')}`);
    fbCurrentData = data;
    document.getElementById('fbPathInput').value = data.current_path;
    document.getElementById('fbSelectedPreview').textContent = data.current_path;
    document.getElementById('fbFilterInput').value = '';

    const drivesEl = document.getElementById('fbDrivesList');
    drivesEl.innerHTML = (data.drives || [])
      .map(
        (d) =>
          `<button type="button" data-path="${escapeHtml(
            d
          )}" class="fb-nav-btn rig-btn rig-btn-xs font-mono">${escapeHtml(d)}</button>`
      )
      .join('');

    const scEl = document.getElementById('fbShortcutsList');
    scEl.innerHTML = (data.shortcuts || [])
      .map(
        (s) =>
          `<button type="button" data-path="${escapeHtml(
            s.path
          )}" class="fb-nav-btn rig-btn rig-btn-xs rig-btn-ghost">${escapeHtml(s.label)}</button>`
      )
      .join('');

    document.querySelectorAll('#folderBrowserModal .fb-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => navigateFolderBrowser(btn.dataset.path));
    });

    renderFolderBrowserDirs();
  } catch (err) {
    showToast(`Could not read directory: ${err.message}`, 'error');
  }
}

function renderFolderBrowserDirs() {
  if (!fbCurrentData) return;
  const filter = (document.getElementById('fbFilterInput').value || '').trim().toLowerCase();
  const dirs = (fbCurrentData.directories || []).filter(
    (d) => !filter || d.name.toLowerCase().includes(filter)
  );

  const container = document.getElementById('fbDirsContainer');
  if (dirs.length === 0) {
    container.innerHTML = `<div class="col-span-full text-center py-10 text-xs rig-text-muted">No subdirectories here. Click <strong>${escapeHtml(
      t('modal_folder_select')
    )}</strong> below to use this folder.</div>`;
    return;
  }

  container.innerHTML = dirs
    .map(
      (d) => `
      <button type="button" data-path="${escapeHtml(d.path)}" class="fb-dir-item cursor-pointer rig-surface-alt rounded-lg px-3 py-2 flex items-center justify-between gap-2 transition group">
        <span class="flex items-center gap-2 truncate min-w-0">
          <span class="rig-text-secondary">${icon(
            d.is_git ? 'git-branch' : 'folder',
            'w-3.5 h-3.5'
          )}</span>
          <span class="text-xs rig-text-primary font-medium truncate">${escapeHtml(d.name)}</span>
        </span>
        ${
          d.is_git
            ? `<span class="rig-pill rig-pill-success text-[10px] shrink-0">Git</span>`
            : `<span class="rig-text-muted shrink-0">${icon('chevron-right', 'w-3.5 h-3.5')}</span>`
        }
      </button>
    `
    )
    .join('');

  container.querySelectorAll('.fb-dir-item').forEach((el) => {
    el.addEventListener('click', () => navigateFolderBrowser(el.dataset.path));
  });
}

async function createFolderFromInlineBar() {
  if (!fbCurrentData?.current_path) return;
  const inp = document.getElementById('fbNewFolderInput');
  const folderName = (inp?.value || '').trim();
  if (!folderName) return;
  try {
    const res = await fetchJson('/api/fs/mkdir', {
      method: 'POST',
      body: JSON.stringify({ parent_path: fbCurrentData.current_path, name: folderName }),
    });
    document.getElementById('fbNewFolderRow')?.classList.add('hidden');
    if (inp) inp.value = '';
    if (res.ok && res.path) await navigateFolderBrowser(res.path);
  } catch (err) {
    showToast(`Could not create folder: ${err.message}`, 'error');
  }
}

export function bindModalEvents() {
  document.getElementById('btnBrowseModalProject')?.addEventListener('click', () => {
    const pathInput = document.getElementById('formProjPath');
    const nameInput = document.getElementById('formProjName');
    openFolderBrowser(pathInput.value.trim(), (selectedPath) => {
      pathInput.value = selectedPath;
      const folderBase = selectedPath.split(/[\\/]/).filter(Boolean).pop();
      if (
        nameInput &&
        folderBase &&
        (!nameInput.value.trim() ||
          /^(New Project #\d+|Yeni Proje #\d+)$/i.test(nameInput.value.trim()))
      ) {
        nameInput.value = folderBase;
      }
    });
  });

  document
    .getElementById('btnQuickNewTeamFromProject')
    ?.addEventListener('click', createTeamInProjectModal);

  document.getElementById('btnCloseFolderModal')?.addEventListener('click', closeFolderBrowser);
  document.getElementById('btnCancelFolderModal')?.addEventListener('click', closeFolderBrowser);

  document.getElementById('btnFbUp')?.addEventListener('click', () => {
    if (fbCurrentData?.parent_path) navigateFolderBrowser(fbCurrentData.parent_path);
  });
  document.getElementById('btnFbGo')?.addEventListener('click', () => {
    const val = document.getElementById('fbPathInput').value.trim();
    if (val) navigateFolderBrowser(val);
  });
  document.getElementById('fbPathInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = document.getElementById('fbPathInput').value.trim();
      if (val) navigateFolderBrowser(val);
    }
  });
  document.getElementById('fbFilterInput')?.addEventListener('input', renderFolderBrowserDirs);

  document.getElementById('btnFbNewFolder')?.addEventListener('click', () => {
    if (!fbCurrentData?.current_path) return;
    const row = document.getElementById('fbNewFolderRow');
    const inp = document.getElementById('fbNewFolderInput');
    row?.classList.remove('hidden');
    if (inp) {
      inp.value = '';
      inp.focus();
    }
  });
  document
    .getElementById('btnFbCreateFolderConfirm')
    ?.addEventListener('click', createFolderFromInlineBar);
  document.getElementById('btnFbCreateFolderCancel')?.addEventListener('click', () => {
    document.getElementById('fbNewFolderRow')?.classList.add('hidden');
  });
  document.getElementById('fbNewFolderInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      createFolderFromInlineBar();
    } else if (e.key === 'Escape') {
      // Close only the inline row, not the whole folder browser (its trap listens on document).
      e.stopPropagation();
      document.getElementById('fbNewFolderRow')?.classList.add('hidden');
    }
  });

  document.getElementById('btnConfirmFolderModal')?.addEventListener('click', () => {
    const chosen = document.getElementById('fbPathInput').value.trim() || fbCurrentData?.current_path;
    if (chosen && fbOnSelectCallback) {
      const cb = fbOnSelectCallback;
      closeFolderBrowser();
      cb(chosen);
    }
  });

  document.getElementById('btnNewProject')?.addEventListener('click', () => openProjectModal('new'));
  document.getElementById('btnEditProject')?.addEventListener('click', () => openProjectModal('edit'));
  document.getElementById('btnMatrixNewProject')?.addEventListener('click', () => openProjectModal('new'));
  document.getElementById('btnCloseProjectModal')?.addEventListener('click', () => {
    closeProjectModal();
  });
  document.getElementById('btnCancelProjectModal')?.addEventListener('click', () => {
    closeProjectModal();
  });
  document.getElementById('btnSaveProject')?.addEventListener('click', saveProjectFromModal);
  document.getElementById('btnDeleteProject')?.addEventListener('click', () => {
    const id = document.getElementById('formProjId').value.trim();
    const projObj = state.savedProjects.find((p) => p.id === id) || { id, name: id };
    deleteSavedProject(projObj);
  });
}
