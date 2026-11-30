// Tasks & Questions view renderer (moved verbatim from main.js).
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';

export function renderTasksAndQuestionsView() {
  const tasksContainer = document.getElementById('viewTasksList');
  const questionsContainer = document.getElementById('viewQuestionsList');

  if (!state.teamData) {
    if (tasksContainer) {
      tasksContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('tasks_empty')
      )}</div>`;
    }
    if (questionsContainer) {
      questionsContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('questions_empty')
      )}</div>`;
    }
    return;
  }

  const tasks = state.teamData.tasks || [];
  const questions = state.teamData.questions || [];
  const seatsMap = Object.fromEntries((state.teamData.team.seats || []).map((s) => [s.id, s]));

  if (tasksContainer) {
    if (tasks.length === 0) {
      tasksContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('tasks_empty')
      )}</div>`;
    } else {
      tasksContainer.innerHTML = tasks
        .map((tk) => {
          const assignee = seatsMap[tk.assigned_seat_id];
          const pillCls =
            tk.status === 'COMPLETED'
              ? 'rig-pill rig-pill-success'
              : tk.status === 'BLOCKED_MANAGER'
              ? 'rig-pill rig-pill-warn'
              : 'rig-pill rig-pill-accent';

          return `
            <div class="rig-card p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-bold rig-text-primary">${escapeHtml(tk.title)}</span>
                <span class="${pillCls}">${escapeHtml(tk.status)}</span>
              </div>
              <div class="text-[11px] rig-text-muted">
                Assignee: <strong class="rig-text-secondary">${escapeHtml(
                  assignee ? `${assignee.name} (${assignee.model || assignee.cli})` : tk.assigned_seat_id
                )}</strong> • ID: <code>${escapeHtml(tk.id)}</code>${
            tk.hop_count ? ` • Hops: ${tk.hop_count}` : ''
          }
              </div>
              <p class="rig-text-secondary whitespace-pre-wrap">${escapeHtml(tk.description)}</p>
              ${
                tk.report_summary
                  ? `<div class="rounded-lg p-2.5 text-xs whitespace-pre-wrap" style="background-color: var(--success-soft); border: 1px solid var(--success-border); color: var(--success-text)"><strong>Completion Report</strong>\n${escapeHtml(
                      tk.report_summary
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
      questionsContainer.innerHTML = `<div class="rig-card p-10 text-xs rig-text-muted text-center">${escapeHtml(
        t('questions_empty')
      )}</div>`;
    } else {
      questionsContainer.innerHTML = questions
        .map((q) => {
          const fromSeat = seatsMap[q.from_seat_id];
          return `
            <div class="rig-card p-3 space-y-2 text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold" style="color: var(--warn-text)">${escapeHtml(
                  fromSeat ? `${fromSeat.name} (${fromSeat.model || fromSeat.cli})` : q.from_seat_id
                )}</span>
                <span class="rig-pill">${escapeHtml(q.status)}</span>
              </div>
              <p class="rig-text-primary font-medium">${escapeHtml(q.question_text)}</p>
              ${
                q.manager_answer
                  ? `<div class="rounded-lg p-2" style="background-color: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--accent-text)"><strong>Manager Reply:</strong> ${escapeHtml(
                      q.manager_answer
                    )}</div>`
                  : ''
              }
              ${
                q.user_answer
                  ? `<div class="rounded-lg p-2" style="background-color: var(--success-soft); border: 1px solid var(--success-border); color: var(--success-text)"><strong>Your Reply:</strong> ${escapeHtml(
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
