// Tasks & Questions view renderer.
import { state, escapeHtml } from './state.js';
import { t } from './i18n.js';

/** Translation with an English fallback while a key is not yet in i18n.js. */
function tf(key, fallback) {
  const s = t(key);
  return s === key ? fallback : s;
}

const TASK_PILL = {
  PENDING: 'rig-pill',
  IN_PROGRESS: 'rig-pill rig-pill-task',
  BLOCKED_MANAGER: 'rig-pill rig-pill-warn',
  COMPLETED: 'rig-pill rig-pill-success',
  CANCELLED: 'rig-pill',
};

const QUESTION_PILL = {
  PENDING_MANAGER: 'rig-pill rig-pill-task',
  ESCALATED_TO_USER: 'rig-pill rig-pill-warn',
  ANSWERED: 'rig-pill rig-pill-success',
  CANCELLED: 'rig-pill',
};

/**
 * Pill class and translated label for a task status. Unknown statuses (or keys not yet
 * in i18n.js) show the raw enum value instead of a key name.
 */
export function taskStatusMeta(status) {
  const raw = String(status || '');
  return { cls: TASK_PILL[raw] || 'rig-pill', label: tf(`task_status_${raw}`, raw) };
}

/** Pill class and translated label for a question status. */
export function questionStatusMeta(status) {
  const raw = String(status || '');
  return { cls: QUESTION_PILL[raw] || 'rig-pill', label: tf(`question_status_${raw}`, raw) };
}

function emptyHtml(key) {
  return `<div class="rig-log-empty">${escapeHtml(t(key))}</div>`;
}

function seatLabel(seat, fallbackId) {
  return seat ? `${seat.name} (${seat.model || seat.cli || ''})` : fallbackId || '';
}

function taskCardHtml(tk, seatsMap) {
  const pill = taskStatusMeta(tk.status);
  const assignee = seatLabel(seatsMap[tk.assigned_seat_id], tk.assigned_seat_id);
  const hops = tk.hop_count
    ? ` · ${escapeHtml(tf('tasks_hops', 'Hops'))}: ${escapeHtml(tk.hop_count)}`
    : '';
  return `
    <article class="rig-log-card">
      <div class="rig-log-card-head">
        <span class="rig-log-card-title">${escapeHtml(tk.title)}</span>
        <span class="${pill.cls}">${escapeHtml(pill.label)}</span>
      </div>
      <div class="rig-log-card-meta">
        ${escapeHtml(tf('tasks_assignee', 'Assignee'))}: <strong>${escapeHtml(assignee)}</strong>
        · ${escapeHtml(tf('tasks_id', 'ID'))}: <code>${escapeHtml(tk.id)}</code>${hops}
      </div>
      <p class="rig-log-card-body">${escapeHtml(tk.description)}</p>
      ${
        tk.report_summary
          ? `<div class="rig-log-note rig-log-note--success"><strong>${escapeHtml(
              tf('tasks_completion_report', 'Completion report')
            )}</strong>${escapeHtml(tk.report_summary)}</div>`
          : ''
      }
    </article>`;
}

function questionCardHtml(q, seatsMap) {
  const pill = questionStatusMeta(q.status);
  return `
    <article class="rig-log-card">
      <div class="rig-log-card-head">
        <span class="rig-log-card-from">${escapeHtml(seatLabel(seatsMap[q.from_seat_id], q.from_seat_id))}</span>
        <span class="${pill.cls}">${escapeHtml(pill.label)}</span>
      </div>
      <p class="rig-log-card-question">${escapeHtml(q.question_text)}</p>
      ${
        q.manager_answer
          ? `<div class="rig-log-note rig-log-note--accent"><strong>${escapeHtml(
              tf('questions_manager_reply', 'Manager reply')
            )}</strong>${escapeHtml(q.manager_answer)}</div>`
          : ''
      }
      ${
        q.user_answer
          ? `<div class="rig-log-note rig-log-note--success"><strong>${escapeHtml(
              tf('questions_your_reply', 'Your reply')
            )}</strong>${escapeHtml(q.user_answer)}</div>`
          : ''
      }
    </article>`;
}

export function renderTasksAndQuestionsView() {
  const tasksContainer = document.getElementById('viewTasksList');
  const questionsContainer = document.getElementById('viewQuestionsList');

  if (!state.teamData) {
    if (tasksContainer) tasksContainer.innerHTML = emptyHtml('tasks_empty');
    if (questionsContainer) questionsContainer.innerHTML = emptyHtml('questions_empty');
    return;
  }

  const tasks = state.teamData.tasks || [];
  const questions = state.teamData.questions || [];
  const seatsMap = Object.fromEntries((state.teamData.team?.seats || []).map((s) => [s.id, s]));

  if (tasksContainer) {
    tasksContainer.innerHTML =
      tasks.length === 0 ? emptyHtml('tasks_empty') : tasks.map((tk) => taskCardHtml(tk, seatsMap)).join('');
  }

  if (questionsContainer) {
    questionsContainer.innerHTML =
      questions.length === 0
        ? emptyHtml('questions_empty')
        : questions.map((q) => questionCardHtml(q, seatsMap)).join('');
  }
}
