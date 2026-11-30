// Screen switching (center tabs) and the workspace inspector drawer.
import { state } from './state.js';
import { renderInspector } from './inspector.js';
import { renderChatTargets, renderChatStream } from './chat.js';

// Late-bound handlers registered by main.js (avoids importing main.js / workspace.js / header.js here).
let renderTeamsStudioView = () => {};
let renderMatrix = () => {};
let setWorkspaceMode = () => {};
let setHeaderScreen = () => {};

export function setLayoutHandlers(handlers = {}) {
  if (handlers.renderTeamsStudioView) renderTeamsStudioView = handlers.renderTeamsStudioView;
  if (handlers.renderMatrix) renderMatrix = handlers.renderMatrix;
  if (handlers.setWorkspaceMode) setWorkspaceMode = handlers.setWorkspaceMode;
  if (handlers.setHeaderScreen) setHeaderScreen = handlers.setHeaderScreen;
}

const INSPECTOR_TABS = ['chat', 'activity', 'terminal', 'files'];
const INSPECTOR_TAB_IDS = {
  chat: 'inspTabChat',
  activity: 'inspTabActivity',
  terminal: 'inspTabTerminal',
  files: 'inspTabFiles',
};
const INSPECTOR_PANE_IDS = {
  chat: 'inspectorChat',
  activity: 'inspectorActivity',
  terminal: 'inspectorTerminal',
  files: 'inspectorFiles',
};

// Pure: unknown tabs fall back to the activity tab.
export function normalizeInspectorTab(tab) {
  return INSPECTOR_TABS.includes(tab) ? tab : 'activity';
}

// Pure: one layer per Escape press, topmost first (modal -> menu / dropdown -> drawer).
// The drawer closes only when nothing is open on top of it.
export function escapeClosesInspector({ drawerOpen = true, modalOpen, menuOpen, dropdownOpen } = {}) {
  return Boolean(drawerOpen) && !modalOpen && !menuOpen && !dropdownOpen;
}

export function setCenterTab(tab) {
  state.centerTab = tab;
  document.getElementById('viewWorkspace')?.classList.toggle('hidden', tab !== 'graph');
  document.getElementById('viewTeamsStudio')?.classList.toggle('hidden', tab !== 'teams');
  document.getElementById('viewMatrixCanvas')?.classList.toggle('hidden', tab !== 'matrix');
  document.getElementById('viewTasksAndQuestions')?.classList.toggle('hidden', tab !== 'tasks');

  const btnMap = {
    graph: 'tabBtnGraph',
    teams: 'tabBtnTeams',
    matrix: 'tabBtnMatrix',
    tasks: 'tabBtnTasks',
  };
  for (const [k, id] of Object.entries(btnMap)) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.classList.toggle('is-active', k === tab);
    if (k === tab) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  }

  setHeaderScreen(tab);

  if (tab === 'teams') renderTeamsStudioView();
  if (tab === 'matrix') renderMatrix();
  if (tab === 'graph') {
    setWorkspaceMode(state.workspaceMode || 'graph');
  }
}

export function isInspectorOpen() {
  const drawer = document.getElementById('inspectorDrawer');
  return Boolean(drawer) && !drawer.classList.contains('hidden');
}

export function setInspectorTab(tab) {
  const next = normalizeInspectorTab(tab);
  state.inspectorTab = next;
  for (const k of INSPECTOR_TABS) {
    document.getElementById(INSPECTOR_PANE_IDS[k])?.classList.toggle('hidden', k !== next);
    const btn = document.getElementById(INSPECTOR_TAB_IDS[k]);
    if (btn) {
      btn.className = `rig-btn rig-btn-xs ${k === next ? 'rig-btn-soft' : 'rig-btn-ghost'}`;
      btn.setAttribute('aria-selected', k === next ? 'true' : 'false');
    }
  }
  if (next === 'chat') {
    renderChatTargets();
    renderChatStream();
  }
  renderInspector();
}

export function openInspector(seatId, tab = 'activity') {
  if (seatId) {
    state.selectedSeatId = seatId;
    if (normalizeInspectorTab(tab) === 'chat') state.chatTargetSeatId = seatId;
  }
  document.getElementById('inspectorDrawer')?.classList.remove('hidden');
  setInspectorTab(tab);
}

export function closeInspector() {
  document.getElementById('inspectorDrawer')?.classList.add('hidden');
}

// Compat shim for modules written against the old right panel (workspace.js lane clicks,
// quickjump.js agent jumps): 'inspector' opens the drawer on the selected seat, 'chat' opens its chat tab.
export function setRightTab(tab) {
  state.rightTab = tab;
  if (tab === 'chat') {
    openInspector(state.chatTargetSeatId || state.selectedSeatId, 'chat');
  } else {
    openInspector(state.selectedSeatId, 'activity');
  }
}

export function bindCenterTabEvents() {
  document.getElementById('tabBtnGraph')?.addEventListener('click', () => setCenterTab('graph'));
  document.getElementById('tabBtnTeams')?.addEventListener('click', () => setCenterTab('teams'));
  document.getElementById('tabBtnMatrix')?.addEventListener('click', () => setCenterTab('matrix'));
  document.getElementById('tabBtnTasks')?.addEventListener('click', () => setCenterTab('tasks'));
}

export function bindInspectorEvents() {
  for (const k of INSPECTOR_TABS) {
    document.getElementById(INSPECTOR_TAB_IDS[k])?.addEventListener('click', () => setInspectorTab(k));
  }
  document.getElementById('btnCloseInspector')?.addEventListener('click', closeInspector);
  // Capture phase on document: this runs before the menu's, the quick-jump's and the modals' own
  // Escape handlers (target / bubble phase), so the open state read here is the state before this
  // key press closed anything. Those handlers close their own layer; the drawer closes only when
  // nothing is open above it.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const isShown = (id) => {
      const el = document.getElementById(id);
      return Boolean(el) && !el.classList.contains('hidden') && !el.hidden;
    };
    const layers = {
      drawerOpen: isInspectorOpen(),
      modalOpen: Boolean(document.querySelector('.rig-modal-backdrop:not(.hidden)')),
      menuOpen: isShown('projectSwitcherMenu'),
      dropdownOpen: isShown('quickJumpDropdown'),
    };
    if (escapeClosesInspector(layers)) closeInspector();
  }, true);
}
