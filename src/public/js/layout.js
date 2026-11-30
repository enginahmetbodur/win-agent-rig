// Screen switching (center tabs) and the workspace inspector drawer.
import { state } from './state.js';
import { t } from './i18n.js';
import { renderInspector } from './inspector.js';
import { renderChatTargets, renderChatStream } from './chat.js';
import { renderTasksAndQuestionsView } from './tasks-view.js';
import { trapFocus } from './focus-trap.js';

// Late-bound handlers registered by main.js (avoids importing main.js / workspace.js / header.js here).
let renderTeamsStudioView = () => {};
let renderMatrix = () => {};
let setWorkspaceMode = () => {};
let setHeaderScreen = () => {};
// realtime.js skips hidden views and marks them stale; main.js passes scheduleRender() here so a
// tab switch flushes whatever went stale while the view was hidden.
let onViewShown = () => {};
// Asked before the centre tab changes: `(fromTab, toTab) => boolean | Promise<boolean>` (H3: the
// Studio's unsaved-edits guard). Registered by main.js so this module does not import the Studio.
let canLeaveView = () => true;

export function setLayoutHandlers(handlers = {}) {
  if (handlers.renderTeamsStudioView) renderTeamsStudioView = handlers.renderTeamsStudioView;
  if (handlers.renderMatrix) renderMatrix = handlers.renderMatrix;
  if (handlers.setWorkspaceMode) setWorkspaceMode = handlers.setWorkspaceMode;
  if (handlers.setHeaderScreen) setHeaderScreen = handlers.setHeaderScreen;
  if (handlers.onViewShown) onViewShown = handlers.onViewShown;
  if (handlers.canLeaveView) canLeaveView = handlers.canLeaveView;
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
  const from = state.centerTab;
  if (from && from !== tab) {
    const answer = canLeaveView(from, tab);
    if (answer === false) return;
    if (answer && typeof answer.then === 'function') {
      // Cancel keeps everything as it was; confirm switches once the dialog closes.
      answer.then((ok) => {
        if (ok && state.centerTab === from) applyCenterTab(tab);
      });
      return;
    }
  }
  applyCenterTab(tab);
}

function applyCenterTab(tab) {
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
  if (tab === 'tasks') renderTasksAndQuestionsView();
  if (tab === 'graph') {
    setWorkspaceMode(state.workspaceMode || 'graph');
  }
  onViewShown();
}

export function isInspectorOpen() {
  const drawer = document.getElementById('inspectorDrawer');
  return Boolean(drawer) && !drawer.classList.contains('hidden');
}

function setInspectorTab(tab) {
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

// The element that had focus when the drawer opened; focus returns there on close.
let inspectorOpener = null;
// Tab stays inside the open drawer (M4). Escape is NOT passed here: the capture-phase handler in
// bindInspectorEvents closes it, one layer at a time; focus restore stays in closeInspector.
let releaseInspectorTrap = null;

// Landmark semantics, only where index.html does not already provide them.
function ensureDrawerSemantics(drawer) {
  if (!drawer.getAttribute('role')) drawer.setAttribute('role', 'complementary');
  if (!drawer.getAttribute('aria-label') && !drawer.getAttribute('aria-labelledby')) {
    drawer.setAttribute('aria-label', t('inspector_title_default'));
  }
}

export function openInspector(seatId, tab = 'activity') {
  if (seatId) {
    state.selectedSeatId = seatId;
    if (normalizeInspectorTab(tab) === 'chat') state.chatTargetSeatId = seatId;
  }
  const drawer = document.getElementById('inspectorDrawer');
  const wasOpen = isInspectorOpen();
  if (drawer) {
    ensureDrawerSemantics(drawer);
    if (!wasOpen) inspectorOpener = document.activeElement || null;
    drawer.classList.remove('hidden');
  }
  setInspectorTab(tab);
  // Move focus only on the closed -> open transition (switching seats keeps the user's focus).
  if (drawer && !wasOpen) {
    releaseInspectorTrap?.({ restoreFocus: false });
    releaseInspectorTrap = trapFocus(drawer, {
      initialFocus: () => document.getElementById('btnCloseInspector') || undefined,
      returnFocusTo: null,
    });
  }
}

export function closeInspector() {
  const drawer = document.getElementById('inspectorDrawer');
  const wasOpen = isInspectorOpen();
  // Return focus only when it was in the drawer (or nowhere): never steal it from another field.
  const active = document.activeElement;
  const focusInDrawer = !active || active === document.body || Boolean(drawer?.contains?.(active));
  drawer?.classList.add('hidden');
  const release = releaseInspectorTrap;
  releaseInspectorTrap = null;
  release?.({ restoreFocus: false });
  const opener = inspectorOpener;
  inspectorOpener = null;
  if (wasOpen && focusInDrawer && opener && opener.isConnected !== false && opener !== document.body) {
    opener.focus?.();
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
