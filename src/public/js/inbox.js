// Inbox column: "Needs you" question cards and the Activity feed, for the workspace
// (active project) and the Project Matrix (all projects). Pure derivations are exported
// separately so they can be tested in Node without a DOM.
import { state, escapeHtml, renderSafeMarkdown } from './state.js';
import { t } from './i18n.js';
import { formatClock } from './lanes-model.js';

export const ACTIVITY_GROUP_WINDOW_MS = 60_000;
const DEFAULT_FEED_LIMIT = 50;
const EXCERPT_MAX = 140;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Translation with an English fallback while a key is not yet in i18n.js. */
function tf(key, fallback) {
  const s = t(key);
  return s === key ? fallback : s;
}

function tsMs(ts) {
  const n = Date.parse(ts || '');
  return Number.isFinite(n) ? n : 0;
}

function byNewest(a, b) {
  return tsMs(b.ts) - tsMs(a.ts);
}

function parseMeta(m) {
  if (m?.metadata && typeof m.metadata === 'object') return m.metadata;
  try {
    const parsed = JSON.parse(m?.metadata_json || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** One-line plain-text excerpt of untrusted markdown content (escaped later at render). */
function excerpt(content, max = EXCERPT_MAX) {
  // Strip only markdown syntax (line-leading heading / quote markers, bold markers,
  // backticks); identifiers such as `task_id` or `a*b` keep their characters.
  const plain = String(content || '')
    .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

function questionOptions(q) {
  if (Array.isArray(q?.options)) return q.options;
  try {
    const parsed = JSON.parse(q?.options_json || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Fills `{placeholder}` slots of a trusted, translated template in one pass.
 * The template is escaped first; `htmlVars` values must already be safe HTML.
 */
function fillHtml(template, htmlVars) {
  return escapeHtml(template).replace(/\{(\w+)\}/g, (m, k) =>
    Object.prototype.hasOwnProperty.call(htmlVars, k) ? htmlVars[k] : m
  );
}

// 24-hour "14:02", the same clock as the mission card and the lanes axis.
function formatTsClock(ts) {
  const ms = tsMs(ts);
  if (!ms) return '';
  return formatClock(ms);
}

function formatAgo(ts, now = Date.now()) {
  const ms = tsMs(ts);
  if (!ms) return '';
  const diffMin = Math.floor((now - ms) / 60_000);
  if (diffMin < 1) return tf('time_just_now', 'just now');
  if (diffMin < 60) return fillPlain(tf('time_min_ago', '{n} min ago'), { n: diffMin });
  return formatTsClock(ts);
}

function fillPlain(template, vars) {
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// ---------------------------------------------------------------------------
// Pure derivations
// ---------------------------------------------------------------------------

/**
 * A seat's answer to the user (chat or error). Reports have their own feed kind and an ESCALATION
 * message duplicates the escalated question, which the feed and the inbox already show.
 */
function isSeatReplyToUser(m) {
  return (
    m?.sender_type === 'SEAT' &&
    m.recipient_type === 'USER' &&
    m.message_type !== 'REPORT' &&
    m.message_type !== 'ESCALATION'
  );
}

const REPLY_TEXT_MAX = 600;

/** Plain multi-line text of a reply: markdown markers out, line breaks kept, cut to `max`. */
function replyText(content, max = REPLY_TEXT_MAX) {
  const plain = String(content || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/** True when the team's mission record exists and has ended. */
export function missionEnded(teamData) {
  const m = teamData?.mission;
  return Boolean(m && typeof m === 'object' && m.id && m.status && m.status !== 'ACTIVE');
}

/**
 * The team's latest answer to the user, for the mission card: the newest seat-to-user message
 * (not a report), or null when there is none or a newer user message is still unanswered.
 * Shape: { seatId, actorName, text, ts }.
 */
export function deriveLatestReply(teamData) {
  const all = Array.isArray(teamData?.messages) ? teamData.messages : [];
  const mission = teamData?.mission && typeof teamData.mission === 'object' && teamData.mission.id ? teamData.mission : null;
  // With a mission record only its own messages count, and a follow-up chat inside it does not
  // erase the previous answer.
  const messages = mission ? all.filter((m) => m?.mission_id === mission.id) : all;
  let reply = null;
  if (mission?.result_message_id) {
    reply = messages.find((m) => m?.id === mission.result_message_id && isSeatReplyToUser(m)) || null;
  }
  let lastUserMs = -Infinity;
  if (!reply) {
    for (const m of messages) {
      if (!m) continue;
      if (m.sender_type === 'USER') {
        // Only a CHAT message (missing type = CHAT) awaits a reply; an ANSWER does not hide one.
        if (!m.message_type || m.message_type === 'CHAT') lastUserMs = Math.max(lastUserMs, tsMs(m.created_at));
      } else if (isSeatReplyToUser(m) && (!reply || tsMs(m.created_at) > tsMs(reply.created_at))) {
        reply = m;
      }
    }
  }
  if (!reply || (!mission && lastUserMs > tsMs(reply.created_at))) return null;
  const seat = (teamData.team?.seats || []).find((s) => s.id === reply.sender_seat_id);
  return {
    seatId: reply.sender_seat_id || '',
    actorName: seat?.name || '',
    text: replyText(reply.content),
    ts: reply.created_at || '',
  };
}

/**
 * Builds the Activity feed for one team/project state.
 * Entry shape: { kind, ts, actorName, text, refId } (+ `count` for 'dispatch', + `seatId` for
 * 'user' and 'reply': the seat whose conversation the entry belongs to).
 * Kinds: 'dispatch' | 'report' | 'reply' | 'user' | 'spawn' | 'escalation'. Newest first, at most `limit`.
 */
export function deriveActivityFeed(teamData, { limit = DEFAULT_FEED_LIMIT } = {}) {
  if (!teamData) return [];
  const seats = teamData.team?.seats || [];
  const seatsById = new Map(seats.map((s) => [s.id, s]));
  const nameOf = (id) => seatsById.get(id)?.name || '';
  const messages = Array.isArray(teamData.messages) ? teamData.messages : [];
  const entries = [];

  // Sub-agent hand-off messages give the spawn time (seats have no created_at yet).
  const spawnTsBySeat = new Map();
  const dispatchBySender = new Map();

  for (const m of messages) {
    if (!m) continue;
    if (m.sender_type === 'SYSTEM') {
      // A system notice (for example a mission limit) is neither a user nor a seat message.
      if (m.message_type === 'NOTICE' || m.recipient_type === 'USER') {
        entries.push({
          kind: 'notice',
          ts: m.created_at || '',
          actorName: '',
          text: excerpt(m.content),
          refId: m.id || '',
        });
      }
      continue;
    }
    if (m.sender_type === 'USER' && m.message_type === 'ANSWER') {
      const text = String(m.content || '').trim();
      const qm = text.match(/^(?:👤️?)?\s*(?:\*\*)?User Answer \((q-[^)\s]+)\)(?:\s*→[^:]*)?:(?:\*\*)?\s*/u);
      const asker = qm ? (teamData.questions || []).find((q) => q?.id === qm[1])?.from_seat_id : '';
      const seatId = asker || m.recipient_seat_id || '';
      entries.push({
        kind: 'answer',
        ts: m.created_at || '',
        actorName: '',
        // `name` slot of the sentence = the asking seat; `text` = the answer without its prefix.
        name: nameOf(seatId),
        text: excerpt(qm ? text.slice(qm[0].length) : text),
        refId: m.id || '',
        seatId,
      });
      continue;
    }
    if (m.sender_type === 'USER') {
      entries.push({
        kind: 'user',
        ts: m.created_at || '',
        actorName: '',
        text: excerpt(m.content),
        refId: m.id || '',
        seatId: m.recipient_seat_id || '',
      });
      continue;
    }
    if (isSeatReplyToUser(m)) {
      entries.push({
        kind: 'reply',
        ts: m.created_at || '',
        actorName: nameOf(m.sender_seat_id),
        text: excerpt(m.content),
        refId: m.id || '',
        seatId: m.sender_seat_id || '',
      });
      continue;
    }
    if (m.message_type === 'REPORT') {
      entries.push({
        kind: 'report',
        ts: m.created_at || '',
        actorName: nameOf(m.sender_seat_id),
        text: excerpt(m.content),
        refId: m.id || '',
      });
      continue;
    }
    if (m.message_type === 'TASK_ASSIGN') {
      if (parseMeta(m).is_ephemeral) {
        if (m.recipient_seat_id && !spawnTsBySeat.has(m.recipient_seat_id)) {
          spawnTsBySeat.set(m.recipient_seat_id, m.created_at || '');
        }
        continue;
      }
      const key = m.sender_seat_id || '';
      if (!dispatchBySender.has(key)) dispatchBySender.set(key, []);
      dispatchBySender.get(key).push(m);
    }
  }

  // Chain each sender's TASK_ASSIGN messages while consecutive gaps stay within the window.
  for (const [senderId, list] of dispatchBySender) {
    list.sort((a, b) => tsMs(a.created_at) - tsMs(b.created_at));
    let group = null;
    for (const m of list) {
      const ms = tsMs(m.created_at);
      if (group && ms - group.lastMs <= ACTIVITY_GROUP_WINDOW_MS) {
        group.count += 1;
        group.lastMs = ms;
        group.entry.ts = m.created_at || group.entry.ts;
        group.entry.refId = m.id || group.entry.refId;
        group.entry.count = group.count;
        continue;
      }
      group = {
        count: 1,
        lastMs: ms,
        entry: {
          kind: 'dispatch',
          ts: m.created_at || '',
          actorName: nameOf(senderId),
          text: '',
          refId: m.id || '',
          count: 1,
        },
      };
      entries.push(group.entry);
    }
  }

  for (const s of seats) {
    if (!s?.is_ephemeral) continue;
    entries.push({
      kind: 'spawn',
      ts: spawnTsBySeat.get(s.id) || s.created_at || s.updated_at || '',
      actorName: nameOf(s.parent_seat_id),
      text: s.name || '',
      refId: s.id || '',
    });
  }

  for (const q of teamData.questions || []) {
    if (q?.status !== 'ESCALATED_TO_USER') continue;
    entries.push({
      kind: 'escalation',
      ts: q.created_at || '',
      actorName: nameOf(q.from_seat_id),
      text: excerpt(q.question_text),
      refId: q.id || '',
    });
  }

  entries.sort(byNewest);
  const max = Math.max(0, Number.isFinite(limit) ? limit : DEFAULT_FEED_LIMIT);
  return entries.slice(0, max);
}

/**
 * Every question escalated to the user across all saved projects, newest first.
 * Item shape: { question, projectId, projectName, teamId, teamName, fromName, ts }.
 */
export function deriveGlobalInbox(savedProjects, teams) {
  const teamsById = new Map((teams || []).map((tm) => [tm.id, tm]));
  const seen = new Set();
  const items = [];
  for (const p of savedProjects || []) {
    if (!p) continue;
    const team = teamsById.get(p.team_id) || null;
    const seatPool = [...(p.seats || []), ...(team?.seats || [])];
    for (const q of p.questions || []) {
      if (q?.status !== 'ESCALATED_TO_USER' || seen.has(q.id)) continue;
      seen.add(q.id);
      items.push({
        question: q,
        projectId: p.id || '',
        projectName: p.name || '',
        teamId: p.team_id || '',
        teamName: team?.name || p.team?.name || '',
        fromName: seatPool.find((s) => s.id === q.from_seat_id)?.name || '',
        seats: team?.seats?.length ? team.seats : p.seats || [],
        ts: q.created_at || '',
      });
    }
  }
  return items.sort(byNewest);
}

// Session-only activity for the matrix (project saved, team assigned). Never persisted.
const sessionActivity = [];

/** Records an in-memory activity entry ({ kind, actorName, text?, refId?, ts? }) and returns it. */
export function pushSessionActivity(entry) {
  const normalized = {
    kind: String(entry?.kind || 'info'),
    ts: entry?.ts || new Date().toISOString(),
    actorName: String(entry?.actorName || ''),
    text: String(entry?.text || ''),
    refId: String(entry?.refId || ''),
  };
  sessionActivity.unshift(normalized);
  if (sessionActivity.length > DEFAULT_FEED_LIMIT) sessionActivity.length = DEFAULT_FEED_LIMIT;
  return normalized;
}

/** Session activity entries, newest first (copy). */
export function getSessionActivity() {
  return [...sessionActivity].sort(byNewest);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const CHECK_SVG =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"></path></svg>';

function setCountPill(el, n) {
  if (!el) return;
  el.textContent = String(n);
  el.classList.remove('rig-pill', 'rig-pill-warn', 'font-mono');
  el.classList.add('rig-inbox-count');
  el.classList.toggle('rig-inbox-count--active', n > 0);
  el.setAttribute('aria-label', fillPlain(tf('inbox_count_aria', '{count} pending'), { count: n }));
}

/**
 * Who asks and how the question reached the user (pure). Both `direct_to_user` and the asker's
 * ephemeral flag may be missing on old rows. routeKey '' = nothing to add (the lead asks).
 * @returns {{ askerName:string, routeKey:string, routeName:string }}
 */
export function describeQuestionRoute(question, seats) {
  const list = Array.isArray(seats) ? seats : [];
  const asker = list.find((s) => s?.id === question?.from_seat_id) || null;
  const askerName = asker?.name || '';
  if (asker?.is_ephemeral) {
    const parent = list.find((s) => s?.id === asker.parent_seat_id);
    return { askerName, routeKey: 'inbox_route_subagent', routeName: parent?.name || '' };
  }
  if (question?.direct_to_user && question.direct_to_user !== '0') {
    return { askerName, routeKey: 'inbox_route_direct', routeName: '' };
  }
  const persistent = list.filter((s) => s && !s.is_ephemeral);
  const lead = persistent.find((s) => s.is_lead) || persistent[0] || null;
  if (asker && lead && asker.id !== lead.id) {
    return { askerName, routeKey: 'inbox_route_via_lead', routeName: lead?.name || '' };
  }
  return { askerName, routeKey: '', routeName: '' };
}

/** One "Needs you" card as HTML (pure). `item` = { question, fromName, projectName?, seats? }. */
export function inboxQuestionCardHtml(item, idPrefix = 'ansInput-', showProject = false) {
  const q = item.question;
  const route = describeQuestionRoute(q, item.seats);
  const routeLine = route.routeKey
    ? `<p class="rig-question-route">${escapeHtml(
        fillPlain(tf(route.routeKey, route.routeKey), { name: route.routeName || tf('inbox_unknown_agent', 'Agent') })
      )}</p>`
    : '';
  const qid = escapeHtml(q.id);
  const inputId = `${idPrefix}${qid}`;
  const from = item.fromName || tf('inbox_unknown_agent', 'Agent');
  const ago = formatAgo(q.created_at);
  const options = questionOptions(q)
    .map(
      (opt, i) =>
        `<button type="button" class="rig-question-btn${
          i === 0 ? ' rig-question-btn--primary' : ''
        }" data-action="option" data-opt="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`
    )
    .join('');
  const projectTag =
    showProject && item.projectName
      ? `<span class="rig-question-project">${escapeHtml(item.projectName)}</span>`
      : '';

  return `
    <article class="rig-question-card" data-qid="${qid}" aria-label="${escapeHtml(
      tf('legend_question', 'Question')
    )}: ${escapeHtml(from)}">
      <div class="rig-question-meta">
        <span class="rig-question-tag">${escapeHtml(tf('legend_question', 'Question'))}</span>
        <span class="rig-question-origin"><span class="rig-question-from">${escapeHtml(from)}</span>${
          ago ? ` · <time datetime="${escapeHtml(q.created_at)}">${escapeHtml(ago)}</time>` : ''
        }</span>
        ${projectTag}
      </div>
      ${routeLine}
      <div class="rig-question-text rig-md">${renderSafeMarkdown(q.question_text)}</div>
      ${
        q.context_text
          ? `<div class="rig-question-context rig-md">${renderSafeMarkdown(q.context_text)}</div>`
          : ''
      }
      <div class="rig-question-actions">
        ${options}
        <button type="button" class="rig-question-btn" data-action="reply" aria-controls="${inputId}">${escapeHtml(
          tf('btn_answer', 'Reply')
        )}</button>
      </div>
      <div class="rig-question-reply">
        <input type="text" id="${inputId}" class="rig-input rig-question-input" autocomplete="off"
          aria-label="${escapeHtml(tf('inbox_answer_label', 'Your answer'))}"
          placeholder="${escapeHtml(tf('answer_ph', 'Write your reply...'))}" />
        <button type="button" class="rig-question-btn rig-question-btn--primary" data-action="send">${escapeHtml(
          tf('btn_send_answer', 'Send')
        )}</button>
      </div>
      <p class="rig-question-error hidden" role="alert">${escapeHtml(
        tf('inbox_answer_required', 'Type an answer first.')
      )}</p>
    </article>`;
}

function emptyCardHtml(descKey, descFallback) {
  return `
    <div class="rig-inbox-empty">
      ${CHECK_SVG}
      <span class="rig-inbox-empty-title">${escapeHtml(tf('inbox_empty_title', 'No pending escalations'))}</span>
      <span class="rig-inbox-empty-desc">${escapeHtml(tf(descKey, descFallback))}</span>
    </div>`;
}

// Typed answers by question id (M3): written on input, put back on every render, dropped only when
// the answer was accepted, so a failed submit (the card is rolled back and re-rendered) keeps them.
const answerDrafts = new Map();

export function setAnswerDraft(qid, text) {
  if (!qid) return;
  if (text) answerDrafts.set(qid, String(text));
  else answerDrafts.delete(qid);
}

export function getAnswerDraft(qid) {
  return answerDrafts.get(qid) || '';
}

/** Sends one answer; the draft is cleared only when `onSubmitAnswer` reports it accepted (true). */
export async function submitAnswerKeepingDraft(qid, text, onSubmitAnswer) {
  let accepted = false;
  try {
    accepted = (await onSubmitAnswer(qid, text)) === true;
  } catch {
    accepted = false;
  }
  if (accepted) answerDrafts.delete(qid);
  return accepted;
}

function bindCard(card, inputSelectorPrefix, onSubmitAnswer) {
  const qid = card.dataset.qid;
  const input = card.querySelector(`input[id^="${inputSelectorPrefix}"]`);
  const errorEl = card.querySelector('.rig-question-error');
  const buttons = () => card.querySelectorAll('button');

  const submit = (answer) => {
    const text = String(answer || '').trim();
    if (!text) {
      input?.setAttribute('aria-invalid', 'true');
      errorEl?.classList.remove('hidden');
      input?.focus();
      return;
    }
    input?.removeAttribute('aria-invalid');
    errorEl?.classList.add('hidden');
    if (typeof onSubmitAnswer !== 'function') return;
    buttons().forEach((b) => (b.disabled = true));
    if (input) input.disabled = true;
    submitAnswerKeepingDraft(qid, text, onSubmitAnswer)
      .finally(() => {
        if (!card.isConnected) return;
        buttons().forEach((b) => (b.disabled = false));
        if (input) input.disabled = false;
      });
  };

  card.querySelectorAll('[data-action="option"]').forEach((btn) => {
    btn.addEventListener('click', () => submit(btn.dataset.opt));
  });
  card.querySelector('[data-action="reply"]')?.addEventListener('click', () => input?.focus());
  card.querySelector('[data-action="send"]')?.addEventListener('click', () => submit(input?.value));
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit(input.value);
    }
  });
  input?.addEventListener('input', () => {
    setAnswerDraft(qid, input.value);
    if (input.value.trim()) {
      input.removeAttribute('aria-invalid');
      errorEl?.classList.add('hidden');
    }
  });
}

/**
 * Renders question cards into `list`. Typed drafts and input focus survive re-renders.
 * When `emptyEl` is given it is toggled; otherwise an empty card is rendered into `list`.
 */
function renderQuestionCards(list, items, { idPrefix, showProject, emptyEl, emptyDesc, onSubmitAnswer }) {
  if (!list) return;
  const drafts = new Map();
  let focusedId = null;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  list.querySelectorAll(`input[id^="${idPrefix}"]`).forEach((inp) => {
    if (inp.value) drafts.set(inp.id, inp.value);
    if (inp === active) focusedId = inp.id;
  });

  if (items.length === 0) {
    if (emptyEl) {
      list.innerHTML = '';
      list.classList.add('hidden');
      emptyEl.classList.remove('hidden');
    } else {
      list.classList.remove('hidden');
      list.innerHTML = emptyCardHtml(emptyDesc[0], emptyDesc[1]);
    }
    return;
  }
  emptyEl?.classList.add('hidden');
  list.classList.remove('hidden');
  list.innerHTML = items.map((item) => inboxQuestionCardHtml(item, idPrefix, showProject)).join('');

  list.querySelectorAll('.rig-question-card').forEach((card) => bindCard(card, idPrefix, onSubmitAnswer));
  list.querySelectorAll(`input[id^="${idPrefix}"]`).forEach((inp) => {
    const saved = getAnswerDraft(inp.closest?.('.rig-question-card')?.dataset.qid);
    if (saved) inp.value = saved;
    else if (drafts.has(inp.id)) inp.value = drafts.get(inp.id);
    if (inp.id === focusedId) inp.focus();
  });
}

function activitySentenceHtml(e) {
  const b = (v) => `<b>${escapeHtml(v)}</b>`;
  const byUser = e.kind === 'user' || e.kind === 'answer';
  const actor = byUser ? tf('activity_you', 'You') : e.actorName || tf('inbox_unknown_agent', 'Agent');
  const name = e.kind === 'answer' ? e.name || tf('inbox_unknown_agent', 'Agent') : e.text;
  const vars = { actor: b(actor), name: b(name), text: escapeHtml(e.text), count: escapeHtml(e.count ?? '') };
  switch (e.kind) {
    case 'dispatch':
      return e.count > 1
        ? fillHtml(tf('activity_dispatched', '{actor} dispatched {count} tasks'), vars)
        : fillHtml(tf('activity_dispatched_one', '{actor} dispatched a task'), vars);
    case 'report':
      return fillHtml(tf('activity_reported', '{actor} reported: {text}'), vars);
    case 'reply':
      return fillHtml(tf('activity_replied', '{actor} replied: {text}'), vars);
    case 'user':
      return fillHtml(tf('activity_user_said', '{actor}: {text}'), vars);
    case 'notice':
      return escapeHtml(e.text);
    case 'answer':
      return fillHtml(tf('activity_answered', '{actor} answered {name}: {text}'), vars);
    case 'spawn':
      return fillHtml(tf('activity_spawned', '{actor} spawned sub-agent {name}'), vars);
    case 'escalation':
      return fillHtml(tf('activity_escalated', '{actor} asked you: {text}'), vars);
    case 'project_saved':
      return fillHtml(tf('activity_project_saved', '{actor} saved'), vars);
    case 'team_assigned':
      return fillHtml(tf('activity_team_assigned', '{actor} assigned to {text}'), vars);
    default:
      return `${vars.actor} ${vars.text}`;
  }
}

const KNOWN_KINDS = new Set([
  'dispatch',
  'report',
  'reply',
  'user',
  'answer',
  'notice',
  'spawn',
  'escalation',
  'project_saved',
  'team_assigned',
]);

/** Activity list items as HTML (pure; every untrusted value is escaped). */
export function activityFeedHtml(entries, { relative = false } = {}) {
  if (!entries || entries.length === 0) {
    return `<li class="rig-activity-empty">${escapeHtml(tf('activity_empty', 'No activity yet.'))}</li>`;
  }
  return entries
    .map((e) => {
      const kind = KNOWN_KINDS.has(e.kind) ? e.kind : 'other';
      const when = relative ? formatAgo(e.ts) : formatTsClock(e.ts);
      const inner = `
            <span class="rig-activity-text">${activitySentenceHtml(e)}</span>
            ${when ? `<time class="rig-activity-time" datetime="${escapeHtml(e.ts)}">${escapeHtml(when)}</time>` : ''}`;
      // An entry that belongs to a conversation opens it; a <button> may hold only phrasing content.
      const body = e.seatId
        ? `<button type="button" class="rig-activity-body rig-activity-open" data-activity-seat="${escapeHtml(
            e.seatId
          )}">${inner}
          </button>`
        : `<div class="rig-activity-body">${inner}
          </div>`;
      return `
        <li class="rig-activity-item rig-activity-item--${kind}">
          <span class="rig-activity-dot" aria-hidden="true"></span>
          ${body}
        </li>`;
    })
    .join('');
}

function renderFeed(el, entries, opts) {
  if (el) el.innerHTML = activityFeedHtml(entries, opts);
}

// One delegated listener per feed element. inbox.js stays free of composer/layout imports (it is
// loaded by Node tests), so the chat is opened through an event that bindComposer() handles.
const boundFeeds = new WeakSet();

function bindFeedOpen(el) {
  if (!el || boundFeeds.has(el) || typeof el.addEventListener !== 'function') return;
  boundFeeds.add(el);
  el.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-activity-seat]');
    const seatId = btn?.getAttribute?.('data-activity-seat');
    if (!seatId) return;
    document.dispatchEvent(new CustomEvent('rig:open-chat', { detail: { seatId } }));
  });
}

/** Fills the mission card's "Latest reply" button; hidden when the team owes no answer. */
export function renderMissionReply() {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('missionReply');
  if (!el) return;
  const reply = deriveLatestReply(state.teamData);
  if (!reply) {
    el.classList.add('hidden');
    el.innerHTML = '';
    el.removeAttribute('data-seat-id');
    el.removeAttribute('aria-label');
    el.removeAttribute('aria-describedby');
    return;
  }
  const name = reply.actorName || tf('inbox_unknown_agent', 'Agent');
  const clock = formatTsClock(reply.ts);
  const head = [`<b>${escapeHtml(name)}</b>`, clock ? escapeHtml(clock) : '', escapeHtml(missionEnded(state.teamData) ? tf('mission_result_label', 'Result') : tf('mission_reply_label', 'Latest reply'))]
    .filter(Boolean)
    .join(' · ');
  el.innerHTML = `<span class="rig-mission-reply-head">${head}</span><span id="missionReplyText" class="rig-mission-reply-text">${escapeHtml(
    reply.text
  )}</span>`;
  el.setAttribute('data-seat-id', reply.seatId);
  // The label names the action; the reply itself stays readable as the description.
  el.setAttribute('aria-describedby', 'missionReplyText');
  el.setAttribute(
    'aria-label',
    fillPlain(tf('mission_reply_open', 'Open the conversation with {name}'), { name })
  );
  el.classList.remove('hidden');
}

/** Workspace right column: questions escalated in the active project + its activity feed. */
export function renderWorkspaceInbox({ onSubmitAnswer } = {}) {
  if (typeof document === 'undefined') return;
  const teamData = state.teamData;
  const seats = teamData?.team?.seats || [];
  const items = (teamData?.questions || [])
    .filter((q) => q?.status === 'ESCALATED_TO_USER')
    .map((q) => ({
      question: q,
      fromName: seats.find((s) => s.id === q.from_seat_id)?.name || '',
      seats,
      ts: q.created_at || '',
    }))
    .sort(byNewest);

  setCountPill(document.getElementById('escalatedCountBadge'), items.length);
  renderQuestionCards(document.getElementById('escalatedList'), items, {
    idPrefix: 'ansInput-',
    showProject: false,
    emptyEl: document.getElementById('inboxEmpty'),
    onSubmitAnswer,
  });
  const feedEl = document.getElementById('activityFeed');
  renderFeed(feedEl, deriveActivityFeed(teamData), { relative: false });
  bindFeedOpen(feedEl);
  // New messages repaint only the inbox part, so the mission card's reply is refreshed here too.
  renderMissionReply();
}

/** Matrix right column: escalations from every project + session activity. */
export function renderMatrixInbox({ onSubmitAnswer } = {}) {
  if (typeof document === 'undefined') return;
  const items = deriveGlobalInbox(state.savedProjects, state.teams);
  setCountPill(document.getElementById('matrixInboxCount'), items.length);
  renderQuestionCards(document.getElementById('matrixInboxList'), items, {
    idPrefix: 'matrixInboxAns-',
    showProject: true,
    emptyEl: null,
    emptyDesc: ['matrix_inbox_empty_desc', 'Questions and review requests from every project land here.'],
    onSubmitAnswer,
  });
  renderFeed(document.getElementById('matrixActivityFeed'), getSessionActivity(), { relative: true });
}
