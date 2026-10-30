// Win-Agent-Rig | Multi-Project & Interactive Node-Graph Frontend Logic

const state = {
  teams: [],
  savedProjects: [],
  activeProjectId: null,
  activeTeamId: null,
  teamData: null, // { team, tasks, questions, messages, activity_logs }
  selectedSeatId: null,
  centerTab: 'graph', // 'graph' | 'matrix' | 'tasks'
  rightTab: 'chat', // 'chat' | 'inspector'
  inspectorTab: 'activity', // 'activity' | 'terminal' | 'files'
  terminalBuffers: {}, // seat_id -> string
  cliHealth: {},
  availableProjects: [],
  theme: document.documentElement.classList.contains('light') ? 'light' : 'dark', // set pre-paint by index.html
};

const DEFAULT_MODELS = {
  agy: 'gemini-4-argon',
  claude: 'claude-opus-5-5',
  codex: 'codex-o3',
  ollama: 'llama3.1:8b',
  nvidia: 'meta/llama-3.1-70b-instruct',
};

const CLI_META = {
  agy: {
    label: 'Antigravity (agy)',
    shortLabel: 'AGY',
    badgeClass: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
    icon: '🚀',
  },
  claude: {
    label: 'Claude Code (claude)',
    shortLabel: 'Claude',
    badgeClass: 'bg-purple-500/20 text-purple-300 border-purple-500/40',
    icon: '🟣',
  },
  codex: {
    label: 'OpenAI Codex (codex)',
    shortLabel: 'Codex',
    badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
    icon: '🟢',
  },
  ollama: {
    label: 'Ollama (Yerel)',
    shortLabel: 'Ollama',
    badgeClass: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
    icon: '🦙',
  },
  nvidia: {
    label: 'NVIDIA NIM',
    shortLabel: 'NVIDIA',
    badgeClass: 'bg-lime-500/20 text-lime-300 border-lime-500/40',
    icon: '🟩',
  },
};

const STATUS_META = {
  IDLE: {
    label: 'Hazır (Idle)',
    shortLabel: 'Hazır',
    dot: 'bg-slate-400',
    badge: 'bg-slate-800 text-slate-300 border-slate-700',
    border: 'border-slate-700/90 hover:border-slate-500',
  },
  RUNNING: {
    label: 'Çalışıyor (Active)',
    shortLabel: 'Çalışıyor',
    dot: 'bg-sky-400 animate-ping',
    badge: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
    border: 'border-sky-500/80 shadow-lg shadow-sky-950/50',
  },
  WAITING_MANAGER: {
    label: 'Yönetici Yanıtı Bekliyor',
    shortLabel: 'Yönetici Bekliyor',
    dot: 'bg-amber-400 animate-pulse',
    badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
    border: 'border-amber-500/80 shadow-lg shadow-amber-950/40',
  },
  WAITING_USER: {
    label: 'Sizin Yanıtınızı Bekliyor',
    shortLabel: 'Yanıt Bekliyor',
    dot: 'bg-rose-400 animate-ping',
    badge: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    border: 'border-rose-500/80 shadow-lg shadow-rose-950/40',
  },
  ERROR: {
    label: 'Hata Oluştu',
    shortLabel: 'Hata',
    dot: 'bg-rose-500',
    badge: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    border: 'border-rose-500/80',
  },
};

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function getRoleIcon(role = '', isLead = false) {
  if (isLead) return '👑';
  const r = role.toLowerCase();
  if (r.includes('mimar') || r.includes('arch')) return '🏗️';
  if (r.includes('back') || r.includes('api') || r.includes('veri')) return '⚙️';
  if (r.includes('front') || r.includes('ui') || r.includes('arayüz')) return '🎨';
  if (r.includes('qa') || r.includes('test') || r.includes('güvenlik') || r.includes('inceleme')) return '🧪';
  return '🛠️';
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'İstek başarısız oldu');
  return data;
}

// ============================================================================
// 1. INITIALIZATION & HEALTH CHECK
// ============================================================================
async function init() {
  bindUIEvents();
  await loadConfig();
  await loadHealth();
  await loadAvailableProjects();
  await loadTeams();
  connectWebSocket();
}

async function loadAvailableProjects() {
  try {
    const data = await fetchJson('/api/projects');
    state.availableProjects = data.projects || [];
    if (Array.isArray(data.saved_projects)) {
      state.savedProjects = data.saved_projects;
    }
    const datalist = document.getElementById('repoSuggestionsList');
    if (datalist) {
      datalist.innerHTML = state.availableProjects
        .map((p) => `<option value="${escapeHtml(p.path)}">${escapeHtml(p.name)}</option>`)
        .join('');
    }
  } catch {
    state.availableProjects = [];
  }
}

async function loadSavedProjects() {
  try {
    const data = await fetchJson('/api/saved-projects');
    if (Array.isArray(data.projects)) {
      state.savedProjects = data.projects;
      return;
    }
  } catch {
    // Fallback if server was not restarted yet: synthesize projects from localStorage or teams without coupling deletion
  }
  try {
    const cached = JSON.parse(localStorage.getItem('rig-saved-projects') || 'null');
    if (Array.isArray(cached) && cached.length > 0) {
      state.savedProjects = cached;
      return;
    }
  } catch {}
  state.savedProjects = (state.teams || []).map((t) => ({
    id: `proj-${String(t.id).replace(/^team-/, '')}`,
    name: `${String(t.project_path || '').split(/[\\/]/).filter(Boolean).pop() || t.name} Projesi`,
    project_path: t.project_path,
    team_id: t.id,
    use_worktrees: Boolean(t.use_worktrees),
  }));
}

function persistLocalProjectsFallback() {
  try {
    localStorage.setItem('rig-saved-projects', JSON.stringify(state.savedProjects));
  } catch {}
}

async function loadHealth() {
  try {
    const data = await fetchJson('/api/health');
    state.cliHealth = data.clis || {};
    const container = document.getElementById('cliBadges');
    container.innerHTML = Object.entries(state.cliHealth)
      .map(([name, info]) => {
        const ok = info.installed;
        return `<span title="${escapeHtml(info.path || 'Kurulu değil')}" class="text-xs px-2 py-0.5 rounded-md border flex items-center gap-1.5 ${
          ok
            ? 'bg-emerald-950/60 border-emerald-700/50 text-emerald-300'
            : 'bg-rose-950/60 border-rose-700/50 text-rose-300'
        }">
          <span class="w-1.5 h-1.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-rose-400'}"></span>
          <code>${escapeHtml(name)}</code>
        </span>`;
      })
      .join('');
  } catch (err) {
    console.error('Health check failed:', err);
  }
}

async function loadTeams(preferTeamId = null, preferProjectId = null) {
  const data = await fetchJson('/api/teams');
  state.teams = data.teams || [];
  await loadSavedProjects();

  if (preferProjectId && state.savedProjects.some((p) => p.id === preferProjectId)) {
    state.activeProjectId = preferProjectId;
  } else if (!state.activeProjectId || !state.savedProjects.some((p) => p.id === state.activeProjectId)) {
    state.activeProjectId = state.savedProjects[0]?.id || null;
  }

  const activeProj = state.savedProjects.find((p) => p.id === state.activeProjectId);

  if (preferTeamId && state.teams.some((t) => t.id === preferTeamId)) {
    state.activeTeamId = preferTeamId;
  } else if (activeProj?.team_id && state.teams.some((t) => t.id === activeProj.team_id)) {
    state.activeTeamId = activeProj.team_id;
  } else if (!state.activeTeamId || !state.teams.some((t) => t.id === state.activeTeamId)) {
    state.activeTeamId = state.teams[0]?.id || null;
  }

  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = String(state.savedProjects.length || state.teams.length);

  renderProjectsDock();
  renderTeamsDock();
  renderMatrixView();

  if (state.activeTeamId) {
    await loadTeamState(state.activeTeamId);
  }
}

async function loadTeamState(teamId) {
  const data = await fetchJson(`/api/teams/${teamId}/state`);
  state.teamData = data;

  // Sync enriched team summary back into state.teams
  const idx = state.teams.findIndex((t) => t.id === teamId);
  if (idx !== -1) {
    const seats = data.team.seats || [];
    const tasks = data.tasks || [];
    const questions = data.questions || [];
    state.teams[idx] = {
      ...state.teams[idx],
      ...data.team,
      tasks,
      questions,
      stats: {
        running_seats: seats.filter((s) => s.status === 'RUNNING').length,
        waiting_seats: seats.filter((s) => s.status === 'WAITING_USER' || s.status === 'WAITING_MANAGER').length,
        active_tasks: tasks.filter((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED_MANAGER').length,
        completed_tasks: tasks.filter((t) => t.status === 'COMPLETED').length,
        escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
      },
    };
  }

  const seats = data.team.seats || [];
  const lead = seats.find((s) => s.is_lead) || seats[0];

  if (!state.selectedSeatId || !seats.some((s) => s.id === state.selectedSeatId)) {
    state.selectedSeatId = lead?.id || null;
  }

  renderAll();
}

// ============================================================================
// 2. WEBSOCKET LIVE UPDATES (MULTI-PROJECT AWARE)
// ============================================================================
function connectWebSocket() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  const badge = document.getElementById('wsBadge');

  ws.onopen = () => {
    badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span> Canlı Akış Aktif`;
    badge.className =
      'text-xs px-2.5 py-1 rounded-full bg-emerald-950/60 text-emerald-300 border border-emerald-700/50 flex items-center gap-1.5';
  };

  ws.onclose = () => {
    badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-rose-400"></span> Bağlantı Kesildi`;
    badge.className =
      'text-xs px-2.5 py-1 rounded-full bg-rose-950/60 text-rose-300 border border-rose-700/50 flex items-center gap-1.5';
    setTimeout(connectWebSocket, 2500);
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleRealtimeEvent(msg);
    } catch (e) {
      console.error('WS parse error:', e);
    }
  };
}

function recomputeTeamStats(teamObj) {
  if (!teamObj) return;
  const seats = teamObj.seats || [];
  const tasks = teamObj.tasks || [];
  const questions = teamObj.questions || [];
  teamObj.stats = {
    running_seats: seats.filter((s) => s.status === 'RUNNING').length,
    waiting_seats: seats.filter((s) => s.status === 'WAITING_USER' || s.status === 'WAITING_MANAGER').length,
    active_tasks: tasks.filter((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED_MANAGER').length,
    completed_tasks: tasks.filter((t) => t.status === 'COMPLETED').length,
    escalated_questions: questions.filter((q) => q.status === 'ESCALATED_TO_USER').length,
  };
}

function handleRealtimeEvent(evt) {
  const { team_id, type, payload } = evt;

  // 1. Update background/multi-project state in `state.teams`
  const teamInList = state.teams.find((t) => t.id === team_id);
  if (teamInList) {
    if (type === 'SEAT_UPDATED' && teamInList.seats) {
      const sIdx = teamInList.seats.findIndex((s) => s.id === payload.id);
      if (sIdx !== -1) {
        teamInList.seats[sIdx] = { ...teamInList.seats[sIdx], ...payload };
      }
      recomputeTeamStats(teamInList);
      renderProjectsDock();
      if (state.centerTab === 'matrix') renderMatrixView();
    } else if (type === 'TASK_UPDATED') {
      teamInList.tasks = teamInList.tasks || [];
      const tIdx = teamInList.tasks.findIndex((t) => t.id === payload.id);
      if (tIdx !== -1) teamInList.tasks[tIdx] = payload;
      else teamInList.tasks.unshift(payload);
      recomputeTeamStats(teamInList);
      renderProjectsDock();
      if (state.centerTab === 'matrix') renderMatrixView();
    } else if (type === 'QUESTION_UPDATED') {
      teamInList.questions = teamInList.questions || [];
      const qIdx = teamInList.questions.findIndex((q) => q.id === payload.id);
      if (qIdx !== -1) teamInList.questions[qIdx] = payload;
      else teamInList.questions.unshift(payload);
      recomputeTeamStats(teamInList);
      renderProjectsDock();
      if (state.centerTab === 'matrix') renderMatrixView();
    }
  }

  // 2. If event is for the currently focused project, update active views
  if (!state.teamData || team_id !== state.activeTeamId) return;

  if (type === 'SEAT_UPDATED') {
    const idx = state.teamData.team.seats.findIndex((s) => s.id === payload.id);
    if (idx !== -1) {
      state.teamData.team.seats[idx] = { ...state.teamData.team.seats[idx], ...payload };
    }
    renderHeaderBar();
    renderNodeGraph();
    if (state.selectedSeatId === payload.id) {
      renderInspectorHeader();
      renderInspectorFiles();
    }
  } else if (type === 'TASK_UPDATED') {
    const idx = state.teamData.tasks.findIndex((t) => t.id === payload.id);
    if (idx !== -1) {
      state.teamData.tasks[idx] = payload;
    } else {
      state.teamData.tasks.unshift(payload);
    }
    renderHeaderBar();
    renderNodeGraph();
    renderTasksAndQuestionsView();
  } else if (type === 'QUESTION_UPDATED') {
    const idx = state.teamData.questions.findIndex((q) => q.id === payload.id);
    if (idx !== -1) {
      state.teamData.questions[idx] = payload;
    } else {
      state.teamData.questions.unshift(payload);
    }
    renderHeaderBar();
    renderEscalatedQuestions();
    renderNodeGraph();
    renderTasksAndQuestionsView();
  } else if (type === 'NEW_MESSAGE') {
    state.teamData.messages.push(payload);
    renderChatStream();
  } else if (type === 'ACTIVITY_LOG') {
    state.teamData.activity_logs.push(payload);
    if (state.selectedSeatId === payload.seat_id) {
      renderInspectorActivity();
    }
  } else if (type === 'TERMINAL_CHUNK') {
    const prev = state.terminalBuffers[payload.seat_id] || '';
    state.terminalBuffers[payload.seat_id] = (prev + payload.chunk).slice(-25000);
    if (state.selectedSeatId === payload.seat_id && state.inspectorTab === 'terminal') {
      const termEl = document.getElementById('inspectorTerminal');
      termEl.textContent = state.terminalBuffers[payload.seat_id];
      termEl.scrollTop = termEl.scrollHeight;
    }
  }
}

// ============================================================================
// 3. MASTER RENDER & LEFT INDEPENDENT PROJECTS + TEAMS DOCK
// ============================================================================
function renderAll() {
  renderProjectsDock();
  renderTeamsDock();
  renderHeaderBar();
  renderChatTargets();
  renderEscalatedQuestions();
  renderChatStream();
  renderNodeGraph();
  renderMatrixView();
  renderTasksAndQuestionsView();
  renderInspector();
}

function getActiveProjectObj() {
  return (
    state.savedProjects.find((p) => p.id === state.activeProjectId) ||
    state.savedProjects.find((p) => p.team_id === state.activeTeamId) ||
    null
  );
}

function renderProjectsDock() {
  const container = document.getElementById('projectsDockList');
  if (!container) return;

  const projectsList = state.savedProjects || [];
  const matrixCountEl = document.getElementById('matrixProjectCount');
  if (matrixCountEl) matrixCountEl.textContent = String(projectsList.length || state.teams.length);

  if (projectsList.length === 0) {
    container.innerHTML = `<div class="text-xs text-slate-500 text-center py-4 px-2 border border-dashed border-slate-800 rounded-xl">Henüz proje eklenmemiş. "+ Proje" butonuna tıklayın. (Ekipleriniz altta bağımsız korunur)</div>`;
    return;
  }

  container.innerHTML = projectsList
    .map((p) => {
      const isActive = p.id === state.activeProjectId;
      const assignedTeam = state.teams.find((t) => t.id === p.team_id) || p.team || null;
      const seats = assignedTeam?.seats || p.seats || [];
      const shortPath = String(p.project_path || '').replace(/^C:\\Users\\[^\\]+\\/i, '~\\');

      return `
        <div
          data-project-id="${escapeHtml(p.id)}"
          class="dock-project-card cursor-pointer rounded-xl p-2 border transition ${
            isActive
              ? 'border-sky-500 bg-sky-950/30 shadow-md shadow-sky-950/30'
              : 'border-slate-800 bg-slate-950/70 hover:border-slate-700'
          }"
        >
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 truncate">
              <span class="w-2 h-2 rounded-full shrink-0 ${isActive ? 'bg-sky-400' : 'bg-slate-500'}"></span>
              <span class="text-xs font-bold text-white truncate">${escapeHtml(p.name)}</span>
            </div>
            <button
              type="button"
              data-edit-project="${escapeHtml(p.id)}"
              class="btn-dock-edit-proj text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-1.5 py-0.5 rounded shrink-0"
              title="Proje ayarlarını düzenle veya sil (Ekip korunur)"
            >
              ⚙️
            </button>
          </div>
          <div class="text-[11px] text-slate-400 font-mono truncate mt-0.5" title="${escapeHtml(p.project_path)}">
            📁 ${escapeHtml(shortPath)}
          </div>
          <div class="mt-1.5 pt-1 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
            <span class="text-indigo-300 font-medium truncate" title="Atanan Bağımsız Ekip">
              👥 ${escapeHtml(assignedTeam ? assignedTeam.name : 'Ekip Atanmadı')}
            </span>
            <span class="text-[10px] text-slate-400 shrink-0">${seats.length || assignedTeam?.seat_count || 0} Ajan</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.dock-project-card').forEach((card) => {
    card.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-dock-edit-proj')) return;
      const pid = card.dataset.projectId;
      const proj = state.savedProjects.find((x) => x.id === pid);
      if (!proj) return;
      state.activeProjectId = proj.id;
      try {
        await fetchJson(`/api/saved-projects/${proj.id}/activate`, {
          method: 'POST',
          body: JSON.stringify({ team_id: proj.team_id }),
        });
      } catch {}
      if (proj.team_id) {
        state.activeTeamId = proj.team_id;
        await loadTeamState(proj.team_id);
      } else {
        renderAll();
      }
      if (state.centerTab === 'matrix') setCenterTab('graph');
    });
  });

  container.querySelectorAll('.btn-dock-edit-proj').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const proj = state.savedProjects.find((x) => x.id === btn.dataset.editProject);
      if (proj) openProjectModal('edit', proj);
    });
  });
}

function renderTeamsDock() {
  const container = document.getElementById('teamsDockList');
  if (!container) return;

  if (state.teams.length === 0) {
    container.innerHTML = `<div class="text-xs text-slate-500 text-center py-4 border border-dashed border-slate-800 rounded-xl">Henüz bağımsız ekip yok. "+ Ekip" butonuna tıklayın.</div>`;
    return;
  }

  container.innerHTML = state.teams
    .map((t) => {
      const isActive = t.id === state.activeTeamId;
      const seats = t.seats || [];
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const assignedCount = state.savedProjects.filter((p) => p.team_id === t.id).length;

      return `
        <div
          data-team-id="${escapeHtml(t.id)}"
          class="dock-team-card cursor-pointer rounded-xl p-2 border transition ${
            isActive
              ? 'border-indigo-500 bg-indigo-950/35 shadow-md shadow-indigo-950/40'
              : 'border-slate-800 bg-slate-950/70 hover:border-slate-700'
          }"
        >
          <div class="flex items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5 truncate">
              <span class="text-xs">👥</span>
              <span class="text-xs font-bold text-white truncate">${escapeHtml(t.name)}</span>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                ${seats.length} Ajan
              </span>
              <button
                type="button"
                data-edit-team="${escapeHtml(t.id)}"
                class="btn-dock-edit-team text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-1.5 py-0.5 rounded"
                title="Bağımsız ekibi ve ajan düğümlerini düzenle"
              >
                ⚙️
              </button>
            </div>
          </div>
          <div class="mt-1 flex items-center justify-between text-[11px] text-slate-400">
            <span class="truncate">👑 ${escapeHtml(lead ? lead.name.split('(')[0].trim() : '-')}</span>
            <span class="text-[10px] text-indigo-300 shrink-0" title="Projeler silinse de bu ekip korunur">
              🛡️ ${assignedCount > 0 ? `${assignedCount} Projede` : 'Bağımsız'}
            </span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.dock-team-card').forEach((card) => {
    card.addEventListener('click', async (e) => {
      if (e.target.closest('.btn-dock-edit-team')) return;
      const tid = card.dataset.teamId;
      if (!tid) return;
      state.activeTeamId = tid;
      const activeProj = getActiveProjectObj();
      if (activeProj && activeProj.team_id !== tid) {
        activeProj.team_id = tid;
        persistLocalProjectsFallback();
        try {
          await fetchJson(`/api/saved-projects/${activeProj.id}/activate`, {
            method: 'POST',
            body: JSON.stringify({ team_id: tid }),
          });
        } catch {}
      }
      await loadTeamState(tid);
      if (state.centerTab === 'matrix') setCenterTab('graph');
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

function renderHeaderBar() {
  if (!state.teamData) return;
  const { team, tasks, questions } = state.teamData;
  const seats = team.seats || [];
  const activeProj = getActiveProjectObj();

  const titleEl = document.getElementById('activeProjectTitle');
  if (titleEl) {
    titleEl.textContent = activeProj ? `${activeProj.name}` : team.name;
  }

  const isoBadge = document.getElementById('activeProjectIsolationBadge');
  if (isoBadge) {
    const useWt = activeProj ? activeProj.use_worktrees : team.use_worktrees;
    isoBadge.textContent = useWt ? '🌿 İzole Git Worktree' : '📁 Doğrudan Klasör';
  }

  // Populate quick project directory selector in top toolbar
  const projSel = document.getElementById('projectQuickSelect');
  if (projSel) {
    const currentPath = activeProj?.project_path || team.project_path;
    const allPaths = new Map();
    if (currentPath) {
      allPaths.set(currentPath, `${currentPath} (Aktif)`);
    }
    for (const sp of state.savedProjects || []) {
      if (sp.project_path && !allPaths.has(sp.project_path)) {
        allPaths.set(sp.project_path, `📂 ${sp.name} — ${sp.project_path}`);
      }
    }
    for (const p of state.availableProjects || []) {
      if (!allPaths.has(p.path)) {
        allPaths.set(p.path, `${p.name} — ${p.path}`);
      }
    }
    projSel.innerHTML = [...allPaths.entries()]
      .map(([pPath, label]) => `<option value="${escapeHtml(pPath)}">${escapeHtml(label)}</option>`)
      .join('');
    if (currentPath) projSel.value = currentPath;
  }

  // Populate independent team quick selector in top toolbar
  const teamSel = document.getElementById('activeTeamQuickSelect');
  if (teamSel) {
    teamSel.innerHTML = state.teams
      .map(
        (t) =>
          `<option value="${escapeHtml(t.id)}" ${t.id === team.id ? 'selected' : ''}>👥 ${escapeHtml(
            t.name
          )} (${(t.seats || []).length} Ajan)</option>`
      )
      .join('');
    teamSel.value = team.id;
  }

  const activeTasks = tasks.filter((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED_MANAGER').length;
  const openQuestions = questions.filter((q) => q.status !== 'ANSWERED').length;

  document.getElementById('statsSummary').textContent =
    `${seats.length} Ajan Düğümü (${team.name}) • ${activeTasks} Aktif Görev • ${openQuestions} Açık Soru`;
  document.getElementById('taskCountTab').textContent = String(tasks.length + questions.length);
}

// ============================================================================
// 4. VIEW 1: INTERACTIVE PAN / ZOOM / DRAG NODE-GRAPH CANVAS (#viewGraphCanvas)
// ============================================================================
const GRAPH_ZOOM_MIN = 0.35;
const GRAPH_ZOOM_MAX = 1.8;
const GRAPH_GRID_SIZE = 22;
const USER_NODE_ID = 'user-node';
const NODE_DEFAULT_SIZE = {
  user: { w: 300, h: 84 },
  lead: { w: 340, h: 250 },
  worker: { w: 320, h: 250 },
};

// Per-team node coordinates; state.nodePositions always points at the active team's map.
state.nodePositionsByTeam = {};
state.nodePositions = {};
state.graphView = { panX: 0, panY: 0, zoom: 1 };
state.graphTeamId = null;
state.graphNeedsFit = true;
state.graphEdges = [];
state.graphDrag = null; // { mode: 'pan' | 'node', ... }
state.graphSuppressClick = false;

const SUB_STATE_STEPS = ['Görev', 'Düşünce', 'Araç', 'Rapor'];

// Derives the live sub-state from the seat status and the emoji-prefixed current_action set by the orchestrator.
function deriveSubState(seat) {
  const action = String(seat.current_action || '');
  if (seat.status === 'ERROR') {
    return { icon: '⛔', label: 'Hata', step: 0, tone: 'text-rose-300' };
  }
  if (seat.status === 'WAITING_MANAGER' || seat.status === 'WAITING_USER' || /^(❓|🔔)/u.test(action)) {
    return { icon: '⏳', label: 'Bekliyor', step: 1, tone: 'text-amber-300' };
  }
  if (/^✅/u.test(action)) {
    return { icon: '✅', label: 'Rapor Sundu', step: 4, tone: 'text-emerald-300', done: true };
  }
  if (seat.status === 'RUNNING') {
    if (/^🛠/u.test(action) || /araç|komut|tool/i.test(action)) {
      return { icon: '🛠️', label: 'Araç Çalıştırıyor', step: 3, tone: 'text-violet-300' };
    }
    if (/^💭/u.test(action) || /düşün|akıl yürüt|think/i.test(action)) {
      return { icon: '💭', label: 'Düşünüyor', step: 2, tone: 'text-sky-300' };
    }
    if (/^✍/u.test(action) || /yanıt üret|respond/i.test(action)) {
      return { icon: '✍️', label: 'Yanıt Üretiyor', step: 4, tone: 'text-emerald-300' };
    }
    return { icon: '🚀', label: 'Görevi Başlattı', step: 1, tone: 'text-sky-300' };
  }
  return { icon: '⏳', label: 'Bekliyor', step: 0, tone: 'text-slate-400' };
}

function renderStageBar(sub) {
  return `
    <div class="mt-2.5 grid grid-cols-4 gap-1">
      ${SUB_STATE_STEPS.map((name, idx) => {
        const n = idx + 1;
        const reached = n <= sub.step;
        const isCurrent = n === sub.step && !sub.done;
        const bar = reached ? (sub.done ? 'bg-emerald-400' : isCurrent ? 'bg-sky-400 animate-pulse' : 'bg-sky-500/70') : 'bg-slate-700/70';
        const text = reached ? 'text-slate-200' : 'text-slate-500';
        return `
          <div class="flex flex-col gap-1">
            <span class="h-1 rounded-full ${bar}"></span>
            <span class="text-[10px] text-center ${text}">${name}</span>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

const NEON_BORDER = {
  IDLE: 'border-slate-600/60',
  RUNNING: 'border-sky-400/80 shadow-[0_0_28px_-6px_rgba(56,189,248,0.65)]',
  WAITING_MANAGER: 'border-amber-400/80 shadow-[0_0_28px_-6px_rgba(245,158,11,0.6)]',
  WAITING_USER: 'border-rose-400/80 shadow-[0_0_28px_-6px_rgba(244,63,94,0.6)]',
  ERROR: 'border-rose-500/90 shadow-[0_0_28px_-6px_rgba(244,63,94,0.7)]',
};

function renderSeatNodeCard(seat, { isLead, leadName, currentTask, workerCount, pendingCount }) {
  const cli = CLI_META[seat.cli] || CLI_META.agy;
  const st = STATUS_META[seat.status] || STATUS_META.IDLE;
  const sub = deriveSubState(seat);
  const isSelected = state.selectedSeatId === seat.id;
  const modelName = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  const gitCount = (seat.git_changes || []).length;
  const width = isLead ? NODE_DEFAULT_SIZE.lead.w : NODE_DEFAULT_SIZE.worker.w;
  const border = isSelected
    ? isLead
      ? 'border-amber-300 ring-2 ring-amber-400/40'
      : 'border-indigo-400 ring-2 ring-indigo-500/40'
    : isLead && seat.status === 'IDLE'
    ? 'border-amber-500/70 shadow-[0_0_28px_-8px_rgba(245,158,11,0.5)]'
    : NEON_BORDER[seat.status] || NEON_BORDER.IDLE;

  return `
    <div
      data-node-id="${escapeHtml(seat.id)}"
      data-seat-id="${escapeHtml(seat.id)}"
      style="width:${width}px"
      class="graph-node-card absolute cursor-grab rounded-2xl bg-slate-900/70 backdrop-blur-xl border-2 p-3.5 transition-[border-color,box-shadow] ${border} ${
        seat.status === 'RUNNING' ? 'node-running' : ''
      }"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <div class="w-9 h-9 rounded-xl ${
            isLead ? 'bg-amber-500/20 border-amber-400/50' : 'bg-slate-800/80 border-slate-700'
          } border flex items-center justify-center text-base shrink-0">
            ${isLead ? '👑' : getRoleIcon(seat.role, false)}
          </div>
          <div class="min-w-0">
            ${
              isLead
                ? `<div class="text-[10px] font-extrabold uppercase tracking-wider text-amber-300">Takım Yöneticisi (Lead)</div>`
                : ''
            }
            <div class="text-[13px] font-semibold text-white truncate" title="${escapeHtml(seat.name)}">${escapeHtml(seat.name)}</div>
            <div class="text-[11px] text-slate-400 truncate" title="${escapeHtml(seat.role)}">${escapeHtml(seat.role)}</div>
          </div>
        </div>
        <span class="text-[11px] px-2 py-0.5 rounded-full border flex items-center gap-1 shrink-0 ${st.badge}">
          <span class="w-1.5 h-1.5 rounded-full ${st.dot}"></span>
          <span>${escapeHtml(st.shortLabel)}</span>
        </span>
      </div>

      <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
        <span class="text-[11px] font-bold px-2 py-0.5 rounded-md border ${cli.badgeClass}">${cli.icon} ${escapeHtml(cli.shortLabel)}</span>
        <span class="text-[11px] font-mono px-2 py-0.5 rounded-md bg-slate-950/80 text-slate-200 border border-slate-800" title="Çalışan Model">🧠 ${escapeHtml(modelName)}</span>
        ${gitCount > 0 ? `<span class="text-[11px] bg-amber-500/20 text-amber-300 border border-amber-500/30 px-1.5 py-0.5 rounded-md">📝 ${gitCount} dosya</span>` : ''}
      </div>

      <div class="mt-2.5 rounded-xl bg-slate-950/70 border border-slate-800/90 px-2.5 py-2 space-y-1.5">
        <div class="flex items-center justify-between gap-2 text-[11px]">
          <span class="font-semibold ${sub.tone}">${sub.icon} ${escapeHtml(sub.label)}</span>
          ${
            isLead
              ? `<span class="text-amber-300/90">🔗 ${workerCount} uzman${pendingCount > 0 ? ` • 🔔 ${pendingCount}` : ''}</span>`
              : `<span class="text-slate-400 truncate max-w-[130px]" title="Kime Bağlı">👑 ${escapeHtml(leadName)}</span>`
          }
        </div>
        <div class="text-[11px] font-mono text-slate-300 truncate" title="${escapeHtml(seat.current_action || 'Hazır')}">▶ ${escapeHtml(
          seat.current_action || 'Hazır'
        )}</div>
        <div class="text-[11px] text-slate-200 truncate" title="${escapeHtml(currentTask ? currentTask.title : 'Görev Bekliyor')}">📋 ${escapeHtml(
          currentTask ? currentTask.title : 'Hazır (Görev Bekliyor)'
        )}</div>
        ${renderStageBar(sub)}
      </div>

      <div class="mt-2.5 flex justify-end">
        <button
          type="button"
          data-inspect-seat="${escapeHtml(seat.id)}"
          class="btn-open-inspector text-[11px] bg-slate-800/80 hover:bg-indigo-600 text-slate-200 hover:text-white border border-slate-700 px-2.5 py-0.5 rounded-md transition"
        >
          🔍 İncele
        </button>
      </div>
    </div>
  `;
}

function renderUserNodeCard(pendingCount) {
  return `
    <div
      data-node-id="${USER_NODE_ID}"
      style="width:${NODE_DEFAULT_SIZE.user.w}px"
      class="graph-node-card absolute cursor-grab rounded-2xl bg-indigo-950/60 backdrop-blur-xl border-2 ${
        pendingCount > 0 ? 'border-amber-400/80 shadow-[0_0_28px_-6px_rgba(245,158,11,0.6)]' : 'border-indigo-400/60 shadow-[0_0_28px_-8px_rgba(99,102,241,0.6)]'
      } px-4 py-3 flex items-center gap-3"
    >
      <span class="text-2xl">👤</span>
      <div class="min-w-0 flex-1">
        <div class="text-[13px] font-semibold text-white">Siz (Product Owner)</div>
        <div class="text-[11px] text-indigo-300">Hedef belirler, eskale soruları yanıtlar</div>
      </div>
      ${
        pendingCount > 0
          ? `<span class="text-[11px] bg-amber-500 text-slate-950 font-extrabold px-2 py-0.5 rounded-full animate-bounce shrink-0">🔔 ${pendingCount}</span>`
          : ''
      }
    </div>
  `;
}

function getGraphCanvas() {
  return document.getElementById('viewGraphCanvas');
}

function measureGraphNode(nodeId, fallback) {
  const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(nodeId)}"]`);
  const w = el?.offsetWidth || fallback.w;
  const h = el?.offsetHeight || fallback.h;
  return { w, h };
}

function graphNodeKind(nodeId) {
  if (nodeId === USER_NODE_ID) return 'user';
  const lead = getGraphLead();
  return lead && lead.id === nodeId ? 'lead' : 'worker';
}

function getGraphLead() {
  const seats = state.teamData?.team?.seats || [];
  return seats.find((s) => s.is_lead) || seats[0] || null;
}

function getGraphNodeIds() {
  const seats = state.teamData?.team?.seats || [];
  const lead = getGraphLead();
  if (!lead) return [];
  return [USER_NODE_ID, lead.id, ...seats.filter((s) => s.id !== lead.id).map((s) => s.id)];
}

// Hierarchical layout: Product Owner on top, Lead in the middle, workers spread below (wrapping every 5).
// When onlyMissing is true, existing (user-dragged) positions are kept.
function autoLayoutNodes(onlyMissing = false) {
  const seats = state.teamData?.team?.seats || [];
  const lead = getGraphLead();
  if (!lead) return;
  const workers = seats.filter((s) => s.id !== lead.id);
  const pos = state.nodePositions;
  const place = (id, x, y) => {
    if (!onlyMissing || !pos[id]) pos[id] = { x: Math.round(x), y: Math.round(y) };
  };

  const userSize = measureGraphNode(USER_NODE_ID, NODE_DEFAULT_SIZE.user);
  const leadSize = measureGraphNode(lead.id, NODE_DEFAULT_SIZE.lead);
  const workerSizes = workers.map((w) => measureGraphNode(w.id, NODE_DEFAULT_SIZE.worker));
  const workerW = Math.max(NODE_DEFAULT_SIZE.worker.w, ...workerSizes.map((s) => s.w));
  const workerH = Math.max(NODE_DEFAULT_SIZE.worker.h, ...workerSizes.map((s) => s.h));

  const GAP_X = 70;
  const LEVEL_GAP = 120;
  const WORKER_GAP = 170;
  const ROW_GAP = 80;
  const perRow = 5;

  place(USER_NODE_ID, -userSize.w / 2, 0);
  const leadY = userSize.h + LEVEL_GAP;
  place(lead.id, -leadSize.w / 2, leadY);
  const workersY = leadY + leadSize.h + WORKER_GAP;

  workers.forEach((w, idx) => {
    const row = Math.floor(idx / perRow);
    const rowCount = Math.min(perRow, workers.length - row * perRow);
    const col = idx - row * perRow;
    const rowWidth = rowCount * workerW + (rowCount - 1) * GAP_X;
    place(w.id, -rowWidth / 2 + col * (workerW + GAP_X), workersY + row * (workerH + ROW_GAP));
  });
}

function applyNodePositions() {
  document.querySelectorAll('#graphNodesLayer [data-node-id]').forEach((el) => {
    const p = state.nodePositions[el.dataset.nodeId];
    if (!p) return;
    el.style.left = `${p.x}px`;
    el.style.top = `${p.y}px`;
  });
}

function applyGraphViewport() {
  const viewport = document.getElementById('graphViewport');
  const canvas = getGraphCanvas();
  if (!viewport || !canvas) return;
  const { panX, panY, zoom } = state.graphView;
  viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  canvas.style.backgroundSize = `${GRAPH_GRID_SIZE * zoom}px ${GRAPH_GRID_SIZE * zoom}px`;
  canvas.style.backgroundPosition = `${panX}px ${panY}px`;
  const label = document.getElementById('graphZoomLabel');
  if (label) label.textContent = `%${Math.round(zoom * 100)}`;
}

function getGraphBounds() {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  getGraphNodeIds().forEach((id) => {
    const p = state.nodePositions[id];
    if (!p) return;
    const s = measureGraphNode(id, NODE_DEFAULT_SIZE[graphNodeKind(id)]);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + s.w);
    maxY = Math.max(maxY, p.y + s.h);
  });
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

function fitGraphToViewport() {
  const canvas = getGraphCanvas();
  const bounds = getGraphBounds();
  if (!canvas || !bounds) return;
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (!cw || !ch) {
    state.graphNeedsFit = true; // canvas hidden: fit once it becomes visible
    return;
  }
  const PAD = 56;
  const bw = Math.max(1, bounds.maxX - bounds.minX);
  const bh = Math.max(1, bounds.maxY - bounds.minY);
  const zoom = Math.min(1, Math.max(GRAPH_ZOOM_MIN, Math.min((cw - PAD * 2) / bw, (ch - PAD * 2) / bh)));
  state.graphView = {
    zoom,
    panX: (cw - bw * zoom) / 2 - bounds.minX * zoom,
    panY: (ch - bh * zoom) / 2 - bounds.minY * zoom,
  };
  state.graphNeedsFit = false;
  applyGraphViewport();
}

function zoomGraphAt(nextZoom, cx, cy) {
  const { panX, panY, zoom } = state.graphView;
  const z = Math.min(GRAPH_ZOOM_MAX, Math.max(GRAPH_ZOOM_MIN, nextZoom));
  const worldX = (cx - panX) / zoom;
  const worldY = (cy - panY) / zoom;
  state.graphView = { zoom: z, panX: cx - worldX * z, panY: cy - worldY * z };
  applyGraphViewport();
}

function zoomGraphByStep(factor) {
  const canvas = getGraphCanvas();
  if (!canvas) return;
  zoomGraphAt(state.graphView.zoom * factor, canvas.clientWidth / 2, canvas.clientHeight / 2);
}

function resetGraphLayout() {
  state.nodePositions = {};
  if (state.graphTeamId) state.nodePositionsByTeam[state.graphTeamId] = state.nodePositions;
  autoLayoutNodes(false);
  applyNodePositions();
  updateGraphEdges();
  fitGraphToViewport();
}

// Edge colours per theme: stroke = line, text = label text, plus the label pill fill.
const EDGE_TONES = {
  dark: {
    pill: '#192335',
    defaultText: '#e2e8f0',
    neutral: { stroke: '#475569', text: '#cbd5e1' },
    muted: { stroke: '#334155', text: '#cbd5e1' },
    indigo: { stroke: '#6366f1', text: '#c7d2fe' },
    amber: { stroke: '#f59e0b', text: '#fde68a' },
    sky: { stroke: '#38bdf8', text: '#7dd3fc' },
    emerald: { stroke: '#10b981', text: '#6ee7b7' },
    purple: { stroke: '#a855f7', text: '#d8b4fe' },
  },
  light: {
    pill: '#ffffff',
    defaultText: '#0f172a',
    neutral: { stroke: '#94a3b8', text: '#334155' },
    muted: { stroke: '#cbd5e1', text: '#334155' },
    indigo: { stroke: '#4f46e5', text: '#3730a3' },
    amber: { stroke: '#d97706', text: '#92400e' },
    sky: { stroke: '#0284c7', text: '#075985' },
    emerald: { stroke: '#059669', text: '#065f46' },
    purple: { stroke: '#9333ea', text: '#6b21a8' },
  },
};

// Redraws every Bezier edge from current node positions; called on render and on every drag move.
function updateGraphEdges() {
  const svg = document.getElementById('graphEdgesSvg');
  if (!svg) return;
  const pos = state.nodePositions;
  const box = (id) => {
    const p = pos[id];
    if (!p) return null;
    const s = measureGraphNode(id, NODE_DEFAULT_SIZE[graphNodeKind(id)]);
    return { x: p.x, y: p.y, w: s.w, h: s.h, cx: p.x + s.w / 2, cy: p.y + s.h / 2 };
  };

  const palette = EDGE_TONES[state.theme] || EDGE_TONES.dark;
  const paths = [];
  const labels = [];
  state.graphEdges.forEach((edge) => {
    const tone = palette[edge.tone] || palette.neutral;
    const a = box(edge.from);
    const b = box(edge.to);
    if (!a || !b) return;

    let d;
    let mid;
    if (edge.kind === 'review') {
      // Purple cross-review arc between two worker nodes, bowing below them.
      const x1 = a.cx;
      const y1 = a.y + a.h;
      const x2 = b.cx;
      const y2 = b.y + b.h;
      const dip = Math.max(y1, y2) + 70 + Math.abs(x2 - x1) * 0.08;
      d = `M ${x1} ${y1} C ${x1} ${dip}, ${x2} ${dip}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: dip - 18 };
    } else {
      // Parent bottom-centre -> child top-centre (or reverse when the child sits above the parent).
      const below = b.cy >= a.cy;
      const x1 = a.cx + (edge.offset || 0);
      const y1 = below ? a.y + a.h : a.y;
      const x2 = b.cx + (edge.offset || 0);
      const y2 = below ? b.y : b.y + b.h;
      const bend = Math.max(40, Math.abs(y2 - y1) * 0.5) * (below ? 1 : -1);
      d = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      mid = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
      paths.push(`<circle cx="${x2}" cy="${y2}" r="4.5" fill="${tone.stroke}" />`);
      paths.push(`<circle cx="${x1}" cy="${y1}" r="3.5" fill="${tone.stroke}" opacity="0.8" />`);
    }

    paths.unshift(
      `<path d="${d}" fill="none" stroke="${tone.stroke}" stroke-width="${edge.width || 2.4}" stroke-linecap="round" ${
        edge.cls ? `class="${edge.cls}"` : edge.dashed ? 'stroke-dasharray="5 6"' : ''
      } />`
    );

    if (edge.label) {
      const w = Math.max(70, [...edge.label].length * 6.6 + 18);
      labels.push(`
        <rect x="${mid.x - w / 2}" y="${mid.y - 11}" width="${w}" height="21" rx="7" fill="${palette.pill}" fill-opacity="0.94" stroke="${tone.stroke}" stroke-width="1.2" />
        <text x="${mid.x}" y="${mid.y + 3.5}" text-anchor="middle" fill="${tone.text || palette.defaultText}" font-size="11" font-weight="600" font-family="Segoe UI, system-ui, sans-serif">${escapeHtml(
          edge.label
        )}</text>
      `);
    }
  });

  svg.innerHTML = paths.join('') + labels.join('');
}

function buildGraphEdges(lead, workers, tasks, questions, pendingUserQuestions) {
  const edges = [
    { from: USER_NODE_ID, to: lead.id, tone: 'indigo', cls: 'edge-down', offset: -10 },
    {
      from: USER_NODE_ID,
      to: lead.id,
      tone: pendingUserQuestions.length > 0 ? 'amber' : 'muted',
      cls: pendingUserQuestions.length > 0 ? 'edge-up' : '',
      offset: 10,
      label: pendingUserQuestions.length > 0 ? '🔔 Yanıtınız Bekleniyor' : 'Hedef & Rapor Akışı',
    },
  ];

  workers.forEach((w) => {
    const workerTasks = (tasks || []).filter((t) => t.assigned_seat_id === w.id);
    const activeTask = workerTasks.find((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED_MANAGER');
    const completedTask = workerTasks.find((t) => t.status === 'COMPLETED');
    const openWorkerQ = (questions || []).find((q) => q.from_seat_id === w.id && q.status !== 'ANSWERED');

    let edge = { from: lead.id, to: w.id, tone: 'neutral', dashed: true, label: '🔗 Bağlı' };
    if (w.status === 'WAITING_MANAGER' || openWorkerQ) {
      edge = { ...edge, tone: 'amber', cls: 'edge-up', label: '❓ Soru Soruyor' };
    } else if (w.status === 'RUNNING' || activeTask) {
      edge = { ...edge, tone: 'sky', cls: 'edge-down', label: activeTask ? `⚡ ${activeTask.id}` : '⚡ Görev Akışı' };
    } else if (completedTask) {
      edge = { ...edge, tone: 'emerald', dashed: false, label: '✅ Rapor Sundu' };
    }
    edges.push(edge);
  });

  if (workers.length >= 2) {
    edges.push({
      from: workers[0].id,
      to: workers[workers.length - 1].id,
      kind: 'review',
      tone: 'purple',
      dashed: true,
      width: 1.6,
      label: '🔍 Çapraz Denetim',
    });
  }
  return edges;
}

function renderNodeGraph() {
  const layer = document.getElementById('graphNodesLayer');
  if (!layer || !state.teamData) return;

  const { team, tasks, questions } = state.teamData;
  const seats = team.seats || [];
  const lead = getGraphLead();
  const workers = seats.filter((s) => s.id !== lead?.id);
  const emptyHint = document.getElementById('graphEmptyHint');

  if (state.graphTeamId !== team.id) {
    state.graphTeamId = team.id;
    state.nodePositions = state.nodePositionsByTeam[team.id] || (state.nodePositionsByTeam[team.id] = {});
    state.graphNeedsFit = true;
  }

  if (!lead) {
    layer.innerHTML = '';
    state.graphEdges = [];
    updateGraphEdges();
    emptyHint?.classList.remove('hidden');
    return;
  }
  emptyHint?.classList.add('hidden');

  const pendingUserQuestions = (questions || []).filter((q) => q.status === 'ESCALATED_TO_USER');
  const leadName = lead.name.split('(')[0].trim();
  const currentTaskOf = (seatId) => {
    const seatTasks = (tasks || []).filter((t) => t.assigned_seat_id === seatId);
    return seatTasks.find((t) => t.status === 'IN_PROGRESS' || t.status === 'BLOCKED_MANAGER') || seatTasks[0];
  };

  layer.innerHTML = [
    renderUserNodeCard(pendingUserQuestions.length),
    renderSeatNodeCard(lead, {
      isLead: true,
      leadName,
      currentTask: currentTaskOf(lead.id),
      workerCount: workers.length,
      pendingCount: pendingUserQuestions.length,
    }),
    ...workers.map((w) => renderSeatNodeCard(w, { isLead: false, leadName, currentTask: currentTaskOf(w.id) })),
  ].join('');

  state.graphEdges = buildGraphEdges(lead, workers, tasks, questions, pendingUserQuestions);

  const hasAllPositions = getGraphNodeIds().every((id) => state.nodePositions[id]);
  if (!hasAllPositions) autoLayoutNodes(Object.keys(state.nodePositions).length > 0);
  applyNodePositions();
  updateGraphEdges();
  if (state.graphNeedsFit) fitGraphToViewport();
  else applyGraphViewport();

  // Card click selects the node (ignored right after a drag); "🔍 İncele" also opens the inspector.
  layer.querySelectorAll('.graph-node-card[data-seat-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (state.graphSuppressClick) return;
      state.selectedSeatId = card.dataset.seatId;
      renderNodeGraph();
      renderInspector();
      if (e.target.closest('.btn-open-inspector')) setRightTab('inspector');
    });
  });
}

function bindGraphCanvasEvents() {
  const canvas = getGraphCanvas();
  if (!canvas) return;

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0015);
      zoomGraphAt(state.graphView.zoom * factor, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('#graphControls, #graphStatusStrip, button, input, select, textarea')) return;

    const nodeEl = e.target.closest('[data-node-id]');
    if (nodeEl) {
      const p = state.nodePositions[nodeEl.dataset.nodeId];
      if (!p) return;
      state.graphDrag = { mode: 'node', nodeId: nodeEl.dataset.nodeId, startX: e.clientX, startY: e.clientY, originX: p.x, originY: p.y, moved: false };
    } else {
      state.graphDrag = { mode: 'pan', startX: e.clientX, startY: e.clientY, originX: state.graphView.panX, originY: state.graphView.panY, moved: false };
    }
    canvas.classList.add('cursor-grabbing');
  });

  window.addEventListener('pointermove', (e) => {
    const drag = state.graphDrag;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;

    if (drag.mode === 'pan') {
      state.graphView.panX = drag.originX + dx;
      state.graphView.panY = drag.originY + dy;
      applyGraphViewport();
      return;
    }

    const zoom = state.graphView.zoom;
    const next = { x: Math.round(drag.originX + dx / zoom), y: Math.round(drag.originY + dy / zoom) };
    state.nodePositions[drag.nodeId] = next;
    // Re-query each move: a realtime re-render may have replaced the card element mid-drag.
    const el = document.querySelector(`#graphNodesLayer [data-node-id="${CSS.escape(drag.nodeId)}"]`);
    if (el) {
      el.style.left = `${next.x}px`;
      el.style.top = `${next.y}px`;
      el.classList.add('z-10');
    }
    updateGraphEdges();
  });

  const endDrag = () => {
    const drag = state.graphDrag;
    if (!drag) return;
    state.graphDrag = null;
    canvas.classList.remove('cursor-grabbing');
    document.querySelectorAll('#graphNodesLayer .z-10').forEach((el) => el.classList.remove('z-10'));
    if (drag.moved) {
      // Swallow the click that follows a drag so the node is not re-selected / re-rendered.
      state.graphSuppressClick = true;
      setTimeout(() => {
        state.graphSuppressClick = false;
      }, 0);
    }
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  document.getElementById('btnGraphZoomIn').addEventListener('click', () => zoomGraphByStep(1.2));
  document.getElementById('btnGraphZoomOut').addEventListener('click', () => zoomGraphByStep(1 / 1.2));
  document.getElementById('graphZoomLabel').addEventListener('click', () => zoomGraphByStep(1 / state.graphView.zoom));
  document.getElementById('btnGraphFit').addEventListener('click', () => fitGraphToViewport());
  document.getElementById('btnGraphResetLayout').addEventListener('click', () => resetGraphLayout());
}

// ============================================================================
// 4b. CONFIGURATION, THEME, TYPOGRAPHY & RESIZABLE / SWAPPABLE PANELS
// ============================================================================
// Contract: GET /api/config -> { config } (or the bare object); POST /api/config <- full config.
// POST /api/config/test-provider <- { provider, endpoint, api_key? } -> { ok, models: [string | {id|name}], error? }.
// providers.*.api_key is only sent when the user typed a new value (omitted = keep the stored one)
// and is never written to localStorage.
const PROVIDER_IDS = ['agy', 'claude', 'codex', 'ollama', 'nvidia'];
const CONFIG_STORAGE_KEY = 'rig-config';
const PANEL_LIMITS = {
  leftDock: { key: 'left_width', cssVar: '--rig-left-w', min: 200, max: 480, def: 260 },
  rightPanel: { key: 'right_width', cssVar: '--rig-right-w', min: 340, max: 860, def: 520 },
};
const FONT_FAMILIES = {
  system: 'Segoe UI / Sistem',
  inter: 'Inter / Plus Jakarta Sans',
  mono: 'JetBrains Mono / Consolas',
  serif: 'Georgia / Serif',
};

const DEFAULT_CONFIG = {
  providers: {
    agy: { enabled: true, default_model: DEFAULT_MODELS.agy },
    claude: { enabled: true, default_model: DEFAULT_MODELS.claude },
    codex: { enabled: true, default_model: DEFAULT_MODELS.codex },
    ollama: { enabled: false, default_model: DEFAULT_MODELS.ollama, endpoint: 'http://127.0.0.1:11434' },
    nvidia: { enabled: false, default_model: DEFAULT_MODELS.nvidia, endpoint: 'https://integrate.api.nvidia.com/v1' },
  },
  failover: { enabled: true, auto_reroute: true, priority: [...PROVIDER_IDS] },
  ui: {
    theme: 'dark',
    font_family: 'system',
    font_size: 14,
    left_width: PANEL_LIMITS.leftDock.def,
    right_width: PANEL_LIMITS.rightPanel.def,
    swap_panels: false,
  },
};

state.configDraft = null;
state.configTab = 'providers';
state.configKeyDirty = false;
state.providerModels = {}; // provider -> [model ids] fetched via test-provider
let configSaveTimer = null;

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// Start from localStorage prefs (same source as the pre-paint script) so nothing flashes before loadConfig().
state.config = normalizeConfig(readLocalConfig());

// Deep-merges a partial config over defaults and repairs out-of-range / unknown values.
function normalizeConfig(raw = {}) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  PROVIDER_IDS.forEach((id) => {
    cfg.providers[id] = { ...cfg.providers[id], ...(raw.providers?.[id] || {}) };
    cfg.providers[id].enabled = Boolean(cfg.providers[id].enabled);
  });
  cfg.failover = { ...cfg.failover, ...(raw.failover || {}) };
  const prio = (cfg.failover.priority || []).filter((id) => PROVIDER_IDS.includes(id));
  cfg.failover.priority = [...new Set([...prio, ...PROVIDER_IDS])];
  cfg.ui = { ...cfg.ui, ...(raw.ui || {}) };
  cfg.ui.theme = cfg.ui.theme === 'light' ? 'light' : 'dark';
  if (!FONT_FAMILIES[cfg.ui.font_family]) cfg.ui.font_family = 'system';
  cfg.ui.font_size = clamp(Number(cfg.ui.font_size) || 14, 12, 18);
  cfg.ui.left_width = clamp(Number(cfg.ui.left_width) || PANEL_LIMITS.leftDock.def, PANEL_LIMITS.leftDock.min, PANEL_LIMITS.leftDock.max);
  cfg.ui.right_width = clamp(Number(cfg.ui.right_width) || PANEL_LIMITS.rightPanel.def, PANEL_LIMITS.rightPanel.min, PANEL_LIMITS.rightPanel.max);
  cfg.ui.swap_panels = Boolean(cfg.ui.swap_panels);
  return cfg;
}

function readLocalConfig() {
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || '{}') || {};
    const theme = localStorage.getItem('rig-theme');
    if (theme) raw.ui = { ...(raw.ui || {}), theme };
    return raw;
  } catch {
    return {};
  }
}

function saveConfigLocal(cfg) {
  try {
    const copy = structuredClone(cfg);
    PROVIDER_IDS.forEach((id) => delete copy.providers[id].api_key);
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(copy));
    localStorage.setItem('rig-theme', cfg.ui.theme);
  } catch {
    // storage unavailable (private mode): settings still apply for this session
  }
}

async function loadConfig() {
  const local = readLocalConfig();
  state.config = normalizeConfig(local);
  try {
    const data = await fetchJson('/api/config');
    const server = data?.config || data || {};
    // Server is the source of truth for providers/failover; local UI prefs win if the server has none.
    state.config = normalizeConfig({ ...server, ui: { ...(server.ui || {}), ...(local.ui || {}) } });
    state.configServerOnline = true;
  } catch {
    state.configServerOnline = false; // localStorage fallback
  }
  saveConfigLocal(state.config);
  applyUiConfig(state.config.ui);
}

function buildConfigPayload(cfg) {
  const payload = structuredClone(cfg);
  PROVIDER_IDS.forEach((id) => {
    const p = payload.providers[id];
    delete p.api_key_set;
    if (!(id === 'nvidia' && state.configKeyDirty)) delete p.api_key;
  });
  return payload;
}

// Saves locally first, then to the server. Returns true when the server accepted it.
async function persistConfig() {
  saveConfigLocal(state.config);
  try {
    await fetchJson('/api/config', { method: 'POST', body: JSON.stringify(buildConfigPayload(state.config)) });
    state.configServerOnline = true;
    return true;
  } catch {
    state.configServerOnline = false;
    return false;
  }
}

function schedulePersistConfig() {
  saveConfigLocal(state.config);
  clearTimeout(configSaveTimer);
  configSaveTimer = setTimeout(() => persistConfig(), 700);
}

function updateUiConfig(patch) {
  state.config.ui = normalizeConfig({ ...state.config, ui: { ...state.config.ui, ...patch } }).ui;
  applyUiConfig(state.config.ui);
  schedulePersistConfig();
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  const root = document.documentElement.classList;
  root.remove('dark', 'light');
  root.add(state.theme);
  const btn = document.getElementById('btnThemeToggle');
  if (btn) {
    btn.textContent = state.theme === 'dark' ? '☀️ Açık' : '🌙 Koyu';
    btn.title = state.theme === 'dark' ? 'Açık temaya geç' : 'Yumuşak koyu temaya geç';
  }
  updateGraphEdges();
}

function applyUiConfig(ui) {
  const root = document.documentElement;
  applyTheme(ui.theme);
  root.dataset.font = ui.font_family;
  root.style.setProperty('--rig-font-scale', String(ui.font_size / 14));
  root.style.setProperty('--rig-left-w', `${ui.left_width}px`);
  root.style.setProperty('--rig-right-w', `${ui.right_width}px`);
  root.classList.toggle('swap-panels', ui.swap_panels);
  const swapBtn = document.getElementById('btnSwapPanels');
  if (swapBtn) swapBtn.title = ui.swap_panels ? 'Yazışma paneli solda — sağa taşı' : 'Yazışma paneli sağda — sola taşı';
}

function togglePanel(panelId, btnId) {
  const panel = document.getElementById(panelId);
  const btn = document.getElementById(btnId);
  const collapsed = panel.classList.toggle('hidden');
  document.querySelector(`.rig-resizer[data-panel="${panelId}"]`)?.classList.toggle('hidden', collapsed);
  btn.classList.toggle('opacity-50', collapsed);
  btn.title = collapsed ? 'Paneli göster' : 'Paneli gizle';
}

function bindPanelResizers() {
  document.querySelectorAll('.rig-resizer').forEach((resizer) => {
    const panelId = resizer.dataset.panel;
    const limits = PANEL_LIMITS[panelId];

    resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const panel = document.getElementById(panelId);
      // Panel left of its splitter grows with +dx, right of it with -dx: works for both swap states.
      const sign = panel.getBoundingClientRect().left < resizer.getBoundingClientRect().left ? 1 : -1;
      const startX = e.clientX;
      const startW = panel.getBoundingClientRect().width;
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add('is-dragging');
      document.body.classList.add('is-resizing');

      const onMove = (ev) => {
        const w = Math.round(clamp(startW + sign * (ev.clientX - startX), limits.min, limits.max));
        state.config.ui[limits.key] = w;
        document.documentElement.style.setProperty(limits.cssVar, `${w}px`);
      };
      const onUp = () => {
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        resizer.removeEventListener('pointercancel', onUp);
        resizer.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing');
        schedulePersistConfig();
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
      resizer.addEventListener('pointercancel', onUp);
    });

    resizer.addEventListener('dblclick', () => updateUiConfig({ [limits.key]: limits.def }));
  });
}

// ---------------------------------------------------------------------------
// Providers helpers (team modal + seat defaults)
// ---------------------------------------------------------------------------
function isProviderEnabled(id) {
  return Boolean(state.config.providers[id]?.enabled);
}

function getDefaultModel(cli) {
  return state.config.providers[cli]?.default_model || DEFAULT_MODELS[cli] || '';
}

// ---------------------------------------------------------------------------
// Configuration modal
// ---------------------------------------------------------------------------
function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => (o[k] ??= {}), obj)[last] = value;
}

function openConfigModal() {
  state.configDraft = structuredClone(state.config);
  state.configKeyDirty = false;
  setConfigStatus(state.configServerOnline ? '' : '⚠️ Sunucu yapılandırması okunamadı — yerel (localStorage) ayarlar kullanılıyor.');
  renderConfigModal();
  document.getElementById('configModal').classList.remove('hidden');
}

function closeConfigModal({ revert }) {
  if (revert) applyUiConfig(state.config.ui); // drop live appearance preview
  state.configDraft = null;
  document.getElementById('configModal').classList.add('hidden');
}

function setConfigStatus(text, tone = 'text-slate-400') {
  const el = document.getElementById('configStatus');
  el.className = `text-xs truncate ${tone}`;
  el.textContent = text;
}

async function saveConfigFromModal() {
  state.config = normalizeConfig(state.configDraft);
  applyUiConfig(state.config.ui);
  clearTimeout(configSaveTimer);
  const ok = await persistConfig();
  if (!ok) {
    setConfigStatus('⚠️ Sunucuya kaydedilemedi — ayarlar yerel olarak kaydedildi (API token hariç).', 'text-amber-300');
    return;
  }
  closeConfigModal({ revert: false });
}

function renderConfigModal() {
  document.querySelectorAll('.config-tab-btn').forEach((btn) => {
    const active = btn.dataset.configTab === state.configTab;
    btn.className = `config-tab-btn w-full text-left text-xs font-semibold px-3 py-2 rounded-lg transition ${
      active ? 'bg-indigo-600 text-white shadow' : 'text-slate-300 hover:bg-slate-800'
    }`;
  });
  const body = document.getElementById('configBody');
  body.innerHTML =
    state.configTab === 'providers'
      ? renderConfigProviders()
      : state.configTab === 'failover'
      ? renderConfigFailover()
      : renderConfigAppearance();
}

function renderSwitch(path, checked) {
  return `<label class="rig-switch"><input type="checkbox" data-cfg-path="${path}" data-cfg-type="bool" ${checked ? 'checked' : ''} /><span></span></label>`;
}

const CFG_INPUT_CLS =
  'w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-indigo-500';

function renderConfigProviders() {
  const d = state.configDraft;
  const cards = PROVIDER_IDS.map((id) => {
    const p = d.providers[id];
    const meta = CLI_META[id];
    const models = state.providerModels[id] || [];
    const hasStoredKey = Boolean(p.api_key_set || p.api_key);
    const testLabel = id === 'nvidia' ? '🔌 Test Et & Modelleri Çek' : '🔌 Ollama Modellerini Çek';
    return `
      <div class="rounded-xl border ${p.enabled ? 'border-emerald-500/40' : 'border-slate-800'} bg-slate-950/60 p-4 space-y-3" data-provider="${id}">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-[11px] font-bold px-2 py-0.5 rounded-md border ${meta.badgeClass}">${meta.icon} ${escapeHtml(meta.shortLabel)}</span>
            <span class="text-xs font-semibold text-slate-200 truncate">${escapeHtml(meta.label)}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-[11px] font-semibold ${p.enabled ? 'text-emerald-300' : 'text-slate-500'}">${p.enabled ? 'Aktif' : 'Pasif'}</span>
            ${renderSwitch(`providers.${id}.enabled`, p.enabled)}
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <label class="block">
            <span class="block text-[11px] text-slate-400 mb-1">Varsayılan Model</span>
            <input type="text" list="cfgModels-${id}" data-cfg-path="providers.${id}.default_model" value="${escapeHtml(p.default_model || '')}" class="${CFG_INPUT_CLS}" />
            <datalist id="cfgModels-${id}">${models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('')}</datalist>
          </label>
          ${
            'endpoint' in p
              ? `<label class="block">
                  <span class="block text-[11px] text-slate-400 mb-1">Endpoint</span>
                  <input type="url" data-cfg-path="providers.${id}.endpoint" value="${escapeHtml(p.endpoint || '')}" class="${CFG_INPUT_CLS}" />
                </label>`
              : ''
          }
          ${
            id === 'nvidia'
              ? `<label class="block col-span-2">
                  <span class="block text-[11px] text-slate-400 mb-1">API Token</span>
                  <div class="flex gap-1.5">
                    <input type="password" id="cfgNvidiaToken" autocomplete="off" spellcheck="false" data-cfg-path="providers.nvidia.api_key"
                      value="${state.configKeyDirty ? escapeHtml(p.api_key || '') : ''}"
                      placeholder="${hasStoredKey ? '•••••••• kayıtlı (değiştirmek için yeni token yazın)' : 'nvapi-...'}" class="${CFG_INPUT_CLS}" />
                    <button type="button" id="btnToggleTokenVisibility" class="shrink-0 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-2.5 rounded-lg" title="Göster / Gizle">👁</button>
                  </div>
                </label>`
              : ''
          }
        </div>
        ${
          id === 'nvidia' || id === 'ollama'
            ? `<div class="flex items-center gap-3">
                <button type="button" data-test-provider="${id}" class="btn-cfg-test text-xs bg-sky-600/20 hover:bg-sky-600/40 text-sky-300 border border-sky-500/40 px-3 py-1.5 rounded-lg font-semibold transition">${testLabel}</button>
                <span id="cfgTestResult-${id}" class="text-[11px] text-slate-400 truncate">${
                  models.length ? `✅ ${models.length} model bulundu` : ''
                }</span>
              </div>`
            : ''
        }
      </div>
    `;
  }).join('');

  return `
    <div>
      <h4 class="text-sm font-bold text-white">🤖 Ajanlar & Sağlayıcılar</h4>
      <p class="text-xs text-slate-400">Pasif sağlayıcılar ekip kurarken seçilemez. Varsayılan model, yeni ajan düğümlerine otomatik yazılır.</p>
    </div>
    <div class="grid grid-cols-1 xl:grid-cols-2 gap-3">${cards}</div>
  `;
}

function renderConfigFailover() {
  const f = state.configDraft.failover;
  const rows = f.priority
    .map((id, idx) => {
      const meta = CLI_META[id];
      const enabled = isProviderEnabledIn(state.configDraft, id);
      return `
        <li class="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 ${enabled ? '' : 'opacity-50'}">
          <span class="text-xs text-slate-200"><span class="font-mono text-slate-500 mr-2">${idx + 1}.</span>${meta.icon} ${escapeHtml(meta.label)}${
            enabled ? '' : ' <span class="text-[11px] text-slate-500">(Pasif — atlanır)</span>'
          }</span>
          <span class="flex gap-1">
            <button type="button" data-move="${id}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} class="text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-2 py-0.5 rounded disabled:opacity-30">↑</button>
            <button type="button" data-move="${id}" data-dir="1" ${idx === f.priority.length - 1 ? 'disabled' : ''} class="text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-2 py-0.5 rounded disabled:opacity-30">↓</button>
          </span>
        </li>
      `;
    })
    .join('');

  return `
    <div>
      <h4 class="text-sm font-bold text-white">🔄 Yedekleme & Görev Yönlendirme</h4>
      <p class="text-xs text-slate-400">Bir sağlayıcı başarısız olduğunda veya ajan yanıt veremediğinde ne olacağını belirleyin.</p>
    </div>
    <div class="rounded-xl border border-slate-800 bg-slate-950/60 divide-y divide-slate-800">
      <div class="flex items-center justify-between gap-4 p-4">
        <div>
          <div class="text-xs font-semibold text-slate-200">Otomatik Sağlayıcı Yedekleme (Failover)</div>
          <div class="text-[11px] text-slate-400">Ajanın CLI'ı çalışmazsa aşağıdaki sırayla sıradaki aktif sağlayıcı denenir.</div>
        </div>
        ${renderSwitch('failover.enabled', f.enabled)}
      </div>
      <div class="flex items-center justify-between gap-4 p-4">
        <div>
          <div class="text-xs font-semibold text-slate-200">Otomatik Yeniden Yönlendirme (Auto Re-route)</div>
          <div class="text-[11px] text-slate-400">Ajan yanıt veremezse veya oturumu biterse işi ekipteki başka aktif ajana yönlendir.</div>
        </div>
        ${renderSwitch('failover.auto_reroute', f.auto_reroute)}
      </div>
    </div>
    <div>
      <div class="text-xs font-semibold text-slate-200 mb-2">Yedekleme Öncelik Sırası</div>
      <ol class="space-y-1.5">${rows}</ol>
    </div>
  `;
}

function isProviderEnabledIn(cfg, id) {
  return Boolean(cfg.providers[id]?.enabled);
}

function renderConfigAppearance() {
  const ui = state.configDraft.ui;
  const themeBtn = (value, label) => `
    <button type="button" data-theme-choice="${value}" class="flex-1 text-xs font-semibold px-3 py-2.5 rounded-xl border transition ${
      ui.theme === value ? 'border-indigo-400 bg-indigo-600/20 text-indigo-200' : 'border-slate-700 bg-slate-950/60 text-slate-300 hover:bg-slate-800'
    }">${label}</button>`;
  const widthRow = (panelId, label) => {
    const l = PANEL_LIMITS[panelId];
    return `
      <label class="block">
        <span class="flex justify-between text-[11px] text-slate-400 mb-1"><span>${label}</span><span id="cfgLabel-${l.key}" class="font-mono text-sky-300">${ui[l.key]}px</span></span>
        <input type="range" min="${l.min}" max="${l.max}" step="10" value="${ui[l.key]}" data-cfg-path="ui.${l.key}" data-cfg-type="number" class="w-full accent-indigo-500" />
      </label>`;
  };

  return `
    <div>
      <h4 class="text-sm font-bold text-white">🎨 Görünüm, Font & Panel Düzeni</h4>
      <p class="text-xs text-slate-400">Değişiklikler anında önizlenir; kalıcı olması için Kaydet'e basın.</p>
    </div>
    <div class="space-y-2">
      <div class="text-xs font-semibold text-slate-200">Tema</div>
      <div class="flex gap-2">${themeBtn('dark', '🌙 Yumuşak Koyu')}${themeBtn('light', '☀️ Açık')}</div>
    </div>
    <div class="grid grid-cols-2 gap-4">
      <label class="block">
        <span class="block text-xs font-semibold text-slate-200 mb-1">Yazı Tipi</span>
        <select data-cfg-path="ui.font_family" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500">
          ${Object.entries(FONT_FAMILIES)
            .map(([value, label]) => `<option value="${value}" ${ui.font_family === value ? 'selected' : ''}>${label}</option>`)
            .join('')}
        </select>
      </label>
      <label class="block">
        <span class="flex justify-between text-xs font-semibold text-slate-200 mb-1"><span>Yazı Büyüklüğü</span><span id="cfgLabel-font_size" class="font-mono text-sky-300">${ui.font_size}px</span></span>
        <input type="range" min="12" max="18" step="1" value="${ui.font_size}" data-cfg-path="ui.font_size" data-cfg-type="number" class="w-full accent-indigo-500" />
      </label>
    </div>
    <div class="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-1.5">
      <div class="text-[11px] uppercase tracking-wider text-slate-500">Canlı Önizleme</div>
      <div class="text-sm font-semibold text-white">👑 Takım Yöneticisi → 🎨 Frontend Uzmanı</div>
      <div class="text-xs text-slate-300">Görev atandı: arayüz bileşenlerini güncelle ve raporla.</div>
      <div class="text-[11px] font-mono text-sky-300">▶ 💭 Düşünüyor... • 🛠️ Araç: Edit</div>
    </div>
    <div class="grid grid-cols-2 gap-4">
      ${widthRow('leftDock', 'Proje Paneli Genişliği')}
      ${widthRow('rightPanel', 'Yazışma Paneli Genişliği')}
    </div>
    <div class="flex items-end gap-3">
      <label class="block flex-1">
        <span class="block text-xs font-semibold text-slate-200 mb-1">Panellerin Yerini Değiştir</span>
        <select data-cfg-path="ui.swap_panels" data-cfg-type="bool-select" class="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500">
          <option value="0" ${ui.swap_panels ? '' : 'selected'}>💬 Yazışma Sağda, 📂 Projeler Solda</option>
          <option value="1" ${ui.swap_panels ? 'selected' : ''}>💬 Yazışma Solda, 📂 Projeler Sağda</option>
        </select>
      </label>
      <button type="button" id="btnCfgResetWidths" class="text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-3 py-1.5 rounded-lg">↺ Varsayılan Genişlikler</button>
    </div>
  `;
}

function readCfgInput(el) {
  const type = el.dataset.cfgType;
  if (type === 'bool') return el.checked;
  if (type === 'bool-select') return el.value === '1';
  if (type === 'number') return Number(el.value);
  return el.value;
}

async function testProviderFromModal(id) {
  const p = state.configDraft.providers[id];
  const resultEl = document.getElementById(`cfgTestResult-${id}`);
  resultEl.className = 'text-[11px] text-slate-400 truncate';
  resultEl.textContent = '⏳ Bağlantı test ediliyor...';
  const body = { provider: id, endpoint: p.endpoint };
  if (id === 'nvidia' && state.configKeyDirty && p.api_key) body.api_key = p.api_key;

  try {
    const res = await fetch('/api/config/test-provider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ error: `Sunucu bu uç noktayı desteklemiyor (HTTP ${res.status})` }));
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    const models = (data.models || []).map((m) => (typeof m === 'string' ? m : m.id || m.name || m.model)).filter(Boolean);
    state.providerModels[id] = models;
    const list = document.getElementById(`cfgModels-${id}`);
    if (list) list.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
    resultEl.className = 'text-[11px] text-emerald-300 truncate';
    resultEl.textContent = `✅ Bağlantı başarılı — ${models.length} model bulundu`;
    resultEl.title = models.join(', ');
  } catch (err) {
    resultEl.className = 'text-[11px] text-rose-300 truncate';
    resultEl.textContent = `❌ ${err.message}`;
    resultEl.title = err.message;
  }
}

function bindConfigModal() {
  document.getElementById('btnOpenConfig').addEventListener('click', openConfigModal);
  document.getElementById('btnCloseConfig').addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnCancelConfig').addEventListener('click', () => closeConfigModal({ revert: true }));
  document.getElementById('btnSaveConfig').addEventListener('click', saveConfigFromModal);
  document.querySelectorAll('.config-tab-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.configTab = btn.dataset.configTab;
      renderConfigModal();
    })
  );

  const body = document.getElementById('configBody');
  const onFieldChange = (e) => {
    const el = e.target.closest('[data-cfg-path]');
    if (!el || !state.configDraft) return;
    const path = el.dataset.cfgPath;
    setPath(state.configDraft, path, readCfgInput(el));
    if (path === 'providers.nvidia.api_key') state.configKeyDirty = true;

    if (path.startsWith('ui.')) {
      state.configDraft.ui = normalizeConfig({ ...state.configDraft, ui: state.configDraft.ui }).ui;
      applyUiConfig(state.configDraft.ui); // live preview
      const label = document.getElementById(`cfgLabel-${path.slice(3)}`);
      if (label) label.textContent = `${getPath(state.configDraft, path)}px`;
    }
    // Toggles change card styling / priority hints: re-render (safe — checkboxes hold no text focus).
    if (e.type === 'change' && el.dataset.cfgType === 'bool') renderConfigModal();
  };
  body.addEventListener('input', onFieldChange);
  body.addEventListener('change', onFieldChange);

  body.addEventListener('click', (e) => {
    const themeBtn = e.target.closest('[data-theme-choice]');
    if (themeBtn) {
      state.configDraft.ui.theme = themeBtn.dataset.themeChoice;
      applyUiConfig(state.configDraft.ui);
      renderConfigModal();
      return;
    }
    const moveBtn = e.target.closest('[data-move]');
    if (moveBtn) {
      const prio = state.configDraft.failover.priority;
      const i = prio.indexOf(moveBtn.dataset.move);
      const j = i + Number(moveBtn.dataset.dir);
      if (j >= 0 && j < prio.length) [prio[i], prio[j]] = [prio[j], prio[i]];
      renderConfigModal();
      return;
    }
    const testBtn = e.target.closest('[data-test-provider]');
    if (testBtn) {
      testProviderFromModal(testBtn.dataset.testProvider);
      return;
    }
    if (e.target.closest('#btnToggleTokenVisibility')) {
      const input = document.getElementById('cfgNvidiaToken');
      input.type = input.type === 'password' ? 'text' : 'password';
      return;
    }
    if (e.target.closest('#btnCfgResetWidths')) {
      state.configDraft.ui.left_width = PANEL_LIMITS.leftDock.def;
      state.configDraft.ui.right_width = PANEL_LIMITS.rightPanel.def;
      applyUiConfig(state.configDraft.ui);
      renderConfigModal();
    }
  });
}

// ============================================================================
// 5. VIEW 2: MULTI-PROJECT GRAPH MATRIX (#matrixGridContainer)
// ============================================================================
function renderMatrixView() {
  const container = document.getElementById('matrixGridContainer');
  if (!container) return;

  if (state.teams.length === 0) {
    container.innerHTML = `<div class="col-span-2 text-xs text-slate-400 text-center py-12">Henüz izole proje bulunmuyor.</div>`;
    return;
  }

  container.innerHTML = state.teams
    .map((t) => {
      const isFocused = t.id === state.activeTeamId;
      const seats = t.seats || [];
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const workers = seats.filter((s) => s.id !== lead?.id);
      const pendingQuestions = (t.questions || []).filter((q) => q.status === 'ESCALATED_TO_USER');
      const runningCount = seats.filter((s) => s.status === 'RUNNING').length;

      const leadModel = lead ? lead.model || DEFAULT_MODELS[lead.cli] || lead.cli : '-';

      // Build mini SVG lines from (300, 38) to workers at y=86
      const wCount = workers.length;
      const miniLines = workers
        .map((w, idx) => {
          const wx = wCount === 1 ? 300 : Math.round(((idx + 0.5) / wCount) * 600);
          const isRunning = w.status === 'RUNNING';
          const isWaiting = w.status === 'WAITING_MANAGER' || w.status === 'WAITING_USER';
          const stroke = isWaiting ? '#f59e0b' : isRunning ? '#38bdf8' : '#10b981';
          const anim = isWaiting ? 'edge-up' : isRunning ? 'edge-down' : '';
          return `<path d="M 300 40 C 300 64, ${wx} 64, ${wx} 86" fill="none" stroke="${stroke}" stroke-width="2" class="${anim}" />`;
        })
        .join('');

      const miniWorkersHtml = workers
        .map((w) => {
          const cli = CLI_META[w.cli] || CLI_META.agy;
          const model = w.model || DEFAULT_MODELS[w.cli] || w.cli;
          const isRun = w.status === 'RUNNING';
          return `
            <div class="rounded-lg bg-slate-900 border ${
              isRun ? 'border-sky-500/80' : 'border-slate-800'
            } p-2 text-center">
              <div class="text-xs font-bold text-white truncate">${getRoleIcon(w.role, false)} ${escapeHtml(
                w.name.split('(')[0].trim()
              )}</div>
              <div class="text-[11px] font-mono text-sky-300 truncate">${cli.icon} ${escapeHtml(model)}</div>
              <div class="text-[11px] text-slate-400 truncate mt-0.5">${escapeHtml(
                w.current_action || 'Hazır'
              )}</div>
            </div>
          `;
        })
        .join('');

      const firstEscalated = pendingQuestions[0];

      return `
        <div class="rounded-2xl bg-slate-900/95 border-2 ${
          isFocused ? 'border-indigo-500/80 shadow-xl shadow-indigo-950/30' : 'border-slate-800'
        } p-4 flex flex-col justify-between space-y-3">
          <div>
            <!-- Project Card Header -->
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="w-2.5 h-2.5 rounded-full ${
                    pendingQuestions.length > 0
                      ? 'bg-amber-400 animate-ping'
                      : runningCount > 0
                      ? 'bg-sky-400 animate-ping'
                      : 'bg-emerald-400'
                  }"></span>
                  <h4 class="text-sm font-bold text-white truncate">${escapeHtml(t.name)}</h4>
                  <span class="text-[11px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                    İzole Proje
                  </span>
                </div>
                <div class="text-xs text-slate-400 font-mono truncate mt-0.5" title="${escapeHtml(t.project_path)}">
                  📁 ${escapeHtml(t.project_path)}
                </div>
              </div>

              <button
                type="button"
                data-focus-team="${escapeHtml(t.id)}"
                class="btn-matrix-focus shrink-0 text-xs bg-indigo-600/25 hover:bg-indigo-600 text-indigo-200 hover:text-white border border-indigo-500/40 px-2.5 py-1 rounded-lg font-semibold transition"
              >
                🕸️ Grafiğe Odaklan
              </button>
            </div>

            <!-- Mini Visual Node-Graph -->
            <div class="mt-3 rounded-xl bg-slate-950/90 border border-slate-800 p-3">
              <!-- Mini Lead Node -->
              <div class="flex justify-center">
                <div class="px-3 py-1.5 rounded-xl bg-amber-950/40 border border-amber-500/60 text-center">
                  <div class="text-xs font-bold text-white">
                    👑 ${escapeHtml(lead ? lead.name : 'Yönetici')}
                  </div>
                  <div class="text-[11px] font-mono text-amber-300">
                    🧠 ${escapeHtml(leadModel)} • ${escapeHtml(lead?.current_action || 'Hazır')}
                  </div>
                </div>
              </div>

              <!-- Mini SVG Connector -->
              ${
                wCount > 0
                  ? `<svg class="w-full h-10 overflow-visible" viewBox="0 0 600 90" preserveAspectRatio="none">${miniLines}</svg>`
                  : ''
              }

              <!-- Mini Worker Nodes Grid -->
              <div class="grid ${wCount <= 2 ? 'grid-cols-2' : 'grid-cols-3'} gap-2">
                ${miniWorkersHtml}
              </div>
            </div>

            <!-- Inline Escalated Question Alert (if any) -->
            ${
              firstEscalated
                ? `
                <div class="mt-3 rounded-xl bg-amber-950/40 border border-amber-500/50 p-2.5 space-y-2">
                  <div class="text-xs font-bold text-amber-300">
                    🔔 Yanıt Bekleyen Soru: "${escapeHtml(firstEscalated.question_text)}"
                  </div>
                  <div class="flex gap-1.5">
                    <input
                      type="text"
                      id="matrixAns-${escapeHtml(firstEscalated.id)}"
                      placeholder="Bu projeye hızlı yanıt yazın..."
                      class="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white"
                    />
                    <button
                      type="button"
                      data-qid="${escapeHtml(firstEscalated.id)}"
                      class="btn-matrix-answer bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs px-3 py-1 rounded-lg"
                    >
                      Yanıtla
                    </button>
                  </div>
                </div>
              `
                : ''
            }
          </div>

          <!-- Quick Task Sender directly to this Isolated Project -->
          <div class="pt-2 border-t border-slate-800 flex items-center gap-2">
            <input
              type="text"
              id="matrixChatInput-${escapeHtml(t.id)}"
              placeholder="${escapeHtml(t.name)} yöneticisine doğrudan görev gönder..."
              class="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-indigo-500"
            />
            <button
              type="button"
              data-chat-team="${escapeHtml(t.id)}"
              class="btn-matrix-send bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs px-3 py-1.5 rounded-lg transition shrink-0"
            >
              🚀 Gönder
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  // Bind Focus buttons
  container.querySelectorAll('.btn-matrix-focus').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const tid = btn.dataset.focusTeam;
      state.activeTeamId = tid;
      await loadTeamState(tid);
      setCenterTab('graph');
    });
  });

  // Bind Matrix inline question answer
  container.querySelectorAll('.btn-matrix-answer').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.dataset.qid;
      const input = document.getElementById(`matrixAns-${qid}`);
      if (input && input.value.trim()) {
        await submitQuestionAnswer(qid, input.value.trim());
        await loadTeams(state.activeTeamId);
      }
    });
  });

  // Bind Matrix quick task send
  container.querySelectorAll('.btn-matrix-send').forEach((btn) => {
    const tid = btn.dataset.chatTeam;
    const input = document.getElementById(`matrixChatInput-${tid}`);
    const sendFn = async () => {
      if (!input || !input.value.trim()) return;
      const msg = input.value.trim();
      input.value = '';
      try {
        await fetchJson(`/api/teams/${tid}/chat`, {
          method: 'POST',
          body: JSON.stringify({ message: msg }),
        });
        await loadTeams(state.activeTeamId);
      } catch (err) {
        alert(`Görev gönderilemedi: ${err.message}`);
      }
    };
    btn.addEventListener('click', sendFn);
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendFn();
        }
      });
    }
  });
}

// ============================================================================
// 6. VIEW 3: TASKS & QUESTIONS LOGS (#viewTasksList & #viewQuestionsList)
// ============================================================================
function renderTasksAndQuestionsView() {
  if (!state.teamData) return;
  const tasksContainer = document.getElementById('viewTasksList');
  const questionsContainer = document.getElementById('viewQuestionsList');
  const tasks = state.teamData.tasks || [];
  const questions = state.teamData.questions || [];
  const seatsMap = Object.fromEntries((state.teamData.team.seats || []).map((s) => [s.id, s]));

  if (tasksContainer) {
    if (tasks.length === 0) {
      tasksContainer.innerHTML = `<div class="text-xs text-slate-500 text-center py-10 border border-dashed border-slate-800 rounded-xl">Henüz oluşturulmuş bir görev yok.</div>`;
    } else {
      tasksContainer.innerHTML = tasks
        .map((t) => {
          const assignee = seatsMap[t.assigned_seat_id];
          const statusBadge =
            t.status === 'COMPLETED'
              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
              : t.status === 'BLOCKED_MANAGER'
              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
              : 'bg-sky-500/20 text-sky-300 border-sky-500/40';

          return `
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-bold text-white">${escapeHtml(t.title)}</span>
                <span class="text-[11px] px-2 py-0.5 rounded border ${statusBadge}">${escapeHtml(
                  t.status
                )}</span>
              </div>
              <div class="text-[11px] text-slate-400">
                Atanan Düğüm: <strong class="text-sky-300">${escapeHtml(
                  assignee ? `${assignee.name} (${assignee.model || assignee.cli})` : t.assigned_seat_id
                )}</strong> • ID: <code>${escapeHtml(t.id)}</code>
              </div>
              <p class="text-slate-300 whitespace-pre-wrap">${escapeHtml(t.description)}</p>
              ${
                t.report_summary
                  ? `<div class="bg-emerald-950/30 border border-emerald-700/40 rounded-lg p-2 text-xs text-emerald-200 whitespace-pre-wrap"><strong>✅ Tamamlama Raporu:</strong>\n${escapeHtml(
                      t.report_summary
                    )}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    }
  }

  if (questionsContainer) {
    if (questions.length === 0) {
      questionsContainer.innerHTML = `<div class="text-xs text-slate-500 text-center py-10 border border-dashed border-slate-800 rounded-xl">Henüz ajanlar arası veya kullanıcıya eskale edilmiş bir soru yok.</div>`;
    } else {
      questionsContainer.innerHTML = questions
        .map((q) => {
          const fromSeat = seatsMap[q.from_seat_id];
          return `
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between">
                <span class="font-semibold text-amber-300">❓ Soran: ${escapeHtml(
                  fromSeat ? `${fromSeat.name} (${fromSeat.model || fromSeat.cli})` : q.from_seat_id
                )}</span>
                <span class="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300">${escapeHtml(
                  q.status
                )}</span>
              </div>
              <p class="text-white font-medium">${escapeHtml(q.question_text)}</p>
              ${
                q.manager_answer
                  ? `<div class="bg-sky-950/40 border border-sky-700/40 rounded-lg p-2 text-sky-200"><strong>👑 Yönetici Yanıtı:</strong> ${escapeHtml(
                      q.manager_answer
                    )}</div>`
                  : ''
              }
              ${
                q.user_answer
                  ? `<div class="bg-indigo-950/40 border border-indigo-700/40 rounded-lg p-2 text-indigo-200"><strong>👤 Sizin Yanıtınız:</strong> ${escapeHtml(
                      q.user_answer
                    )}</div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    }
  }
}

// ============================================================================
// 7. RIGHT PANEL: ESCALATED QUESTIONS, CHAT STREAM & NODE INSPECTOR
// ============================================================================
function renderChatTargets() {
  if (!state.teamData) return;
  const seats = state.teamData.team.seats || [];
  const sel = document.getElementById('chatTargetSelect');
  const currentVal = sel.value;

  sel.innerHTML = seats
    .map(
      (s) =>
        `<option value="${escapeHtml(s.id)}">${
          s.is_lead ? '👑 [YÖNETİCİ] ' : '🛠️ [Uzman] '
        }${escapeHtml(s.name)} (${escapeHtml(s.model || s.cli.toUpperCase())})</option>`
    )
    .join('');

  const lead = seats.find((s) => s.is_lead) || seats[0];
  if (currentVal && seats.some((s) => s.id === currentVal)) {
    sel.value = currentVal;
  } else if (lead) {
    sel.value = lead.id;
  }
}

function renderEscalatedQuestions() {
  if (!state.teamData) return;
  const pendingUserQuestions = (state.teamData.questions || []).filter(
    (q) => q.status === 'ESCALATED_TO_USER'
  );

  const box = document.getElementById('escalatedBox');
  const badge = document.getElementById('escalatedCountBadge');
  const list = document.getElementById('escalatedList');

  if (pendingUserQuestions.length === 0) {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  badge.textContent = String(pendingUserQuestions.length);

  const seatsMap = Object.fromEntries((state.teamData.team.seats || []).map((s) => [s.id, s]));

  list.innerHTML = pendingUserQuestions
    .map((q) => {
      const originSeat = seatsMap[q.from_seat_id];
      const optionsHtml = (q.options || [])
        .map(
          (opt) =>
            `<button type="button" data-qid="${escapeHtml(q.id)}" data-opt="${escapeHtml(
              opt
            )}" class="quick-answer-btn text-xs bg-amber-500/20 hover:bg-amber-500/40 text-amber-200 border border-amber-500/40 px-2.5 py-1 rounded-lg transition">
              ${escapeHtml(opt)}
            </button>`
        )
        .join('');

      return `
        <div class="bg-slate-900/95 border border-amber-500/50 rounded-xl p-2.5 space-y-2 shadow">
          <div class="flex items-center justify-between text-xs">
            <span class="text-amber-300 font-semibold">
              Kaynak: ${escapeHtml(originSeat ? `${originSeat.name} (${originSeat.cli})` : 'Takım Yöneticisi')}
            </span>
            <span class="text-slate-500 font-mono">${escapeHtml(q.id)}</span>
          </div>
          <p class="text-xs text-white font-medium">${escapeHtml(q.question_text)}</p>
          ${
            q.context_text
              ? `<p class="text-xs text-slate-400">${escapeHtml(q.context_text)}</p>`
              : ''
          }
          ${optionsHtml ? `<div class="flex flex-wrap gap-1.5">${optionsHtml}</div>` : ''}
          <div class="flex gap-1.5 pt-1">
            <input
              type="text"
              id="ansInput-${escapeHtml(q.id)}"
              placeholder="Cevabınızı yazın ve yöneticiye iletin..."
              class="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white focus:outline-none focus:border-amber-400"
            />
            <button
              type="button"
              data-qid="${escapeHtml(q.id)}"
              class="submit-answer-btn bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs px-3 py-1 rounded-lg transition"
            >
              Yanıtla
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('.quick-answer-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      submitQuestionAnswer(btn.dataset.qid, btn.dataset.opt);
    });
  });

  list.querySelectorAll('.submit-answer-btn').forEach((btn) => {
    const qid = btn.dataset.qid;
    const input = document.getElementById(`ansInput-${qid}`);
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (input.value.trim()) {
            submitQuestionAnswer(qid, input.value.trim());
          }
        }
      });
    }
    btn.addEventListener('click', () => {
      if (input && input.value.trim()) {
        submitQuestionAnswer(qid, input.value.trim());
      }
    });
  });
}

async function submitQuestionAnswer(questionId, answerText) {
  try {
    if (state.teamData?.questions) {
      const q = state.teamData.questions.find((x) => x.id === questionId);
      if (q) {
        q.status = 'ANSWERED';
        q.user_answer = answerText;
      }
      renderEscalatedQuestions();
      renderNodeGraph();
      renderTasksAndQuestionsView();
      renderHeaderBar();
    }
    await fetchJson(`/api/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer: answerText }),
    });
  } catch (err) {
    alert(`Yanıt gönderilemedi: ${err.message}`);
  }
}

function renderChatStream() {
  if (!state.teamData) return;
  const container = document.getElementById('chatStream');
  const messages = state.teamData.messages || [];
  const seatsMap = Object.fromEntries((state.teamData.team.seats || []).map((s) => [s.id, s]));

  if (messages.length === 0) {
    container.innerHTML = `
      <div class="h-full flex flex-col items-center justify-center text-center p-6 text-slate-500 space-y-2">
        <div class="text-3xl">👑</div>
        <p class="text-xs font-medium text-slate-300">Takım Yöneticiniz Görev Bekliyor</p>
        <p class="text-xs text-slate-500 max-w-xs">
          Aşağıdaki kutudan Takım Yöneticisine bu izole projeyle ilgili bir görev verin. Yönetici işi analiz edip alt ajan düğümlerine dağıtacak ve size raporlayacaktır.
        </p>
      </div>
    `;
    return;
  }

  container.innerHTML = messages
    .map((m) => {
      const senderSeat = seatsMap[m.sender_seat_id];
      const recipientSeat = seatsMap[m.recipient_seat_id];
      const isUser = m.sender_type === 'USER';

      let borderClass = 'border-slate-800 bg-slate-900/80';
      let headerBadge = '';

      if (isUser) {
        borderClass = 'border-indigo-500/40 bg-indigo-950/30 ml-4';
        headerBadge = `<span class="text-indigo-300 font-semibold">👤 Siz</span> → <span class="text-slate-300">${escapeHtml(
          recipientSeat?.name || 'Yönetici'
        )}</span>`;
      } else if (m.message_type === 'TASK_ASSIGN') {
        borderClass = 'border-sky-500/40 bg-sky-950/20';
        headerBadge = `<span class="text-amber-300 font-semibold">👑 ${escapeHtml(
          senderSeat?.name || 'Yönetici'
        )}</span> → <span class="text-sky-300 font-semibold">🛠️ ${escapeHtml(
          recipientSeat?.name || 'Uzman'
        )}</span>`;
      } else if (m.message_type === 'QUESTION') {
        borderClass = 'border-amber-500/40 bg-amber-950/20';
        headerBadge = `<span class="text-amber-300 font-semibold">❓ ${escapeHtml(
          senderSeat?.name || 'Uzman'
        )}</span> → <span class="text-amber-200">👑 Yöneticiye Sordu</span>`;
      } else if (m.message_type === 'ESCALATION') {
        borderClass = 'border-rose-500/50 bg-rose-950/30';
        headerBadge = `<span class="text-rose-300 font-bold">🔔 ${escapeHtml(
          senderSeat?.name || 'Yönetici'
        )} Size Soru Eskale Etti</span>`;
      } else if (m.message_type === 'REPORT') {
        borderClass = 'border-emerald-500/40 bg-emerald-950/20';
        headerBadge = `<span class="text-emerald-300 font-semibold">✅ ${escapeHtml(
          senderSeat?.name || 'Uzman'
        )}</span> → <span class="text-slate-300">👑 Yöneticiye Rapor Sundu</span>`;
      } else {
        headerBadge = `<span class="text-amber-300 font-semibold">${
          senderSeat?.is_lead ? '👑 ' : '🛠️ '
        }${escapeHtml(senderSeat?.name || 'Ajan')} (${escapeHtml(
          senderSeat?.model || senderSeat?.cli?.toUpperCase() || ''
        )})</span>`;
      }

      return `
        <div class="border ${borderClass} rounded-xl p-2.5 text-xs space-y-1">
          <div class="flex items-center justify-between text-[11px]">
            <div>${headerBadge}</div>
            <span class="text-slate-500">${formatTime(m.created_at)}</span>
          </div>
          <div class="text-slate-200 whitespace-pre-wrap leading-relaxed">${escapeHtml(
            m.content
          )}</div>
        </div>
      `;
    })
    .join('');

  container.scrollTop = container.scrollHeight;
}

function renderInspector() {
  renderInspectorHeader();
  renderInspectorActivity();
  renderInspectorFiles();

  const termEl = document.getElementById('inspectorTerminal');
  if (termEl) {
    termEl.textContent =
      state.terminalBuffers[state.selectedSeatId] ||
      'Bu ajan düğümü için henüz ham terminal akışı oluşmadı. Ajan çalışmaya başladığında stdout/stderr çıktısı burada canlı akacaktır.';
  }
}

function renderInspectorHeader() {
  if (!state.teamData) return;
  const seat = (state.teamData.team.seats || []).find((s) => s.id === state.selectedSeatId);
  const titleEl = document.getElementById('inspectorTitle');
  const subEl = document.getElementById('inspectorSubtitle');
  const stopBtn = document.getElementById('btnStopSeat');
  const resetBtn = document.getElementById('btnResetSeat');

  if (!seat) {
    titleEl.textContent = '🔍 Seçili Ajan Düğümü';
    subEl.textContent = 'Grafikten bir düğüme tıklayın';
    stopBtn.classList.add('hidden');
    resetBtn.classList.add('hidden');
    return;
  }

  const model = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;
  titleEl.textContent = `${seat.is_lead ? '👑' : '🛠️'} ${seat.name} (${model})`;
  subEl.textContent = `${seat.role} • ${seat.current_action}`;
  resetBtn.classList.remove('hidden');

  if (seat.status === 'RUNNING') {
    stopBtn.classList.remove('hidden');
  } else {
    stopBtn.classList.add('hidden');
  }
}

function renderInspectorActivity() {
  if (!state.teamData) return;
  const container = document.getElementById('inspectorActivity');
  const logs = (state.teamData.activity_logs || []).filter(
    (l) => l.seat_id === state.selectedSeatId && l.event_type !== 'STDOUT'
  );

  if (logs.length === 0) {
    container.innerHTML = `<div class="text-slate-500 text-center py-10 text-xs">Seçili ajan düğümü için henüz düşünce veya araç kaydı yok.</div>`;
    return;
  }

  const labelMap = {
    THOUGHT: { title: '💭 İçsel Düşünce (Thinking)', style: 'text-purple-300 border-purple-800/50 bg-purple-950/25' },
    TOOL_CALL: { title: '🛠️ Araç & Dosya İşlemi', style: 'text-amber-300 border-amber-800/50 bg-amber-950/25' },
    BUS_ACTION: { title: '📋 Ekip Koordinasyonu', style: 'text-emerald-300 border-emerald-800/50 bg-emerald-950/25' },
    RESPONSE: { title: '✅ Tamamlanan Yanıt Özeti', style: 'text-sky-300 border-sky-800/50 bg-sky-950/25' },
    STATUS: { title: '🚀 Oturum Durumu', style: 'text-slate-300 border-slate-700/70 bg-slate-900/70' },
    STDERR: { title: '⚠️ Sistem Uyarısı', style: 'text-rose-300 border-rose-800/50 bg-rose-950/25' },
  };

  container.innerHTML = logs
    .map((l) => {
      const meta = labelMap[l.event_type] || {
        title: l.event_type,
        style: 'text-slate-400 border-slate-800 bg-slate-900/60',
      };
      const cleanSummary = String(l.summary || '')
        .replace(/<rig-action>[\s\S]*?<\/rig-action>/gi, '')
        .trim();
      if (!cleanSummary) return '';

      return `
        <div class="border ${meta.style} rounded-xl p-2.5 space-y-1 shadow-sm">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-bold tracking-wide">${escapeHtml(meta.title)}</span>
            <span class="text-slate-500 font-mono">${formatTime(l.created_at)}</span>
          </div>
          <div class="text-xs leading-relaxed break-words whitespace-pre-wrap text-slate-200">${escapeHtml(
            cleanSummary
          )}</div>
        </div>
      `;
    })
    .filter(Boolean)
    .join('');

  container.scrollTop = container.scrollHeight;
}

function renderInspectorFiles() {
  if (!state.teamData) return;
  const seats = state.teamData.team.seats || [];
  const seat = seats.find((s) => s.id === state.selectedSeatId);
  const lead = seats.find((s) => s.is_lead) || seats[0];
  const container = document.getElementById('inspectorFiles');
  if (!seat) {
    container.innerHTML = '';
    return;
  }

  const changes = seat.git_changes || [];
  const model = seat.model || DEFAULT_MODELS[seat.cli] || seat.cli;

  container.innerHTML = `
    <div class="space-y-3">
      <div class="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1.5">
        <div class="flex items-center justify-between">
          <span class="text-slate-400">CLI & Model:</span>
          <span class="font-mono text-sky-300 font-bold">${escapeHtml(seat.cli.toUpperCase())} / ${escapeHtml(model)}</span>
        </div>
        <div class="flex items-center justify-between">
          <span class="text-slate-400">Raporlama Hiyerarşisi:</span>
          <span class="text-amber-300 font-semibold">${
            seat.is_lead ? '👤 Doğrudan Size (Product Owner)' : `👑 ${escapeHtml(lead?.name || 'Yönetici')}`
          }</span>
        </div>
      </div>
      <div class="bg-slate-950 border border-slate-800 rounded-xl p-3">
        <div class="text-xs text-slate-400 mb-1">İzole Çalışma Dizini (Worktree):</div>
        <code class="text-xs text-sky-400 break-all select-all">${escapeHtml(
          seat.worktree_path
        )}</code>
      </div>
      <div class="bg-slate-950 border border-slate-800 rounded-xl p-3">
        <div class="text-xs font-semibold text-slate-300 mb-2">Değiştirilen Dosyalar (git status):</div>
        ${
          changes.length > 0
            ? `<ul class="space-y-1 font-mono text-xs text-amber-300">${changes
                .map((c) => `<li>${escapeHtml(c)}</li>`)
                .join('')}</ul>`
            : `<div class="text-xs text-slate-500">Temiz (Değişiklik yok)</div>`
        }
      </div>
    </div>
  `;
}

// ============================================================================
// 8. MODAL 1: INDEPENDENT TEAM & AGENT GRAPH BUILDER
// ============================================================================
function openTeamModal(mode = 'edit', targetTeam = null) {
  // mode: 'new' | 'edit' | 'clone'
  const modal = document.getElementById('teamModal');
  const titleEl = document.getElementById('modalTitle');
  const delBtn = document.getElementById('btnDeleteTeam');
  const descInput = document.getElementById('formTeamDesc');

  const currentTeam = targetTeam || state.teamData?.team;

  if (mode === 'edit' && currentTeam) {
    titleEl.textContent = `👥 Bağımsız Ekibi & Ajan Düğümlerini Düzenle: ${currentTeam.name}`;
    document.getElementById('formTeamId').value = currentTeam.id;
    document.getElementById('formTeamName').value = currentTeam.name;
    if (descInput) descInput.value = currentTeam.description || '';
    document.getElementById('formProjectPath').value = currentTeam.project_path || '';
    document.getElementById('formUseWorktrees').checked = Boolean(currentTeam.use_worktrees);
    delBtn.classList.remove('hidden');
    renderModalSeatRows(currentTeam.seats || []);
  } else if (mode === 'clone' && currentTeam) {
    titleEl.textContent = `📋 Ekip Topolojisini Yeni Bağımsız Ekibe Kopyala`;
    document.getElementById('formTeamId').value = '';
    document.getElementById('formTeamName').value = `${currentTeam.name} (Kopya Ekip)`;
    if (descInput) descInput.value = currentTeam.description || '';
    document.getElementById('formProjectPath').value = currentTeam.project_path || '';
    document.getElementById('formUseWorktrees').checked = Boolean(currentTeam.use_worktrees);
    delBtn.classList.add('hidden');
    renderModalSeatRows(
      (currentTeam.seats || []).map((s) => ({
        name: s.name,
        role: s.role,
        cli: s.cli,
        model: s.model,
        is_lead: s.is_lead,
      }))
    );
  } else {
    titleEl.textContent = '➕ Yeni Bağımsız Ekip & Ajan Grafiği Oluştur';
    document.getElementById('formTeamId').value = '';
    document.getElementById('formTeamName').value = `Uzman Mühendislik Ekibi #${state.teams.length + 1}`;
    if (descInput) descInput.value = 'Projelerden bağımsız uzman ajan ekibi';
    document.getElementById('formProjectPath').value = currentTeam?.project_path || '';
    document.getElementById('formUseWorktrees').checked = true;
    delBtn.classList.add('hidden');
    renderModalSeatRows([
      {
        name: 'Takım Yöneticisi (Engineering Manager)',
        role: 'İş Analizi, Görev Dağıtımı, Soru Çözümü ve Kullanıcı Koordinasyonu',
        cli: 'agy',
        model: getDefaultModel('agy'),
        is_lead: true,
      },
      {
        name: 'Sistem Mimarı',
        role: 'Kod Tabanı Analizi ve Mimari Tasarım',
        cli: 'agy',
        model: getDefaultModel('agy'),
        is_lead: false,
      },
      {
        name: 'Backend Uzmanı',
        role: 'API, İş Mantığı ve Veritabanı Geliştirme',
        cli: 'codex',
        model: getDefaultModel('codex'),
        is_lead: false,
      },
      {
        name: 'Frontend Uzmanı',
        role: 'UI/UX Bileşenleri ve Arayüz Entegrasyonu',
        cli: 'claude',
        model: getDefaultModel('claude'),
        is_lead: false,
      },
    ]);
  }

  modal.classList.remove('hidden');
}

function renderModalSeatRows(seats) {
  const container = document.getElementById('seatRowsContainer');
  container.innerHTML = '';
  seats.forEach((s, idx) => addSeatRowToDOM(s, idx === 0 && !seats.some((x) => x.is_lead)));
}

function addSeatRowToDOM(seat = {}, forceLead = false) {
  const container = document.getElementById('seatRowsContainer');
  const row = document.createElement('div');
  row.className =
    'seat-row grid grid-cols-12 gap-2 items-center bg-slate-950 border border-slate-800 rounded-xl p-2.5';

  const isLead = Boolean(seat.is_lead || forceLead);
  const enabledProviders = PROVIDER_IDS.filter(isProviderEnabled);
  const cli = seat.cli || enabledProviders[0] || 'agy';
  const model = seat.model || getDefaultModel(cli);
  const cliOptions = PROVIDER_IDS.filter((id) => isProviderEnabled(id) || id === cli)
    .map((id) => {
      const meta = CLI_META[id];
      const passive = isProviderEnabled(id) ? '' : ' (Pasif)';
      return `<option value="${id}" ${id === cli ? 'selected' : ''}>${meta.icon} ${escapeHtml(meta.label)}${passive}</option>`;
    })
    .join('');

  row.innerHTML = `
    <input type="hidden" class="row-seat-id" value="${escapeHtml(seat.id || '')}" />
    <div class="col-span-2">
      <label class="flex items-center gap-1.5 cursor-pointer text-xs font-semibold text-amber-300">
        <input type="radio" name="leadSeatRadio" class="row-is-lead accent-amber-400" ${
          isLead ? 'checked' : ''
        } />
        <span>👑 Yönetici</span>
      </label>
    </div>
    <div class="col-span-3">
      <input type="text" class="row-name w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white" placeholder="Düğüm Adı (Örn: Backend Uzmanı)" value="${escapeHtml(
        seat.name || ''
      )}" />
    </div>
    <div class="col-span-3">
      <input type="text" class="row-role w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200" placeholder="Ne İş Yapar / Sorumluluğu" value="${escapeHtml(
        seat.role || ''
      )}" />
    </div>
    <div class="col-span-2">
      <select class="row-cli w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-white">
        ${cliOptions}
      </select>
    </div>
    <div class="col-span-1">
      <input type="text" class="row-model w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-sky-300 font-mono" placeholder="Model" title="Çalışacak Model Adı" value="${escapeHtml(
        model
      )}" />
    </div>
    <div class="col-span-1 text-right">
      <button type="button" class="btn-remove-seat text-rose-400 hover:text-rose-300 text-xs px-2 py-1">Sil</button>
    </div>
  `;

  const cliSelect = row.querySelector('.row-cli');
  const modelInput = row.querySelector('.row-model');
  cliSelect.addEventListener('change', () => {
    modelInput.value = getDefaultModel(cliSelect.value);
  });

  row.querySelector('.btn-remove-seat').addEventListener('click', () => {
    if (container.querySelectorAll('.seat-row').length <= 1) {
      alert('Ekipte en az 1 ajan düğümü bulunmalıdır.');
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

async function saveTeamFromModal() {
  const id = document.getElementById('formTeamId').value.trim();
  const name = document.getElementById('formTeamName').value.trim();
  const description = (document.getElementById('formTeamDesc')?.value || '').trim();
  const activeProj = getActiveProjectObj();
  const project_path =
    document.getElementById('formProjectPath').value.trim() ||
    activeProj?.project_path ||
    state.teamData?.team?.project_path ||
    'C:\\Users\\abodur\\source\\repos\\win-agent-rig';
  const use_worktrees = document.getElementById('formUseWorktrees').checked;

  const rows = [...document.querySelectorAll('#seatRowsContainer .seat-row')];
  const seats = rows.map((r) => {
    const cli = r.querySelector('.row-cli').value;
    return {
      id: r.querySelector('.row-seat-id').value.trim() || undefined,
      is_lead: r.querySelector('.row-is-lead').checked,
      name: r.querySelector('.row-name').value.trim() || 'Uzman Ajan',
      role: r.querySelector('.row-role').value.trim() || 'Yazılım Uzmanı',
      cli,
      model: r.querySelector('.row-model').value.trim() || getDefaultModel(cli),
    };
  });

  if (!name) {
    alert('Lütfen bağımsız ekip adını girin.');
    return;
  }

  try {
    const res = await fetchJson('/api/teams', {
      method: 'POST',
      body: JSON.stringify({ id: id || undefined, name, description, project_path, use_worktrees, seats }),
    });
    document.getElementById('teamModal').classList.add('hidden');
    await loadAvailableProjects();
    await loadTeams(res.team.id, state.activeProjectId);
  } catch (err) {
    alert(`Ekip kaydedilemedi: ${err.message}`);
  }
}

// ============================================================================
// 8B. MODAL 1B: INDEPENDENT PROJECT BUILDER & TEAM ASSIGNMENT
// ============================================================================
function openProjectModal(mode = 'new', targetProj = null) {
  const modal = document.getElementById('projectModal');
  const titleEl = document.getElementById('projectModalTitle');
  const delBtn = document.getElementById('btnDeleteProject');
  const teamSelect = document.getElementById('formProjTeamSelect');

  const currentProj = targetProj || getActiveProjectObj();
  teamSelect.innerHTML = state.teams
    .map(
      (t) =>
        `<option value="${escapeHtml(t.id)}">👥 ${escapeHtml(t.name)} (${
          (t.seats || []).length
        } Ajan)</option>`
    )
    .join('');

  if (mode === 'edit' && currentProj) {
    titleEl.textContent = `📁 Projeyi Düzenle: ${currentProj.name}`;
    document.getElementById('formProjId').value = currentProj.id;
    document.getElementById('formProjName').value = currentProj.name;
    document.getElementById('formProjPath').value = currentProj.project_path;
    document.getElementById('formProjWorktrees').checked = Boolean(currentProj.use_worktrees);
    if (currentProj.team_id && state.teams.some((t) => t.id === currentProj.team_id)) {
      teamSelect.value = currentProj.team_id;
    } else if (state.activeTeamId) {
      teamSelect.value = state.activeTeamId;
    }
    delBtn.classList.remove('hidden');
  } else {
    titleEl.textContent = '➕ Yeni Proje Oluştur & Bağımsız Ekip Ata';
    document.getElementById('formProjId').value = '';
    document.getElementById('formProjName').value = `Yeni Proje #${state.savedProjects.length + 1}`;
    document.getElementById('formProjPath').value = 'C:\\Users\\abodur\\source\\repos\\YeniProjem';
    document.getElementById('formProjWorktrees').checked = true;
    if (state.activeTeamId) {
      teamSelect.value = state.activeTeamId;
    }
    delBtn.classList.add('hidden');
  }

  modal.classList.remove('hidden');
}

async function saveProjectFromModal() {
  const id = document.getElementById('formProjId').value.trim();
  const name = document.getElementById('formProjName').value.trim();
  const project_path = document.getElementById('formProjPath').value.trim();
  const team_id = document.getElementById('formProjTeamSelect').value;
  const use_worktrees = document.getElementById('formProjWorktrees').checked;

  if (!name || !project_path) {
    alert('Lütfen proje adını ve klasör yolunu girin.');
    return;
  }

  try {
    const res = await fetchJson('/api/saved-projects', {
      method: 'POST',
      body: JSON.stringify({ id: id || undefined, name, project_path, team_id, use_worktrees }),
    });
    document.getElementById('projectModal').classList.add('hidden');
    await loadAvailableProjects();
    await loadTeams(team_id || state.activeTeamId, res.project?.id);
  } catch {
    // Fallback if server was not restarted yet
    const projId = id || `proj-${Date.now().toString(36)}`;
    const nextProj = { id: projId, name, project_path, team_id, use_worktrees };
    const idx = state.savedProjects.findIndex((p) => p.id === projId);
    if (idx !== -1) state.savedProjects[idx] = nextProj;
    else state.savedProjects.unshift(nextProj);
    persistLocalProjectsFallback();
    if (team_id) {
      try {
        await fetchJson(`/api/teams/${team_id}/project`, {
          method: 'POST',
          body: JSON.stringify({ project_path }),
        });
      } catch {}
    }
    document.getElementById('projectModal').classList.add('hidden');
    await loadTeams(team_id || state.activeTeamId, projId);
  }
}

async function deleteProjectFromModal() {
  const id = document.getElementById('formProjId').value.trim();
  if (!id) return;
  if (!confirm('Bu projeyi listeden kaldırmak istediğinize emin misiniz?\n(Not: Projeye atanmış olan Bağımsız Ekip ve ajanlarınız SİLİNMEZ, korunur.)')) {
    return;
  }
  try {
    await fetchJson(`/api/saved-projects/${id}`, { method: 'DELETE' });
  } catch {
    // Fallback local removal
  }
  state.savedProjects = state.savedProjects.filter((p) => p.id !== id);
  persistLocalProjectsFallback();
  if (state.activeProjectId === id) {
    state.activeProjectId = state.savedProjects[0]?.id || null;
  }
  document.getElementById('projectModal').classList.add('hidden');
  await loadTeams(state.activeTeamId, state.activeProjectId);
}

// ============================================================================
// 9. MODAL 2: BUILT-IN WEB FOLDER EXPLORER
// ============================================================================
let fbCurrentData = null;
let fbOnSelectCallback = null;

async function openFolderBrowser(initialPath, onSelect) {
  fbOnSelectCallback = onSelect;
  document.getElementById('fbFilterInput').value = '';
  document.getElementById('folderBrowserModal').classList.remove('hidden');
  await navigateFolderBrowser(initialPath || '');
}

function closeFolderBrowser() {
  document.getElementById('folderBrowserModal').classList.add('hidden');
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
          )}" class="fb-nav-btn text-xs bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 px-2 py-0.5 rounded font-mono">${escapeHtml(
            d
          )}</button>`
      )
      .join('');

    const scEl = document.getElementById('fbShortcutsList');
    scEl.innerHTML = (data.shortcuts || [])
      .map(
        (s) =>
          `<button type="button" data-path="${escapeHtml(
            s.path
          )}" class="fb-nav-btn text-xs bg-slate-800/80 hover:bg-slate-700 text-slate-200 border border-slate-700/80 px-2 py-0.5 rounded">${escapeHtml(
            s.label
          )}</button>`
      )
      .join('');

    document.querySelectorAll('#folderBrowserModal .fb-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => navigateFolderBrowser(btn.dataset.path));
    });

    renderFolderBrowserDirs();
  } catch (err) {
    alert(`Dizin okunamadı: ${err.message}`);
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
    container.innerHTML = `<div class="col-span-2 text-center py-12 text-xs text-slate-500">Bu dizinde alt klasör bulunamadı. Doğrudan alttaki <strong>"✅ Bu Klasörü Seç"</strong> butonuna basabilirsiniz.</div>`;
    return;
  }

  container.innerHTML = dirs
    .map(
      (d) => `
      <div
        data-path="${escapeHtml(d.path)}"
        class="fb-dir-item cursor-pointer bg-slate-950/90 hover:bg-slate-800 border border-slate-800 hover:border-sky-500/50 rounded-lg px-3 py-2 flex items-center justify-between transition group"
      >
        <div class="flex items-center gap-2 truncate">
          <span class="text-base">${d.is_git ? '📦' : '📁'}</span>
          <span class="text-xs text-slate-200 group-hover:text-white font-medium truncate">${escapeHtml(
            d.name
          )}</span>
        </div>
        ${
          d.is_git
            ? `<span class="text-[11px] bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-1.5 py-0.5 rounded shrink-0">Git Repo</span>`
            : `<span class="text-[11px] text-slate-500 group-hover:text-sky-400 shrink-0">Aç →</span>`
        }
      </div>
    `
    )
    .join('');

  container.querySelectorAll('.fb-dir-item').forEach((el) => {
    el.addEventListener('click', () => navigateFolderBrowser(el.dataset.path));
  });
}

// ============================================================================
// 10. VIEW MODE SWITCHERS & EVENT BINDINGS
// ============================================================================
function setCenterTab(tab) {
  state.centerTab = tab;
  document.getElementById('viewGraphCanvas').classList.toggle('hidden', tab !== 'graph');
  document.getElementById('viewMatrixCanvas').classList.toggle('hidden', tab !== 'matrix');
  document.getElementById('viewTasksAndQuestions').classList.toggle('hidden', tab !== 'tasks');

  const activeCls =
    'px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white shadow transition flex items-center gap-1.5';
  const idleCls =
    'px-3.5 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 transition flex items-center gap-1.5';

  document.getElementById('tabBtnGraph').className = tab === 'graph' ? activeCls : idleCls;
  document.getElementById('tabBtnMatrix').className = tab === 'matrix' ? activeCls : idleCls;
  document.getElementById('tabBtnTasks').className = tab === 'tasks' ? activeCls : idleCls;

  if (tab === 'matrix') renderMatrixView();
  // Re-render on show: sizes measured while the canvas was hidden are fallbacks, and a pending fit needs real dimensions.
  if (tab === 'graph') renderNodeGraph();
}

function setRightTab(tab) {
  state.rightTab = tab;
  document.getElementById('rightChatPane').classList.toggle('hidden', tab !== 'chat');
  document.getElementById('rightInspectorPane').classList.toggle('hidden', tab !== 'inspector');

  const activeCls =
    'py-1.5 px-2 rounded-lg text-xs font-bold bg-indigo-600 text-white transition flex items-center justify-center gap-1';
  const idleCls =
    'py-1.5 px-2 rounded-lg text-xs font-semibold text-slate-400 hover:text-slate-200 transition flex items-center justify-center gap-1';

  document.getElementById('rightTabChat').className = tab === 'chat' ? activeCls : idleCls;
  document.getElementById('rightTabInspector').className = tab === 'inspector' ? activeCls : idleCls;

  if (tab === 'inspector') renderInspector();
}

function bindUIEvents() {
  bindGraphCanvasEvents();
  applyUiConfig(state.config.ui); // localStorage prefs until loadConfig() reads the server
  bindPanelResizers();
  bindConfigModal();
  document.getElementById('btnThemeToggle').addEventListener('click', () =>
    updateUiConfig({ theme: state.theme === 'dark' ? 'light' : 'dark' })
  );
  document.getElementById('btnSwapPanels').addEventListener('click', () =>
    updateUiConfig({ swap_panels: !state.config.ui.swap_panels })
  );
  document.getElementById('btnToggleLeftDock').addEventListener('click', () => togglePanel('leftDock', 'btnToggleLeftDock'));
  document.getElementById('btnToggleRightPanel').addEventListener('click', () => togglePanel('rightPanel', 'btnToggleRightPanel'));

  // Center View Switcher
  document.getElementById('tabBtnGraph').addEventListener('click', () => setCenterTab('graph'));
  document.getElementById('tabBtnMatrix').addEventListener('click', () => setCenterTab('matrix'));
  document.getElementById('tabBtnTasks').addEventListener('click', () => setCenterTab('tasks'));

  // Right Panel Switcher
  document.getElementById('rightTabChat').addEventListener('click', () => setRightTab('chat'));
  document.getElementById('rightTabInspector').addEventListener('click', () => setRightTab('inspector'));

  // Quick Project Directory Switcher in Toolbar
  document.getElementById('projectQuickSelect').addEventListener('change', async (e) => {
    const newPath = e.target.value;
    if (!newPath || !state.activeTeamId) return;
    try {
      await fetchJson(`/api/teams/${state.activeTeamId}/project`, {
        method: 'POST',
        body: JSON.stringify({ project_path: newPath }),
      });
      await loadAvailableProjects();
      await loadTeams(state.activeTeamId);
    } catch (err) {
      alert(`Proje klasörü değiştirilemedi: ${err.message}`);
    }
  });

  // Built-in Web Folder Explorer in Toolbar
  document.getElementById('btnBrowseProjectBar').addEventListener('click', () => {
    if (!state.activeTeamId) return;
    const currentPath = state.teamData?.team?.project_path || '';
    openFolderBrowser(currentPath, async (selectedPath) => {
      try {
        await fetchJson(`/api/teams/${state.activeTeamId}/project`, {
          method: 'POST',
          body: JSON.stringify({ project_path: selectedPath }),
        });
        await loadAvailableProjects();
        await loadTeams(state.activeTeamId);
      } catch (err) {
        alert(`Proje klasörü güncellenemedi: ${err.message}`);
      }
    });
  });

  // Quick Team Switcher in Toolbar (Assigns/Activates another Independent Team on the current Project)
  document.getElementById('activeTeamQuickSelect')?.addEventListener('change', async (e) => {
    const nextTeamId = e.target.value;
    if (!nextTeamId) return;
    state.activeTeamId = nextTeamId;
    const activeProj = getActiveProjectObj();
    if (activeProj) {
      activeProj.team_id = nextTeamId;
      persistLocalProjectsFallback();
      try {
        await fetchJson(`/api/saved-projects/${activeProj.id}/activate`, {
          method: 'POST',
          body: JSON.stringify({ team_id: nextTeamId }),
        });
      } catch {
        try {
          await fetchJson(`/api/teams/${nextTeamId}/project`, {
            method: 'POST',
            body: JSON.stringify({ project_path: activeProj.project_path }),
          });
        } catch {}
      }
    }
    await loadTeams(nextTeamId, state.activeProjectId);
  });

  // Built-in Web Folder Explorer in Project Modal
  document.getElementById('btnBrowseModalProject').addEventListener('click', () => {
    const input = document.getElementById('formProjPath');
    openFolderBrowser(input.value.trim(), (selectedPath) => {
      input.value = selectedPath;
    });
  });

  // Folder Browser Modal Controls
  document.getElementById('btnCloseFolderModal').addEventListener('click', closeFolderBrowser);
  document.getElementById('btnCancelFolderModal').addEventListener('click', closeFolderBrowser);

  document.getElementById('btnFbUp').addEventListener('click', () => {
    if (fbCurrentData?.parent_path) {
      navigateFolderBrowser(fbCurrentData.parent_path);
    }
  });

  document.getElementById('btnFbGo').addEventListener('click', () => {
    const val = document.getElementById('fbPathInput').value.trim();
    if (val) navigateFolderBrowser(val);
  });

  document.getElementById('fbPathInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = document.getElementById('fbPathInput').value.trim();
      if (val) navigateFolderBrowser(val);
    }
  });

  document.getElementById('fbFilterInput').addEventListener('input', () => {
    renderFolderBrowserDirs();
  });

  document.getElementById('btnFbNewFolder').addEventListener('click', async () => {
    if (!fbCurrentData?.current_path) return;
    const folderName = prompt('Yeni klasör adını girin:');
    if (!folderName || !folderName.trim()) return;
    try {
      const res = await fetchJson('/api/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parent_path: fbCurrentData.current_path, name: folderName.trim() }),
      });
      if (res.ok && res.path) {
        await navigateFolderBrowser(res.path);
      }
    } catch (err) {
      alert(`Klasör oluşturulamadı: ${err.message}`);
    }
  });

  document.getElementById('btnConfirmFolderModal').addEventListener('click', () => {
    const chosen = document.getElementById('fbPathInput').value.trim() || fbCurrentData?.current_path;
    if (chosen && fbOnSelectCallback) {
      const cb = fbOnSelectCallback;
      closeFolderBrowser();
      cb(chosen);
    }
  });

  // Independent Project Modal Triggers
  document.getElementById('btnNewProject')?.addEventListener('click', () => openProjectModal('new'));
  document.getElementById('btnEditProject')?.addEventListener('click', () => openProjectModal('edit'));
  document.getElementById('btnMatrixNewProject')?.addEventListener('click', () => openProjectModal('new'));
  document.getElementById('btnCloseProjectModal')?.addEventListener('click', () => {
    document.getElementById('projectModal').classList.add('hidden');
  });
  document.getElementById('btnCancelProjectModal')?.addEventListener('click', () => {
    document.getElementById('projectModal').classList.add('hidden');
  });
  document.getElementById('btnSaveProject')?.addEventListener('click', saveProjectFromModal);
  document.getElementById('btnDeleteProject')?.addEventListener('click', deleteProjectFromModal);

  // Independent Team Builder Modal Triggers
  document.getElementById('btnNewTeam').addEventListener('click', () => openTeamModal('new'));
  document.getElementById('btnCloneProject').addEventListener('click', () => openTeamModal('clone'));
  document.getElementById('btnEditTeam').addEventListener('click', () => openTeamModal('edit'));

  document.getElementById('btnCloseModal').addEventListener('click', () => {
    document.getElementById('teamModal').classList.add('hidden');
  });
  document.getElementById('btnCancelModal').addEventListener('click', () => {
    document.getElementById('teamModal').classList.add('hidden');
  });
  document.getElementById('btnAddSeatRow').addEventListener('click', () => {
    addSeatRowToDOM({
      name: 'Yeni Uzman Düğümü',
      role: 'Uzmanlık Alanı',
      cli: 'claude',
      model: getDefaultModel('claude'),
      is_lead: false,
    });
  });
  document.getElementById('btnSaveTeam').addEventListener('click', saveTeamFromModal);

  document.getElementById('btnDeleteTeam').addEventListener('click', async () => {
    const id = document.getElementById('formTeamId').value;
    if (!id || !confirm('Bu bağımsız ekibi silmek istediğinize emin misiniz?\n(Not: Projeleriniz silinmez, korunur.)')) return;
    await fetchJson(`/api/teams/${id}`, { method: 'DELETE' });
    document.getElementById('teamModal').classList.add('hidden');
    await loadTeams();
  });

  // Chat Submit
  const chatForm = document.getElementById('chatForm');
  const chatInput = document.getElementById('chatInput');

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      chatForm.requestSubmit();
    }
  });

  chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text || !state.activeTeamId) return;
    const targetSeatId = document.getElementById('chatTargetSelect').value;
    chatInput.value = '';
    try {
      await fetchJson(`/api/teams/${state.activeTeamId}/chat`, {
        method: 'POST',
        body: JSON.stringify({ message: text, target_seat_id: targetSeatId }),
      });
    } catch (err) {
      alert(`Gönderilemedi: ${err.message}`);
    }
  });

  // Inspector Sub-Tabs
  const setInspTab = (tab) => {
    state.inspectorTab = tab;
    document.getElementById('inspectorActivity').classList.toggle('hidden', tab !== 'activity');
    document.getElementById('inspectorTerminal').classList.toggle('hidden', tab !== 'terminal');
    document.getElementById('inspectorFiles').classList.toggle('hidden', tab !== 'files');

    const activeCls = 'px-2.5 py-1 rounded text-xs font-semibold bg-slate-800 text-sky-300';
    const idleCls = 'px-2.5 py-1 rounded text-xs font-semibold text-slate-400 hover:text-slate-200';

    document.getElementById('inspTabActivity').className = tab === 'activity' ? activeCls : idleCls;
    document.getElementById('inspTabTerminal').className = tab === 'terminal' ? activeCls : idleCls;
    document.getElementById('inspTabFiles').className = tab === 'files' ? activeCls : idleCls;

    renderInspector();
  };

  document.getElementById('inspTabActivity').addEventListener('click', () => setInspTab('activity'));
  document.getElementById('inspTabTerminal').addEventListener('click', () => setInspTab('terminal'));
  document.getElementById('inspTabFiles').addEventListener('click', () => setInspTab('files'));

  // Stop & Reset Seat Buttons
  document.getElementById('btnStopSeat').addEventListener('click', async () => {
    if (!state.selectedSeatId) return;
    await fetchJson(`/api/seats/${state.selectedSeatId}/stop`, { method: 'POST' });
  });

  document.getElementById('btnResetSeat').addEventListener('click', async () => {
    if (!state.selectedSeatId) return;
    await fetchJson(`/api/seats/${state.selectedSeatId}/reset-session`, { method: 'POST' });
    state.terminalBuffers[state.selectedSeatId] = '';
    await loadTeamState(state.activeTeamId);
  });
}

init();
