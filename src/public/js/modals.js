import { fetchJson } from './api.js';
import {
  state,
  PROVIDER_IDS,
  CLI_META,
  escapeHtml,
  getActiveProjectObj,
  getModelsForCli,
} from './state.js';
import { isProviderEnabled, getDefaultModel } from './config.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { showToast, showConfirmDialog } from './toast.js';

let fbCurrentData = null;
let fbOnSelectCallback = null;
let onDataChangedCb = async () => {};
let pendingSelectNewTeamInProjectModal = false;
let isSavingProject = false;
let isSavingTeam = false;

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

function renderModelSelectOptions(cli, selectedModel = '') {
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

export function addSeatRowToDOM(seat = {}, forceLead = false) {
  const container = document.getElementById('seatRowsContainer');
  if (!container) return;
  const row = document.createElement('div');
  row.className = 'seat-row rig-surface-alt rounded-xl p-3 space-y-2.5';

  const isLead = Boolean(seat.is_lead || forceLead);
  const enabledProviders = PROVIDER_IDS.filter(isProviderEnabled);
  const cli = seat.cli || enabledProviders[0] || 'agy';
  const model = seat.model || getDefaultModel(cli);
  const sysPrompt = seat.system_prompt || '';

  const cliOptions = PROVIDER_IDS.filter((id) => isProviderEnabled(id) || id === cli)
    .map((id) => {
      const meta = CLI_META[id];
      const passive = isProviderEnabled(id) ? '' : ' (Disabled)';
      return `<option value="${id}" ${id === cli ? 'selected' : ''}>${escapeHtml(
        meta.label
      )}${passive}</option>`;
    })
    .join('');

  row.innerHTML = `
    <input type="hidden" class="row-seat-id" value="${escapeHtml(seat.id || '')}" />
    <div class="grid grid-cols-12 gap-2 items-center">
      <div class="col-span-6 sm:col-span-2">
        <label class="rig-surface rounded-lg px-2.5 py-1.5 flex items-center gap-1.5 cursor-pointer text-xs font-semibold" style="color: var(--warn-text)">
          <input type="radio" name="leadSeatRadio" class="row-is-lead accent-amber-500" ${
            isLead ? 'checked' : ''
          } />
          ${icon('crown', 'w-3.5 h-3.5')}
          <span>Lead</span>
        </label>
      </div>
      <div class="col-span-6 sm:col-span-4">
        <input type="text" class="row-name rig-input" placeholder="Agent Name (e.g. Backend)" value="${escapeHtml(
          seat.name || ''
        )}" />
      </div>
      <div class="col-span-10 sm:col-span-5">
        <input type="text" class="row-role rig-input" placeholder="Role / Specialty" value="${escapeHtml(
          seat.role || ''
        )}" />
      </div>
      <div class="col-span-2 sm:col-span-1 flex justify-end">
        <button type="button" class="btn-remove-seat rig-btn rig-btn-xs rig-btn-danger" title="Remove agent">
          ${icon('trash', 'w-3.5 h-3.5')}
        </button>
      </div>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start">
      <div class="sm:col-span-5">
        <select class="row-cli rig-select text-xs font-semibold">
          ${cliOptions}
        </select>
      </div>
      <div class="sm:col-span-7">
        <select class="row-model rig-select font-mono text-xs">
          ${renderModelSelectOptions(cli, model)}
        </select>
        <input type="text" class="row-model-custom hidden rig-input font-mono text-xs mt-1.5" placeholder="${escapeHtml(
          t('model_custom_ph')
        )}" value="" />
      </div>
    </div>
    <details class="text-[11px] rig-text-muted" ${sysPrompt ? 'open' : ''}>
      <summary class="cursor-pointer select-none hover:underline font-medium">Custom System Prompt (Optional)</summary>
      <textarea rows="2" class="row-system-prompt rig-textarea mt-1.5 font-mono text-xs" placeholder="Extra instructions injected into this agent's constitution...">${escapeHtml(
        sysPrompt
      )}</textarea>
    </details>
  `;

  const cliSelect = row.querySelector('.row-cli');
  const modelSelect = row.querySelector('.row-model');
  const customInput = row.querySelector('.row-model-custom');

  cliSelect.addEventListener('change', async () => {
    const nextCli = cliSelect.value;
    const defModel = getDefaultModel(nextCli);
    modelSelect.innerHTML = renderModelSelectOptions(nextCli, defModel);
    if (customInput) {
      customInput.classList.add('hidden');
      customInput.value = '';
    }
    if (
      (nextCli === 'ollama' || nextCli === 'nvidia') &&
      !(state.providerModels?.[nextCli]?.length)
    ) {
      try {
        const res = await fetchJson('/api/config/test-provider', {
          method: 'POST',
          body: JSON.stringify({ provider: nextCli }),
        });
        const models = (res.models || [])
          .map((m) => (typeof m === 'string' ? m : m.id || m.name || m.model))
          .filter(Boolean);
        if (models.length > 0 && cliSelect.value === nextCli) {
          state.providerModels[nextCli] = models;
          const preserved = modelSelect.value;
          modelSelect.innerHTML = renderModelSelectOptions(
            nextCli,
            preserved !== '__custom__' ? preserved : defModel
          );
        }
      } catch {}
    }
  });

  modelSelect.addEventListener('change', () => {
    if (!customInput) return;
    if (modelSelect.value === '__custom__') {
      customInput.classList.remove('hidden');
      customInput.focus();
    } else {
      customInput.classList.add('hidden');
    }
  });

  row.querySelector('.btn-remove-seat').addEventListener('click', () => {
    if (container.querySelectorAll('.seat-row').length <= 1) {
      showToast('At least 1 agent seat is required.', 'warning');
      return;
    }
    row.remove();
    const radios = container.querySelectorAll('.row-is-lead');
    if (![...radios].some((r) => r.checked) && radios[0]) {
      radios[0].checked = true;
    }
  });

  container.appendChild(row);
}

function renderModalSeatRows(seats) {
  const container = document.getElementById('seatRowsContainer');
  if (!container) return;
  container.innerHTML = '';
  seats.forEach((s, idx) => addSeatRowToDOM(s, idx === 0 && !seats.some((x) => x.is_lead)));
}

export function openTeamModal(mode = 'edit', targetTeam = null) {
  const modal = document.getElementById('teamModal');
  const titleEl = document.getElementById('modalTitle');
  const delBtn = document.getElementById('btnDeleteTeam');
  const descInput = document.getElementById('formTeamDesc');
  const currentTeam = targetTeam || state.teamData?.team;
  showModalError('teamModalError', '');

  if (mode === 'edit' && currentTeam) {
    titleEl.textContent = `${t('modal_team_title')}: ${currentTeam.name}`;
    document.getElementById('formTeamId').value = currentTeam.id;
    document.getElementById('formTeamName').value = currentTeam.name;
    if (descInput) descInput.value = currentTeam.description || '';
    delBtn.classList.remove('hidden');
    renderModalSeatRows((currentTeam.seats || []).filter((s) => !s.is_ephemeral));
  } else if (mode === 'clone' && currentTeam) {
    titleEl.textContent = `${t('teams_btn_clone')}: ${currentTeam.name}`;
    document.getElementById('formTeamId').value = '';
    document.getElementById('formTeamName').value = `${currentTeam.name} (Copy)`;
    if (descInput) descInput.value = currentTeam.description || '';
    delBtn.classList.add('hidden');
    renderModalSeatRows(
      (currentTeam.seats || [])
        .filter((s) => !s.is_ephemeral)
        .map((s) => ({
          name: s.name,
          role: s.role,
          cli: s.cli,
          model: s.model,
          is_lead: s.is_lead,
          system_prompt: s.system_prompt || '',
        }))
    );
  } else {
    const primaryCli = PROVIDER_IDS.find(isProviderEnabled) || 'agy';
    const codexOrPrimary = isProviderEnabled('codex') ? 'codex' : primaryCli;
    const claudeOrPrimary = isProviderEnabled('claude') ? 'claude' : primaryCli;
    titleEl.textContent = t('modal_team_title');
    document.getElementById('formTeamId').value = '';
    document.getElementById('formTeamName').value = `Engineering Squad #${state.teams.length + 1}`;
    if (descInput) descInput.value = 'Independent multi-CLI specialist squad';
    delBtn.classList.add('hidden');
    renderModalSeatRows([
      {
        name: 'Team Manager (Lead)',
        role: 'Task Analysis, Delegation, Blocker Resolution & Coordination',
        cli: primaryCli,
        model: getDefaultModel(primaryCli),
        is_lead: true,
      },
      {
        name: 'System Architect',
        role: 'Codebase Analysis, Architecture Design & Contracts',
        cli: primaryCli,
        model: getDefaultModel(primaryCli),
        is_lead: false,
      },
      {
        name: 'Backend Specialist',
        role: 'API Development, Business Logic, Database & Performance',
        cli: codexOrPrimary,
        model: getDefaultModel(codexOrPrimary),
        is_lead: false,
      },
      {
        name: 'Frontend Specialist',
        role: 'UI Components, State Management & User Experience',
        cli: claudeOrPrimary,
        model: getDefaultModel(claudeOrPrimary),
        is_lead: false,
      },
    ]);
  }

  modal?.classList.remove('hidden');
}

async function saveTeamFromModal() {
  if (isSavingTeam) return;
  showModalError('teamModalError', '');

  const id = document.getElementById('formTeamId').value.trim();
  const name = document.getElementById('formTeamName').value.trim();
  const description = (document.getElementById('formTeamDesc')?.value || '').trim();

  if (!name) {
    showModalError('teamModalError', 'Please enter a team name.');
    return;
  }

  const rows = [...document.querySelectorAll('#seatRowsContainer .seat-row')];
  const seats = rows.map((r) => {
    const cli = r.querySelector('.row-cli').value;
    const rawSel = r.querySelector('.row-model').value;
    const customVal = (r.querySelector('.row-model-custom')?.value || '').trim();
    const model =
      rawSel === '__custom__' ? customVal || getDefaultModel(cli) : rawSel || getDefaultModel(cli);
    return {
      id: r.querySelector('.row-seat-id').value.trim() || undefined,
      is_lead: r.querySelector('.row-is-lead').checked,
      name: r.querySelector('.row-name').value.trim() || 'Specialist Agent',
      role: r.querySelector('.row-role').value.trim() || 'Software Engineer',
      cli,
      model,
      system_prompt: r.querySelector('.row-system-prompt')?.value || '',
    };
  });

  const saveBtn = document.getElementById('btnSaveTeam');
  isSavingTeam = true;
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = t('modal_team_saving');
  }

  try {
    const res = await fetchJson('/api/teams', {
      method: 'POST',
      body: JSON.stringify({
        id: id || undefined,
        name,
        description,
        seats,
      }),
    });
    document.getElementById('teamModal')?.classList.add('hidden');
    state.studioSelectedTeamId = res.team.id;
    await onDataChangedCb({
      preferTeamId: id ? state.activeTeamId : res.team.id,
      preferProjectId: state.activeProjectId,
      keepProjectTeamUnchanged: true,
    });

    if (pendingSelectNewTeamInProjectModal) {
      pendingSelectNewTeamInProjectModal = false;
      const projSelect = document.getElementById('formProjTeamSelect');
      if (projSelect) {
        projSelect.innerHTML = renderTeamSelectOptions(res.team.id);
        projSelect.value = res.team.id;
      }
    }
    showToast(t('toast_team_saved', { name: res.team.name }), 'success');
  } catch (err) {
    showModalError('teamModalError', err.message);
    showToast(err.message, 'error');
  } finally {
    isSavingTeam = false;
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = t('modal_team_save');
    }
  }
}

export async function deleteIndependentTeam(teamObj) {
  if (!teamObj?.id) return false;
  const ok = await showConfirmDialog({
    title: t('modal_team_delete'),
    message: t('confirm_delete_team', { name: teamObj.name || teamObj.id }),
    confirmLabel: t('teams_btn_delete'),
    danger: true,
  });
  if (!ok) return false;

  try {
    await fetchJson(`/api/teams/${teamObj.id}`, { method: 'DELETE' });
    if (state.activeTeamId === teamObj.id) state.activeTeamId = null;
    if (state.studioSelectedTeamId === teamObj.id) state.studioSelectedTeamId = null;
    document.getElementById('teamModal')?.classList.add('hidden');
    await onDataChangedCb({ preferProjectId: state.activeProjectId });
    showToast(t('toast_team_deleted'), 'success');
    return true;
  } catch (err) {
    showToast(err.message, 'error');
    return false;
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
    modal?.classList.remove('hidden');
    const resolvedDir = await resolveDefaultProjectDir();
    const pathEl = document.getElementById('formProjPath');
    if (pathEl && !pathEl.value.trim()) {
      pathEl.value = resolvedDir;
    }
    return;
  }

  modal?.classList.remove('hidden');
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
    const res = await fetchJson('/api/saved-projects', {
      method: 'POST',
      body: JSON.stringify({ id: id || undefined, name, project_path, team_id, use_worktrees }),
    });
    document.getElementById('projectModal')?.classList.add('hidden');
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
  document.getElementById('projectModal')?.classList.add('hidden');
  await onDataChangedCb({ preferProjectId: state.activeProjectId });
  showToast(t('toast_project_deleted'), 'success');
  return true;
}

export async function openFolderBrowser(initialPath, onSelect) {
  fbOnSelectCallback = onSelect;
  const filterInp = document.getElementById('fbFilterInput');
  if (filterInp) filterInp.value = '';
  document.getElementById('fbNewFolderRow')?.classList.add('hidden');
  document.getElementById('folderBrowserModal')?.classList.remove('hidden');
  await navigateFolderBrowser(initialPath || '');
}

function closeFolderBrowser() {
  document.getElementById('folderBrowserModal')?.classList.add('hidden');
  document.getElementById('fbNewFolderRow')?.classList.add('hidden');
  fbOnSelectCallback = null;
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
      <div
        data-path="${escapeHtml(d.path)}"
        class="fb-dir-item cursor-pointer rig-surface-alt hover:border-blue-500/50 rounded-lg px-3 py-2 flex items-center justify-between gap-2 transition group"
      >
        <div class="flex items-center gap-2 truncate min-w-0">
          <span class="rig-text-secondary">${icon(
            d.is_git ? 'git-branch' : 'folder',
            'w-3.5 h-3.5'
          )}</span>
          <span class="text-xs rig-text-primary font-medium truncate">${escapeHtml(d.name)}</span>
        </div>
        ${
          d.is_git
            ? `<span class="rig-pill rig-pill-success text-[10px] shrink-0">Git</span>`
            : `<span class="rig-text-muted shrink-0">${icon('chevron-right', 'w-3.5 h-3.5')}</span>`
        }
      </div>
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

  document.getElementById('btnQuickNewTeamFromProject')?.addEventListener('click', () => {
    pendingSelectNewTeamInProjectModal = true;
    openTeamModal('new');
  });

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
    document.getElementById('projectModal')?.classList.add('hidden');
  });
  document.getElementById('btnCancelProjectModal')?.addEventListener('click', () => {
    document.getElementById('projectModal')?.classList.add('hidden');
  });
  document.getElementById('btnSaveProject')?.addEventListener('click', saveProjectFromModal);
  document.getElementById('btnDeleteProject')?.addEventListener('click', () => {
    const id = document.getElementById('formProjId').value.trim();
    const projObj = state.savedProjects.find((p) => p.id === id) || { id, name: id };
    deleteSavedProject(projObj);
  });

  document.getElementById('btnNewTeam')?.addEventListener('click', () => openTeamModal('new'));
  document.getElementById('btnStudioNewTeam')?.addEventListener('click', () => openTeamModal('new'));
  document.getElementById('btnCloneProject')?.addEventListener('click', () => openTeamModal('clone'));
  document.getElementById('btnEditTeam')?.addEventListener('click', () => openTeamModal('edit'));

  document.getElementById('btnCloseModal')?.addEventListener('click', () => {
    pendingSelectNewTeamInProjectModal = false;
    document.getElementById('teamModal')?.classList.add('hidden');
  });
  document.getElementById('btnCancelModal')?.addEventListener('click', () => {
    pendingSelectNewTeamInProjectModal = false;
    document.getElementById('teamModal')?.classList.add('hidden');
  });
  document.getElementById('btnAddSeatRow')?.addEventListener('click', () => {
    const defaultCli = PROVIDER_IDS.find(isProviderEnabled) || 'agy';
    addSeatRowToDOM({
      name: 'New Specialist Agent',
      role: 'Software Engineer',
      cli: defaultCli,
      model: getDefaultModel(defaultCli),
      is_lead: false,
    });
  });
  document.getElementById('btnSaveTeam')?.addEventListener('click', saveTeamFromModal);

  document.getElementById('btnDeleteTeam')?.addEventListener('click', () => {
    const id = document.getElementById('formTeamId').value.trim();
    const tmObj = state.teams.find((x) => x.id === id) || { id, name: id };
    deleteIndependentTeam(tmObj);
  });
}
