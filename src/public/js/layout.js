// Center / right / inspector tab layout and panel toggling (moved verbatim from main.js).
import { state } from './state.js';
import { renderInspector } from './inspector.js';

// Late-bound handlers registered by main.js (avoids importing main.js / workspace.js here).
let renderTeamsStudioView = () => {};
let renderMatrix = () => {};
let setWorkspaceMode = () => {};

export function setLayoutHandlers(handlers = {}) {
  if (handlers.renderTeamsStudioView) renderTeamsStudioView = handlers.renderTeamsStudioView;
  if (handlers.renderMatrix) renderMatrix = handlers.renderMatrix;
  if (handlers.setWorkspaceMode) setWorkspaceMode = handlers.setWorkspaceMode;
}

let userCollapsedRightPanel = false;

export function setCenterTab(tab) {
  state.centerTab = tab;
  document.getElementById('viewWorkspace')?.classList.toggle('hidden', tab !== 'graph');
  document.getElementById('viewTeamsStudio')?.classList.toggle('hidden', tab !== 'teams');
  document.getElementById('viewMatrixCanvas')?.classList.toggle('hidden', tab !== 'matrix');
  document.getElementById('viewTasksAndQuestions')?.classList.toggle('hidden', tab !== 'tasks');

  // Teams Studio uses its own inline right-hand Agent Editor (hide Command Chat rail cleanly while inside Teams Studio)
  const rightPanel = document.getElementById('rightPanel');
  const rightResizer = document.getElementById('rightResizer');
  const rightBtn = document.getElementById('btnToggleRightPanel');
  const hideRightForStudio = tab === 'teams' || userCollapsedRightPanel;
  rightPanel?.classList.toggle('hidden', hideRightForStudio);
  rightResizer?.classList.toggle('hidden', hideRightForStudio);
  rightBtn?.classList.toggle('opacity-50', hideRightForStudio);

  const btnMap = {
    graph: 'tabBtnGraph',
    teams: 'tabBtnTeams',
    matrix: 'tabBtnMatrix',
    tasks: 'tabBtnTasks',
  };
  for (const [k, id] of Object.entries(btnMap)) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('is-active', k === tab);
  }

  if (tab === 'teams') renderTeamsStudioView();
  if (tab === 'matrix') renderMatrix();
  if (tab === 'graph') {
    setWorkspaceMode(state.workspaceMode || 'graph');
  }
}

export function setRightTab(tab) {
  state.rightTab = tab;
  document.getElementById('rightChatPane')?.classList.toggle('hidden', tab !== 'chat');
  document.getElementById('rightInspectorPane')?.classList.toggle('hidden', tab !== 'inspector');

  document.getElementById('rightTabChat')?.classList.toggle('is-active', tab === 'chat');
  document.getElementById('rightTabInspector')?.classList.toggle('is-active', tab === 'inspector');

  if (tab === 'inspector') renderInspector();
}

export function togglePanel(panelId, btnId) {
  const panel = document.getElementById(panelId);
  const btn = document.getElementById(btnId);
  if (!panel || !btn) return;
  const collapsed = panel.classList.toggle('hidden');
  if (panelId === 'rightPanel') {
    userCollapsedRightPanel = collapsed;
  }
  document.querySelector(`.rig-resizer[data-panel="${panelId}"]`)?.classList.toggle('hidden', collapsed);
  btn.classList.toggle('opacity-50', collapsed);
}

export function setInspTab(tab) {
  state.inspectorTab = tab;
  document.getElementById('inspectorActivity')?.classList.toggle('hidden', tab !== 'activity');
  document.getElementById('inspectorTerminal')?.classList.toggle('hidden', tab !== 'terminal');
  document.getElementById('inspectorFiles')?.classList.toggle('hidden', tab !== 'files');

  const tabMap = {
    activity: 'inspTabActivity',
    terminal: 'inspTabTerminal',
    files: 'inspTabFiles',
  };
  for (const [k, id] of Object.entries(tabMap)) {
    const el = document.getElementById(id);
    if (el) {
      el.className = `rig-btn rig-btn-xs ${k === tab ? 'rig-btn-soft' : 'rig-btn-ghost'}`;
    }
  }
  renderInspector();
}

export function bindCenterTabEvents() {
  document.getElementById('tabBtnGraph')?.addEventListener('click', () => setCenterTab('graph'));
  document.getElementById('tabBtnTeams')?.addEventListener('click', () => setCenterTab('teams'));
  document.getElementById('tabBtnMatrix')?.addEventListener('click', () => setCenterTab('matrix'));
  document.getElementById('tabBtnTasks')?.addEventListener('click', () => setCenterTab('tasks'));
}

export function bindRightTabEvents() {
  document.getElementById('rightTabChat')?.addEventListener('click', () => setRightTab('chat'));
  document.getElementById('rightTabInspector')?.addEventListener('click', () => setRightTab('inspector'));
}

export function bindInspectorTabEvents() {
  document.getElementById('inspTabActivity')?.addEventListener('click', () => setInspTab('activity'));
  document.getElementById('inspTabTerminal')?.addEventListener('click', () => setInspTab('terminal'));
  document.getElementById('inspTabFiles')?.addEventListener('click', () => setInspTab('files'));
}
