import { state, CLI_META, DEFAULT_MODELS, escapeHtml, getRoleIcon } from './state.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

export function renderMatrixView({ onFocusProject, onAnswerQuestion, onSendChat }) {
  const container = document.getElementById('matrixGridContainer');
  if (!container) return;

  const projects = state.savedProjects || [];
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
      const seats = p.seats?.length ? p.seats : teamObj?.seats || [];
      const lead = seats.find((s) => s.is_lead) || seats[0];
      const workers = seats.filter((s) => s.id !== lead?.id);
      const pendingQuestions = (p.questions || []).filter(
        (q) => q.status === 'ESCALATED_TO_USER'
      );
      const runningCount = seats.filter((s) => s.status === 'RUNNING').length;
      const leadModel = lead ? lead.model || DEFAULT_MODELS[lead.cli] || lead.cli : '-';

      const wCount = workers.length;
      const miniLines = workers
        .map((w, idx) => {
          const wx = wCount === 1 ? 300 : Math.round(((idx + 0.5) / wCount) * 600);
          const isRunning = w.status === 'RUNNING';
          const isWaiting = w.status === 'WAITING_MANAGER' || w.status === 'WAITING_USER';
          const stroke = isWaiting ? '#f59e0b' : isRunning ? '#3b82f6' : '#10b981';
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
            <div class="rig-surface rounded-lg p-2 text-center ${
              isRun ? 'ring-1 ring-blue-500/60' : ''
            }">
              <div class="text-xs font-semibold rig-text-primary truncate inline-flex items-center justify-center gap-1 max-w-full">
                ${getRoleIcon(w.role, false, 'w-3 h-3')}
                <span class="truncate">${escapeHtml(w.name.split('(')[0].trim())}</span>
              </div>
              <div class="text-[11px] font-mono truncate mt-0.5" style="color: var(--accent-text)">${escapeHtml(
                cli.shortLabel
              )} · ${escapeHtml(model)}</div>
              <div class="text-[10px] rig-text-muted truncate mt-0.5">${escapeHtml(
                w.current_action || t('ready_idle')
              )}</div>
            </div>
          `;
        })
        .join('');

      const firstEscalated = pendingQuestions[0];

      return `
        <div class="rig-card p-4 flex flex-col justify-between space-y-3 ${
          isFocused ? 'ring-2 ring-blue-500/40' : ''
        }">
          <div class="space-y-3">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="w-2 h-2 rounded-full shrink-0 ${
                    pendingQuestions.length > 0
                      ? 'bg-amber-400 animate-ping'
                      : runningCount > 0
                      ? 'bg-blue-500 animate-ping'
                      : teamObj
                      ? 'bg-emerald-500'
                      : 'bg-slate-400'
                  }"></span>
                  <h4 class="text-sm font-bold rig-text-primary truncate">${escapeHtml(p.name)}</h4>
                  <span class="rig-pill text-[10px]">${escapeHtml(
                    p.use_worktrees ? t('matrix_isolated_badge') : t('matrix_direct_badge')
                  )}</span>
                </div>
                <div class="text-[11px] rig-text-muted font-mono truncate mt-0.5" title="${escapeHtml(
                  p.project_path
                )}">
                  ${escapeHtml(p.project_path)} • ${
        teamObj ? escapeHtml(teamObj.name) : escapeHtml(t('unassigned_team'))
      }
                </div>
              </div>

              <button
                type="button"
                data-focus-project="${escapeHtml(p.id)}"
                class="btn-matrix-focus shrink-0 rig-btn rig-btn-xs rig-btn-soft"
              >
                ${icon('graph', 'w-3 h-3')}
                <span>${escapeHtml(t('matrix_focus_btn'))}</span>
              </button>
            </div>

            ${
              teamObj && lead
                ? `<div class="rig-surface-alt rounded-xl p-3">
                    <div class="flex justify-center">
                      <div class="rig-surface px-3 py-1.5 rounded-lg text-center border-amber-500/40">
                        <div class="text-xs font-bold rig-text-primary inline-flex items-center gap-1.5">
                          <span style="color: var(--warn-text)">${icon('crown', 'w-3.5 h-3.5')}</span>
                          <span>${escapeHtml(lead.name)}</span>
                        </div>
                        <div class="text-[11px] font-mono" style="color: var(--warn-text)">
                          ${escapeHtml(leadModel)} • ${escapeHtml(lead.current_action || t('ready_idle'))}
                        </div>
                      </div>
                    </div>

                    ${
                      wCount > 0
                        ? `<svg class="w-full h-9 overflow-visible" viewBox="0 0 600 90" preserveAspectRatio="none">${miniLines}</svg>`
                        : ''
                    }

                    <div class="grid ${wCount <= 2 ? 'grid-cols-2' : 'grid-cols-3'} gap-2">
                      ${miniWorkersHtml}
                    </div>
                  </div>`
                : `<div class="rig-surface-alt rounded-xl p-5 text-center text-xs rig-text-muted">
                    ${escapeHtml(t('graph_unassigned_title'))}
                  </div>`
            }

            ${
              firstEscalated
                ? `
                <div class="rounded-xl p-2.5 space-y-2" style="background-color: var(--warn-soft); border: 1px solid var(--warn-border)">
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

          <div class="pt-2.5 border-t rig-divider flex items-center gap-2">
            <input
              type="text"
              id="matrixChatInput-${escapeHtml(p.id)}"
              ${!teamObj ? 'disabled' : ''}
              placeholder="${escapeHtml(
                teamObj
                  ? t('matrix_send_task_ph', { name: p.name })
                  : t('matrix_send_no_team', { name: p.name })
              )}"
              class="rig-input flex-1 !py-1.5 text-xs"
            />
            <button
              type="button"
              ${!teamObj ? 'disabled' : ''}
              data-chat-project="${escapeHtml(p.id)}"
              data-chat-team="${escapeHtml(p.team_id || '')}"
              class="btn-matrix-send rig-btn rig-btn-xs rig-btn-primary shrink-0"
            >
              ${icon('send', 'w-3 h-3')}
              <span>${escapeHtml(t('matrix_send_btn'))}</span>
            </button>
          </div>
        </div>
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
