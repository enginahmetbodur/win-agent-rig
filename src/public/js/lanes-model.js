// Pure timeline model for the workspace mission card and the agent lanes view.
// No DOM, no state.js, no i18n: callers translate kinds / statuses themselves.
// Input is the `GET /api/teams/:id/state` payload (state.teamData).

const MINUTE = 60_000;
const MIN_SPAN_MS = 10 * MINUTE;
const TICK_STEPS_MIN = [1, 2, 5, 10, 15, 30, 60];
const MAX_TICKS = 7;
const DISPATCH_GAP_MS = 60_000;
const MIN_BAR_PCT = 2;
const MIN_DISPATCH_PCT = 3;
const MIN_REPORT_PCT = 4;
const REPORT_MIN_MS = 2 * MINUTE;
const REVIEW_PCT = 8;

const OPEN_TASK = new Set(['PENDING', 'IN_PROGRESS', 'BLOCKED_MANAGER']);
const CLOSED_TASK = new Set(['COMPLETED', 'CANCELLED']);
const OPEN_QUESTION = new Set(['PENDING_MANAGER', 'ESCALATED_TO_USER']);

// Timestamps are ISO strings; '' / null / garbage mean "missing". A SQLite-style
// "YYYY-MM-DD HH:MM:SS" without a zone is read as UTC.
export function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = `${s.replace(' ', 'T')}Z`;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function firstMs(...values) {
  for (const v of values) {
    const ms = toMs(v);
    if (ms !== null) return ms;
  }
  return null;
}

function isClosedSeat(seat) {
  return Boolean(seat?.closed_at) || seat?.status === 'CLOSED';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatClock(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Smallest step from {1, 2, 5, 10, 15, 30, 60} min giving at most 7 ticks
// (floor(span / step) + 1); longer spans use whole hours.
export function chooseTickStep(spanMs) {
  const span = Math.max(Number(spanMs) || 0, MINUTE);
  for (const m of TICK_STEPS_MIN) {
    const step = m * MINUTE;
    if (Math.floor(span / step) + 1 <= MAX_TICKS) return step;
  }
  const hour = 60 * MINUTE;
  let hours = Math.ceil(span / (MAX_TICKS - 1) / hour);
  while (Math.floor(span / (hours * hour)) + 1 > MAX_TICKS) hours += 1;
  return hours * hour;
}

// The mission record from the server, or null (old server / no mission yet).
function missionRecord(teamData) {
  const m = teamData?.mission;
  return m && typeof m === 'object' && m.id ? m : null;
}

function normalize(teamData) {
  const team = teamData?.team || null;
  return {
    team,
    mission: missionRecord(teamData),
    seats: Array.isArray(team?.seats) ? team.seats : [],
    tasks: Array.isArray(teamData?.tasks) ? teamData.tasks : [],
    questions: Array.isArray(teamData?.questions) ? teamData.questions : [],
    messages: Array.isArray(teamData?.messages) ? teamData.messages : [],
    logs: Array.isArray(teamData?.activity_logs) ? teamData.activity_logs : [],
  };
}

// Latest USER chat message by created_at (input order is not trusted). The mission starts with a
// CHAT message (a missing type counts as CHAT); the user's ANSWER to a question never starts one.
function latestUserMessage(messages) {
  let best = null;
  let bestMs = -Infinity;
  for (const m of messages) {
    if (m?.sender_type !== 'USER') continue;
    if (m.message_type && m.message_type !== 'CHAT') continue;
    const ms = toMs(m.created_at);
    if (ms === null) continue;
    if (ms >= bestMs) {
      best = m;
      bestMs = ms;
    }
  }
  return best ? { message: best, ms: bestMs } : null;
}

function taskStartMs(task) {
  return firstMs(task.started_at, task.created_at);
}

function taskEndMs(task, nowMs) {
  if (CLOSED_TASK.has(task.status)) return firstMs(task.completed_at, task.updated_at, task.created_at);
  return nowMs;
}

function hasOpenWork({ seats, tasks, questions }) {
  return (
    seats.some((s) => s.status === 'RUNNING' && !(s.is_ephemeral && isClosedSeat(s))) ||
    tasks.some((tk) => OPEN_TASK.has(tk.status)) ||
    questions.some((q) => OPEN_QUESTION.has(q.status))
  );
}

function lastEventMs({ tasks, questions, messages, logs }) {
  let last = null;
  const take = (v) => {
    const ms = toMs(v);
    if (ms !== null && (last === null || ms > last)) last = ms;
  };
  for (const m of messages) take(m.created_at);
  for (const l of logs) take(l.created_at);
  for (const tk of tasks) {
    take(tk.created_at);
    take(tk.updated_at);
    take(tk.completed_at);
  }
  for (const q of questions) {
    take(q.created_at);
    take(q.answered_at);
  }
  return last;
}

function earliestEventMs({ tasks, questions, messages, logs }) {
  let first = null;
  const take = (v) => {
    const ms = toMs(v);
    if (ms !== null && (first === null || ms < first)) first = ms;
  };
  for (const m of messages) take(m.created_at);
  for (const l of logs) take(l.created_at);
  for (const tk of tasks) take(tk.created_at);
  for (const q of questions) take(q.created_at);
  return first;
}

function computeWindow(data, nowMs) {
  const missionStart = data.mission ? toMs(data.mission.started_at) : null;
  const latest = missionStart !== null ? { ms: missionStart } : latestUserMessage(data.messages);
  const m0 = latest ? latest.ms : earliestEventMs(data);
  const live = hasOpenWork(data);
  let t0;
  let t1;
  if (m0 === null) {
    t1 = nowMs;
    t0 = nowMs - MIN_SPAN_MS;
  } else {
    t0 = m0 - MINUTE;
    if (live) {
      t1 = nowMs;
    } else {
      const last = lastEventMs(data);
      t1 = (last !== null ? last : m0) + MINUTE;
    }
    if (t1 - t0 < MIN_SPAN_MS) t1 = t0 + MIN_SPAN_MS;
  }
  return { m0, t0, t1, live, latest };
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

// Clamp [startMs, endMs] to the window and turn it into percentages with a minimum
// width; returns null when the interval lies entirely outside the window.
function place(startMs, endMs, t0, t1, minPct = MIN_BAR_PCT) {
  if (startMs === null) return null;
  const end = endMs === null || endMs < startMs ? startMs : endMs;
  if (end < t0 || startMs > t1) return null;
  const span = t1 - t0;
  const s = Math.max(startMs, t0);
  const e = Math.min(end, t1);
  const width = Math.min(100, Math.max(minPct, ((e - s) / span) * 100));
  const left = Math.max(0, Math.min(((s - t0) / span) * 100, 100 - width));
  return { leftPct: round(left), widthPct: round(width) };
}

function makeBar(kind, label, startMs, endMs, win, extra = {}) {
  const { minPct = MIN_BAR_PCT, refId = '', strong = false } = extra;
  const geo = place(startMs, endMs, win.t0, win.t1, minPct);
  if (!geo) return null;
  return { kind, label: label || '', startMs, endMs, ...geo, refId, strong: Boolean(strong) };
}

function reviewBar(task, win) {
  const width = REVIEW_PCT;
  const span = win.t1 - win.t0;
  return {
    kind: 'review',
    label: task.title || '',
    startMs: win.t1 - (span * width) / 100,
    endMs: win.t1,
    leftPct: 100 - width,
    widthPct: width,
    refId: task.id || '',
    strong: false,
  };
}

// Chain lead TASK_ASSIGN messages that are at most 60 s apart into groups.
function dispatchGroups(leadId, messages, fromMs) {
  const times = messages
    .filter((m) => m?.message_type === 'TASK_ASSIGN' && m.sender_seat_id === leadId)
    .map((m) => toMs(m.created_at))
    .filter((ms) => ms !== null && (fromMs === null || ms >= fromMs))
    .sort((a, b) => a - b);
  const groups = [];
  for (const ms of times) {
    const g = groups[groups.length - 1];
    if (g && ms - g.endMs <= DISPATCH_GAP_MS) {
      g.endMs = ms;
      g.count += 1;
    } else {
      groups.push({ startMs: ms, endMs: ms, count: 1 });
    }
  }
  return groups;
}

function seatBars(seat, data, win, nowMs, isSubagent) {
  const bars = [];
  const push = (bar) => {
    if (bar) bars.push(bar);
  };

  const ownTasks = data.tasks.filter((tk) => tk.assigned_seat_id === seat.id);
  for (const tk of ownTasks) {
    if (tk.status === 'PENDING' && !isSubagent) {
      bars.push(reviewBar(tk, win));
      continue;
    }
    push(
      makeBar(isSubagent ? 'subagent' : 'task', tk.title, taskStartMs(tk), taskEndMs(tk, nowMs), win, {
        refId: tk.id || '',
      })
    );
  }

  if (isSubagent && ownTasks.length === 0) {
    let firstLog = null;
    for (const l of data.logs) {
      if (l.seat_id !== seat.id) continue;
      const ms = toMs(l.created_at);
      if (ms !== null && (firstLog === null || ms < firstLog)) firstLog = ms;
    }
    const start = firstMs(seat.created_at) ?? firstLog ?? firstMs(seat.updated_at);
    push(makeBar('subagent', seat.current_action || '', start, nowMs, win, { refId: seat.id }));
  }

  for (const m of data.messages) {
    if (m?.message_type !== 'REPORT' || m.sender_seat_id !== seat.id) continue;
    const ms = toMs(m.created_at);
    push(makeBar('report', '', ms, ms === null ? null : ms + REPORT_MIN_MS, win, { minPct: MIN_REPORT_PCT, refId: m.id || '' }));
  }

  for (const q of data.questions) {
    if (q.from_seat_id !== seat.id) continue;
    const open = OPEN_QUESTION.has(q.status);
    const end = open ? nowMs : firstMs(q.answered_at) ?? toMs(q.created_at);
    push(
      makeBar('question', '', toMs(q.created_at), end, win, {
        refId: q.id || '',
        strong: q.status === 'ESCALATED_TO_USER',
      })
    );
  }
  return bars;
}

function leadBars(lead, data, win, nowMs) {
  const bars = [];
  let connector = null;
  if (win.m0 === null) return { bars, connector };
  const groups = dispatchGroups(lead.id, data.messages, win.m0);

  let planEnd;
  if (groups.length) planEnd = groups[0].startMs;
  else if (lead.status === 'RUNNING') planEnd = nowMs;
  else {
    planEnd = win.m0;
    for (const l of data.logs) {
      if (l.seat_id !== lead.id) continue;
      const ms = toMs(l.created_at);
      if (ms !== null && ms > planEnd) planEnd = ms;
    }
  }
  const plan = makeBar('plan', '', win.m0, planEnd, win);
  if (plan) bars.push(plan);

  let lastRight = plan ? plan.leftPct + plan.widthPct : 0;
  for (const g of groups) {
    const bar = makeBar('dispatch', `${g.count}×`, g.startMs, g.endMs, win, { minPct: MIN_DISPATCH_PCT });
    if (bar) {
      bars.push(bar);
      lastRight = Math.max(lastRight, bar.leftPct + bar.widthPct);
    }
  }

  if (data.tasks.some((tk) => OPEN_TASK.has(tk.status)) && lastRight < 100) {
    connector = { leftPct: round(lastRight), widthPct: round(100 - lastRight) };
  }
  return { bars, connector };
}

function buildTicks(t0, t1) {
  const step = chooseTickStep(t1 - t0);
  const ticks = [];
  for (let ms = Math.ceil(t0 / step) * step; ms <= t1; ms += step) {
    ticks.push({ ms, label: formatClock(ms), leftPct: round(((ms - t0) / (t1 - t0)) * 100) });
  }
  return ticks;
}

/**
 * @returns {{ t0:number, t1:number, m0:number|null, live:boolean,
 *   ticks: {ms:number,label:string,leftPct:number}[],
 *   rows: { seatId:string, name:string, cli:string, status:string, tone:'lead'|'waiting'|'subagent'|'neutral',
 *     isLead:boolean, isSubagent:boolean, isWaiting:boolean, parentSeatId:string,
 *     bars: {kind:string,label:string,startMs:number,endMs:number,leftPct:number,widthPct:number,refId:string,strong:boolean}[],
 *     connector: {leftPct:number,widthPct:number}|null }[] }}
 */
export function buildLaneModel(teamData, { nowMs = Date.now() } = {}) {
  const data = normalize(teamData);
  const win = computeWindow(data, nowMs);
  const persistent = data.seats.filter((s) => !s.is_ephemeral);
  const lead = persistent.find((s) => s.is_lead) || persistent[0] || null;
  const ordered = lead ? [lead, ...persistent.filter((s) => s.id !== lead.id)] : [];
  const openEphemeral = data.seats.filter((s) => s.is_ephemeral && !isClosedSeat(s));

  const rows = [];
  const placed = new Set();
  const emit = (seat, isSubagent) => {
    if (placed.has(seat.id)) return;
    placed.add(seat.id);
    const isLead = Boolean(lead && seat.id === lead.id);
    const bars = seatBars(seat, data, win, nowMs, isSubagent);
    let connector = null;
    if (isLead) {
      const lb = leadBars(seat, data, win, nowMs);
      bars.push(...lb.bars);
      connector = lb.connector;
    }
    bars.sort((a, b) => a.startMs - b.startMs);
    const isWaiting =
      seat.status === 'WAITING_USER' ||
      data.questions.some((q) => q.from_seat_id === seat.id && q.status === 'ESCALATED_TO_USER');
    rows.push({
      seatId: seat.id,
      name: seat.name || seat.id,
      cli: seat.cli || '',
      status: seat.status || 'IDLE',
      tone: isWaiting ? 'waiting' : isSubagent ? 'subagent' : isLead ? 'lead' : 'neutral',
      isLead,
      isSubagent,
      isWaiting,
      parentSeatId: seat.parent_seat_id || '',
      bars,
      connector,
    });
    for (const child of openEphemeral) {
      if (child.parent_seat_id === seat.id) emit(child, true);
    }
  };
  for (const s of ordered) emit(s, false);
  for (const s of openEphemeral) emit(s, true); // orphans: parent missing or closed

  return { t0: win.t0, t1: win.t1, m0: win.m0, live: win.live, ticks: buildTicks(win.t0, win.t1), rows };
}

function stepState(status) {
  if (status === 'COMPLETED') return 'done';
  if (status === 'BLOCKED_MANAGER') return 'blocked';
  if (status === 'IN_PROGRESS') return 'active';
  if (status === 'CANCELLED') return 'cancelled';
  return 'queued';
}

// First non-empty line, markdown emphasis markers and leading heading / quote markers removed.
function missionTitleOf(content) {
  const line =
    String(content || '')
      .split(/\r?\n/)
      .map((l) =>
        l
          .replace(/^[ \t]*(?:#{1,6}|>+)[ \t]*/, '')
          .replace(/\*\*|__|`/g, '')
          .trim()
      )
      .find((l) => l) || '';
  return line.slice(0, 120);
}

/**
 * @returns {{ title:string, startedMs:number|null, elapsedMin:number, isLive:boolean, totalSteps:number,
 *   steps: {taskId:string,title:string,state:'done'|'blocked'|'active'|'queued'|'cancelled',ownerSeatId:string,ownerName:string}[] }}
 */
export function buildMissionSummary(teamData, nowMs = Date.now()) {
  const data = normalize(teamData);
  const mission = data.mission;
  const latest = mission ? null : latestUserMessage(data.messages);
  const win = computeWindow(data, nowMs);
  const missionStartMs = mission ? toMs(mission.started_at) : null;
  const startedMs = mission ? missionStartMs : latest ? latest.ms : null;
  const endedMs = mission ? toMs(mission.ended_at) : null;
  const title = mission
    ? missionTitleOf(mission.title)
    : latest
    ? missionTitleOf(latest.message.content)
    : '';
  const escalated = data.questions.filter((q) => q?.status === 'ESCALATED_TO_USER');
  const hasQuestionMissionIds = data.questions.some((q) => q?.mission_id);
  const waitingForUser =
    mission && hasQuestionMissionIds ? escalated.filter((q) => q.mission_id === mission.id).length : escalated.length;

  let elapsedMin = 0;
  if (startedMs !== null) {
    const endMs = endedMs !== null ? endedMs : win.live || mission ? nowMs : lastEventMs(data) ?? startedMs;
    elapsedMin = Math.max(0, Math.floor((Math.max(endMs, startedMs) - startedMs) / MINUTE));
  }

  const seatsById = new Map(data.seats.map((s) => [s.id, s]));
  const sorted = data.tasks
    .map((tk, i) => ({ tk, i, ms: toMs(tk.created_at) }))
    .sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0) || a.i - b.i)
    .map((x) => x.tk);
  const missionTasks = mission
    ? sorted.filter((tk) => tk.mission_id === mission.id)
    : startedMs === null
    ? sorted
    : sorted.filter((tk) => (toMs(tk.created_at) ?? 0) >= startedMs);

  // More than four: slide the window so the first unfinished task stays visible.
  const firstOpen = missionTasks.findIndex((tk) => !CLOSED_TASK.has(tk.status));
  const from =
    missionTasks.length <= 4
      ? 0
      : Math.max(0, Math.min(firstOpen === -1 ? missionTasks.length - 4 : firstOpen, missionTasks.length - 4));
  const steps = missionTasks.slice(from, from + 4).map((tk) => {
    const owner = seatsById.get(tk.assigned_seat_id);
    return {
      taskId: tk.id || '',
      title: tk.title || '',
      state: stepState(tk.status),
      ownerSeatId: tk.assigned_seat_id || '',
      ownerName: owner ? String(owner.name || owner.id).split('(')[0].trim() : tk.assigned_seat_id || '',
    };
  });

  return {
    title,
    startedMs,
    endedMs,
    status: mission ? mission.status || null : null,
    missionId: mission ? mission.id : '',
    usage: mission && mission.usage && typeof mission.usage === 'object' ? mission.usage : null,
    limitHit: mission && ['turns', 'minutes', 'cost'].includes(mission.limit_hit) ? mission.limit_hit : '',
    elapsedMin,
    isLive: win.live,
    waitingForUser,
    totalSteps: missionTasks.length,
    steps,
  };
}
