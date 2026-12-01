// Quick-jump search box (Ctrl/Cmd+K): projects, teams and agents.
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';
import { showToast } from './toast.js';
import { activateProject } from './data.js';
import { openInspector, setCenterTab } from './layout.js';
import { focusStudioTeam } from './teams-studio.js';

function focusSeatInInspector(seatId) {
  openInspector(seatId, 'activity');
}

export function bindQuickJump() {
  const quickInp = document.getElementById('quickJumpInput');
  const quickDrop = document.getElementById('quickJumpDropdown');
  const closeQuickDrop = () => quickDrop?.classList.add('hidden');
  const renderQuickDrop = (query = '') => {
    if (!quickDrop) return;
    const q = String(query || '').trim().toLowerCase();
    const items = [];
    for (const p of state.savedProjects || []) {
      if (!q || p.name.toLowerCase().includes(q) || (p.project_path || '').toLowerCase().includes(q)) {
        items.push({ kind: 'project', id: p.id, label: p.name, sub: p.project_path || '' });
      }
    }
    for (const tm of state.teams || []) {
      if (!q || tm.name.toLowerCase().includes(q)) {
        items.push({
          kind: 'team',
          id: tm.id,
          label: tm.name,
          sub: t('agent_count', { count: (tm.seats || []).length }),
        });
      }
    }
    for (const s of state.teamData?.team?.seats || []) {
      if (!q || s.name.toLowerCase().includes(q) || (s.role || '').toLowerCase().includes(q)) {
        items.push({ kind: 'seat', id: s.id, label: s.name, sub: `${s.cli} · ${s.model || ''}` });
      }
    }
    if (items.length === 0) {
      quickDrop.innerHTML = `<div class="px-3 py-2 text-xs rig-text-muted">${escapeHtml(
        t('qj_no_match')
      )}</div>`;
    } else {
      quickDrop.innerHTML = items
        .slice(0, 12)
        .map(
          (it) => `
          <button type="button" data-qj-kind="${escapeHtml(it.kind)}" data-qj-id="${escapeHtml(
            it.id
          )}" class="w-full px-3 py-2 text-left flex items-center justify-between gap-2 hover:bg-black/5 dark:hover:bg-white/5 text-xs">
            <span class="font-semibold rig-text-primary truncate">${escapeHtml(it.label)}</span>
            <span class="rig-text-muted font-mono text-[10.5px] truncate max-w-[170px]">${escapeHtml(
              it.sub
            )}</span>
          </button>`
        )
        .join('');
    }
    quickDrop.classList.remove('hidden');
    quickDrop.querySelectorAll('[data-qj-kind]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.qjKind;
        const id = btn.dataset.qjId;
        closeQuickDrop();
        if (quickInp) quickInp.value = '';
        if (kind === 'project') {
          setCenterTab('graph');
          try {
            // The project's team or none; never the previous project's team.
            await activateProject(id);
          } catch (err) {
            showToast(t('toast_load_failed', { error: err.message }), 'error');
          }
        } else if (kind === 'team') {
          // Focus first: setCenterTab('teams') renders the Studio with the focused team.
          focusStudioTeam(id);
          setCenterTab('teams');
        } else if (kind === 'seat') {
          state.selectedSeatId = id;
          setCenterTab('graph');
          focusSeatInInspector(id);
        }
      });
    });
  };
  quickInp?.addEventListener('focus', () => renderQuickDrop(quickInp.value));
  quickInp?.addEventListener('input', () => renderQuickDrop(quickInp.value));
  // pointerdown too: a title-bar press starts an OS window drag that swallows the click.
  const closeOnOutside = (e) => {
    if (!e.target.closest?.('.rig-search-box')) closeQuickDrop();
  };
  document.addEventListener('pointerdown', closeOnOutside, { capture: true });
  document.addEventListener('click', closeOnOutside);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      quickInp?.focus();
      quickInp?.select();
    } else if (e.key === 'Escape') {
      // One layer per Escape press: an open modal sits above the dropdown and closes first.
      if (document.querySelector('.rig-modal-backdrop:not(.hidden)')) return;
      closeQuickDrop();
    }
  });
}
