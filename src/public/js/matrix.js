import { state, CLI_META, DEFAULT_MODELS, escapeHtml, getInitials } from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export function renderMatrixView({ onFocusProject, onAnswerQuestion, onSendChat }) {
  const container = document.getElementById('matrixGridContainer');
  if (!container) return;

  const projects = state.savedProjects || [];
  const headingEl = document.getElementById('matrixSummaryHeading');
  if (headingEl) {
    headingEl.textContent = `${projects.length} ${t('matrix_kpi_projects').toLowerCase()}, ${(state.teams || []).length} ${t('dock_teams_title').toLowerCase()}`;
  }

  let totalAgentsReady = 0;
  let totalRunningTasks = 0;
  let totalEscalations = 0;
  projects.forEach((p) => {
    const teamObj = state.teams.find((tm) => tm.id === p.team_id) || p.team || null;
    const seats = p.seats?.length ? p.seats : teamObj?.seats || [];
    totalAgentsReady += seats.filter((s) => s.status !== 'ERROR' && !s.closed_at).length;
    totalRunningTasks += seats.filter((s) => s.status === 'RUNNING').length;
    totalEscalations += (p.questions || []).filter((q) => q.status === 'ESCALATED_TO_USER').length;
  });

  const kpiRow = document.getElementById('matrixKpiRow');
  if (kpiRow) {
    kpiRow.innerHTML = [
      { label: t('matrix_kpi_projects'), val: projects.length },
      { label: t('matrix_kpi_agents'), val: totalAgentsReady },
      { label: t('matrix_kpi_running'), val: totalRunningTasks },
      { label: t('matrix_kpi_escalations'), val: totalEscalations },
    ]
      .map(
        (k) => `
          <div class="rig-kpi-card">
            <span class="text-xs rig-text-muted">${escapeHtml(k.label)}</span>
            <span class="rig-heading text-2xl font-semibold rig-text-primary">${k.val}</span>
          </div>
        `
      )
      .join('');
  }

  if (projects.length === 0) {
    container.innerHTML = `<div class="col-span-full rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
      t('matrix_empty')
    )}</div>`;
    return;
  }

  const activeEl = document.activeElement;
  const preservedDrafts = new Map();
  let focusedId = null;
  let selectionStart = null;
  let selectionEnd = null;
  container.querySelectorAll('input[id^="matrixChatInput-"], input[id^="matrixAns-"]').forEach((inp) => {
    if (inp.value) preservedDrafts.set(inp.id, inp.value);
    if (inp === activeEl) {
      focusedId = inp.id;
      selectionStart = inp.selectionStart;
      selectionEnd = inp.selectionEnd;
    }
  });

  container.innerHTML = projects
    .map((p) => {
      const teamObj = state.teams.find((tm) => tm.id === p.team_id) || p.team || null;
      const isFocused = p.id === state.activeProjectId;
      const seats = (p.seats?.length ? p.seats : teamObj?.seats || []).filter((s) => !s.is_ephemeral);
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const workers = seats.filter((s) => s.id !== lead?.id);
      const pendingQuestions = (p.questions || []).filter((q) => q.status === 'ESCALATED_TO_USER');
      const runningCount = seats.filter((s) => s.status === 'RUNNING').length;
      const leadModel = lead ? lead.model || DEFAULT_MODELS[lead.cli] || lead.cli : '-';
      const firstEscalated = pendingQuestions[0];
      const shortPath = String(p.project_path || '').replace(/^[A-Za-z]:\\Users\\[^\\]+\\/i, '~\\');

      const workersHtml = workers
        .map((w) => {
          const cli = CLI_META[w.cli] || CLI_META.agy;
          const model = w.model || DEFAULT_MODELS[w.cli] || w.cli;
          const isRun = w.status === 'RUNNING';
          const isWait = w.status === 'WAITING_MANAGER' || w.status === 'WAITING_USER';
          const dotColor = isWait ? 'bg-amber-500' : isRun ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400';
          return `
            <div class="min-w-0 flex flex-col gap-1 p-2.5 rounded-[10px] rig-surface ${
              isRun ? 'ring-1 ring-teal-500/40' : ''
            }">
              <span class="font-semibold text-xs rig-text-primary truncate" title="${escapeHtml(
                w.name
              )}">${escapeHtml(w.name.split('(')[0].trim())}</span>
              <span class="flex items-center gap-1.5 min-w-0">
                <span class="${cli.badgeClass} shrink-0">${escapeHtml(cli.shortLabel)}</span>
                <span class="font-mono text-[10px] rig-text-secondary truncate">${escapeHtml(model)}</span>
              </span>
              <span class="flex items-center gap-1.5 text-[11px] rig-text-muted truncate">
                <span class="w-1.5 h-1.5 rounded-full ${dotColor} shrink-0"></span>
                <span class="truncate">${escapeHtml(w.current_action || t('ready_idle'))}</span>
              </span>
            </div>
          `;
        })
        .join('');

      return `
        <section class="rig-card p-[18px] flex flex-col justify-between gap-3.5 ${
          isFocused ? 'ring-2 ring-teal-500/35' : ''
        }">
          <div class="space-y-3.5">
            <div class="flex items-start justify-between gap-2.5">
              <div class="min-w-0 flex-1 space-y-1">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="w-2 h-2 rounded-full shrink-0 ${
                    pendingQuestions.length > 0
                      ? 'bg-amber-500 animate-ping'
                      : runningCount > 0
                      ? 'bg-emerald-500 animate-ping'
                      : teamObj
                      ? 'bg-emerald-600'
                      : 'bg-slate-400'
                  }"></span>
                  <h2 class="rig-heading text-[17px] font-semibold rig-text-primary truncate">${escapeHtml(p.name)}</h2>
                  <span class="px-2 py-0.5 rounded-[5px] rig-surface-alt text-[11px] font-semibold rig-text-secondary">${escapeHtml(
                    p.use_worktrees ? t('matrix_isolated_badge') : t('matrix_direct_badge')
                  )}</span>
                </div>
                <div class="font-mono text-[11px] rig-text-muted truncate" title="${escapeHtml(p.project_path)}">${escapeHtml(
        shortPath
      )}</div>
              </div>

              <button
                type="button"
                data-focus-project="${escapeHtml(p.id)}"
                class="btn-matrix-focus rig-btn rig-btn-xs shrink-0 h-[30px] px-3"
              >
                <span>${escapeHtml(t('matrix_open_workspace'))}</span>
                ${icon('arrow-right', 'w-3 h-3')}
              </button>
            </div>

            ${
              teamObj
                ? `<div class="flex items-center gap-2 px-2.5 py-2 rounded-[10px] rig-surface-alt text-xs">
                    <span class="w-[22px] h-[22px] rounded-[6px] flex items-center justify-center font-bold text-[10px] shrink-0" style="background-color: var(--accent-soft); color: var(--accent-text)">${escapeHtml(
                      getInitials(teamObj.name)
                    )}</span>
                    <span class="font-semibold rig-text-primary truncate">${escapeHtml(teamObj.name)}</span>
                    <span class="rig-text-muted shrink-0">· ${escapeHtml(
                      t('mission_agents_count', { count: seats.length })
                    )}</span>
                    <div class="flex-1"></div>
                    <span class="font-semibold shrink-0" style="color: ${
                      runningCount > 0 ? 'var(--accent-text)' : 'var(--success-text)'
                    }">${
                    runningCount > 0 ? `${runningCount} active` : escapeHtml(t('matrix_all_ready'))
                  }</span>
                  </div>`
                : `<div class="px-3 py-3 rounded-[10px] rig-surface-alt text-center text-xs rig-text-muted">
                    ${escapeHtml(t('graph_unassigned_title'))}
                  </div>`
            }

            ${
              teamObj && lead
                ? `<div class="flex flex-col items-center">
                    <div class="flex items-center gap-2.5 px-3.5 py-2 rounded-[10px]" style="border: 1.5px solid var(--accent-border); background-color: var(--accent-tint)">
                      <span class="w-[22px] h-[22px] rounded-[6px] flex items-center justify-center font-bold text-[10px]" style="background-color: var(--accent-soft); color: var(--accent-text)">${escapeHtml(
                        getInitials(lead.name)
                      )}</span>
                      <span class="font-bold text-xs rig-text-primary">${escapeHtml(lead.name)}</span>
                      <span class="font-mono text-[11px] rig-text-secondary">${escapeHtml(leadModel)}</span>
                      <span class="text-[11px] rig-text-muted">· ${escapeHtml(
                        lead.status === 'RUNNING' ? 'Running' : 'Idle'
                      )}</span>
                    </div>
                    ${
                      workers.length > 0
                        ? `<div class="w-[1.5px] h-3" style="background-color: var(--accent-border)"></div>
                           <div class="w-[88%] h-[1.5px]" style="background-color: var(--accent-border)"></div>
                           <div class="w-full grid ${
                             workers.length <= 2 ? 'grid-cols-2' : 'grid-cols-3'
                           } gap-2 mt-2.5">${workersHtml}</div>`
                        : ''
                    }
                  </div>`
                : ''
            }

            ${
              firstEscalated
                ? `
                <div class="rig-needs-card !p-3 !gap-2">
                  <div class="text-xs font-bold" style="color: var(--warn-text)">
                    ${escapeHtml(firstEscalated.question_text)}
                  </div>
                  <div class="flex gap-1.5">
                    <input
                      type="text"
                      id="matrixAns-${escapeHtml(firstEscalated.id)}"
                      placeholder="${escapeHtml(t('matrix_answer_ph'))}"
                      class="rig-input flex-1 !py-1 text-xs"
                    />
                    <button
                      type="button"
                      data-qid="${escapeHtml(firstEscalated.id)}"
                      class="btn-matrix-answer rig-btn rig-btn-xs rig-btn-primary"
                    >
                      ${escapeHtml(t('btn_answer'))}
                    </button>
                  </div>
                </div>
              `
                : ''
            }
          </div>

          <div class="flex items-center gap-2 p-1.5 pl-3 rounded-[12px] rig-surface">
            <input
              type="text"
              id="matrixChatInput-${escapeHtml(p.id)}"
              ${!teamObj ? 'disabled' : ''}
              placeholder="${escapeHtml(
                teamObj
                  ? t('matrix_send_task_ph', { name: p.name })
                  : t('matrix_send_no_team', { name: p.name })
              )}"
              class="flex-1 min-w-0 h-8 border-0 outline-0 bg-transparent text-xs rig-text-primary select-text"
            />
            <button
              type="button"
              ${!teamObj ? 'disabled' : ''}
              data-chat-project="${escapeHtml(p.id)}"
              data-chat-team="${escapeHtml(p.team_id || '')}"
              class="btn-matrix-send rig-btn rig-btn-xs rig-btn-primary shrink-0 h-8 px-3.5"
            >
              <span>${escapeHtml(t('matrix_send_btn'))}</span>
            </button>
          </div>
        </section>
      `;
    })
    .join('');

  for (const [id, val] of preservedDrafts.entries()) {
    const inp = document.getElementById(id);
    if (inp) inp.value = val;
  }
  if (focusedId) {
    const target = document.getElementById(focusedId);
    if (target) {
      target.focus();
      if (selectionStart !== null && typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
      }
    }
  }

  container.querySelectorAll('.btn-matrix-focus').forEach((btn) => {
    btn.addEventListener('click', () => onFocusProject(btn.dataset.focusProject));
  });

  container.querySelectorAll('.btn-matrix-answer').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const qid = btn.dataset.qid;
      const input = document.getElementById(`matrixAns-${qid}`);
      if (input && input.value.trim()) {
        const val = input.value.trim();
        input.value = '';
        await onAnswerQuestion(qid, val);
      }
    });
  });

  container.querySelectorAll('.btn-matrix-send').forEach((btn) => {
    const pid = btn.dataset.chatProject;
    const tid = btn.dataset.chatTeam;
    const input = document.getElementById(`matrixChatInput-${pid}`);
    const sendFn = async () => {
      if (!input || !input.value.trim() || !tid) return;
      const msg = input.value.trim();
      input.value = '';
      await onSendChat(tid, pid, msg);
    };
    btn.addEventListener('click', sendFn);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendFn();
      }
    });
  });
}
