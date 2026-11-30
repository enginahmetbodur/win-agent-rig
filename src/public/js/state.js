import { t, getLocale } from './i18n.js';
import { icon } from './icons.js';

export const PROVIDER_IDS = ['agy', 'claude', 'codex', 'ollama', 'nvidia'];

export const DEFAULT_MODELS = {
  agy: 'gemini-4-neon-high',
  claude: 'claude-opus-5-5',
  codex: 'gpt-6.2-sol',
  ollama: 'llama3.1:8b',
  nvidia: 'meta/llama-3.1-70b-instruct',
};

export const PROVIDER_MODEL_SUGGESTIONS = {
  agy: [
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'gemini-pro-orchestrator-argon',
    'gemini-4-argon-high',
    'gemini-4-argon-medium',
    'gemini-4-argon-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'claude-opus-5-5-high',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-low',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-low',
    'gpt-oss-120b-medium',
  ],
  claude: [
    'claude-fable-5-2',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'opus',
    'sonnet',
    'haiku',
    'opusplan',
    'claude-sonnet-4-5',
    'claude-haiku-4-5',
  ],
  codex: [
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'o4-mini',
    'o3',
  ],
  ollama: ['llama3.1:8b', 'qwen2.5-coder:14b', 'deepseek-r1:14b', 'mistral'],
  nvidia: [
    'meta/llama-3.1-70b-instruct',
    'meta/llama-3.3-70b-instruct',
    'deepseek-ai/deepseek-r1',
    'qwen/qwen2.5-coder-32b-instruct',
  ],
};

export function getModelsForCli(cli, currentModel = '') {
  const providerCfg = state.config?.providers?.[cli] || {};
  const list = [
    providerCfg.default_model,
    ...(state.providerModels?.[cli] || []),
    ...(Array.isArray(providerCfg.models) ? providerCfg.models : []),
    ...(PROVIDER_MODEL_SUGGESTIONS[cli] || []),
    DEFAULT_MODELS[cli],
    currentModel,
  ];
  return [...new Set(list.map((m) => String(m || '').trim()).filter(Boolean))];
}

export const CLI_META = {
  agy: {
    label: 'Antigravity (agy)',
    shortLabel: 'AGY',
    badgeClass: 'rig-provider-badge rig-provider-agy',
    iconName: 'layers',
    icon: '◆',
  },
  claude: {
    label: 'Claude Code (claude)',
    shortLabel: 'Claude',
    badgeClass: 'rig-provider-badge rig-provider-claude',
    iconName: 'cpu',
    icon: '◈',
  },
  codex: {
    label: 'OpenAI Codex (codex)',
    shortLabel: 'Codex',
    badgeClass: 'rig-provider-badge rig-provider-codex',
    iconName: 'terminal',
    icon: '▣',
  },
  ollama: {
    label: 'Ollama (Local)',
    shortLabel: 'Ollama',
    badgeClass: 'rig-provider-badge rig-provider-ollama',
    iconName: 'cpu',
    icon: '◎',
  },
  nvidia: {
    label: 'NVIDIA NIM',
    shortLabel: 'NVIDIA',
    badgeClass: 'rig-provider-badge rig-provider-nvidia',
    iconName: 'cpu',
    icon: '▲',
  },
};

const STATUS_STYLE = {
  IDLE: {
    dot: 'rig-dot rig-dot--idle',
    badge: 'rig-pill',
  },
  RUNNING: {
    dot: 'rig-dot rig-dot--running',
    badge: 'rig-pill rig-pill-accent',
  },
  WAITING_MANAGER: {
    dot: 'rig-dot rig-dot--waiting',
    badge: 'rig-pill rig-pill-warn',
  },
  WAITING_USER: {
    dot: 'rig-dot rig-dot--waiting',
    badge: 'rig-pill rig-pill-danger',
  },
  ERROR: {
    dot: 'rig-dot rig-dot--error',
    badge: 'rig-pill rig-pill-danger',
  },
  CLOSED: {
    dot: 'rig-dot rig-dot--closed',
    badge: 'rig-pill opacity-75',
  },
};

export function getStatusMeta(status) {
  const key = STATUS_STYLE[status] ? status : 'IDLE';
  return {
    ...STATUS_STYLE[key],
    label: t(`status_${key}`),
    shortLabel: t(`status_${key}_short`),
  };
}

export function getPhaseMeta(seat) {
  const phase = String(seat.phase || '').toUpperCase();
  const action = String(seat.current_action || '');

  if (seat.status === 'CLOSED' || seat.closed_at) {
    return {
      iconHtml: icon('check-circle', 'w-3.5 h-3.5'),
      label: t('status_CLOSED_short'),
      step: 4,
      tone: 'rig-text-muted',
      done: true,
    };
  }

  if (seat.status === 'ERROR' || phase === 'ERROR') {
    return {
      iconHtml: icon('alert', 'w-3.5 h-3.5'),
      label: t('phase_label_ERROR'),
      step: 0,
      tone: 'rig-tone-danger',
      done: false,
    };
  }
  if (
    seat.status === 'WAITING_MANAGER' ||
    seat.status === 'WAITING_USER' ||
    phase === 'WAITING'
  ) {
    return {
      iconHtml: icon('bell', 'w-3.5 h-3.5'),
      label: t('phase_label_WAITING'),
      step: 1,
      tone: 'rig-tone-warn',
      done: false,
    };
  }
  if (phase === 'REPORT' || /^✅/u.test(action)) {
    return {
      iconHtml: icon('check-circle', 'w-3.5 h-3.5'),
      label: t('phase_label_REPORT'),
      step: 4,
      tone: 'rig-tone-success',
      done: true,
    };
  }
  if (seat.status === 'RUNNING') {
    if (phase === 'TOOL') {
      return {
        iconHtml: icon('wrench', 'w-3.5 h-3.5'),
        label: t('phase_label_TOOL'),
        step: 3,
        tone: 'rig-tone-review',
        done: false,
      };
    }
    if (phase === 'THOUGHT') {
      return {
        iconHtml: icon('cpu', 'w-3.5 h-3.5'),
        label: t('phase_label_THOUGHT'),
        step: 2,
        tone: 'rig-tone-task',
        done: false,
      };
    }
    if (phase === 'RESPONSE') {
      return {
        iconHtml: icon('message', 'w-3.5 h-3.5'),
        label: t('phase_label_RESPONSE'),
        step: 4,
        tone: 'rig-tone-success',
        done: false,
      };
    }
    return {
      iconHtml: icon('activity', 'w-3.5 h-3.5'),
      label: t('phase_label_TASK'),
      step: 1,
      tone: 'rig-tone-task',
      done: false,
    };
  }
  return {
    iconHtml: icon('check', 'w-3.5 h-3.5'),
    label: t('phase_label_IDLE'),
    step: 0,
    tone: 'rig-text-muted',
    done: false,
  };
}

export const state = {
  teams: [],
  savedProjects: [],
  activeProjectId: null,
  activeTeamId: null,
  studioSelectedTeamId: null,
  studioSelectedSeatId: null,
  chatTargetSeatId: null,
  teamData: null, // { project_id, team, tasks, questions, messages, activity_logs }
  selectedSeatId: null,
  centerTab: 'graph', // 'graph' | 'teams' | 'matrix' | 'tasks'
  workspaceMode: 'lanes', // 'lanes' | 'graph'
  inspectorTab: 'activity', // 'activity' | 'terminal' | 'files'
  terminalBuffers: {}, // seat_id -> string
  cliHealth: {},
  // False until the first /api/health call has finished (ok or failed); the header shows
  // "Checking runtimes…" until then instead of "0 runtimes ready".
  cliHealthLoaded: false,
  availableProjects: [],
  theme:
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
      ? 'dark'
      : 'light',
  nodePositionsByTeam: {},
  nodePositions: {},
  graphView: { panX: 0, panY: 0, zoom: 1 },
  graphTeamId: null,
  graphNeedsFit: true,
  graphEdges: [],
  graphDrag: null,
  graphSuppressClick: false,
  config: null,
  configDraft: null,
  configTab: 'providers',
  configKeyDirty: false,
  configServerOnline: false,
  providerModels: {},
};

export function syncDefaultModelsFromConfig(cfg) {
  if (!cfg?.providers) return;
  for (const id of PROVIDER_IDS) {
    const def = cfg.providers[id]?.default_model;
    if (def) DEFAULT_MODELS[id] = def;
  }
}

export function getActiveProjectObj() {
  return state.savedProjects.find((p) => p.id === state.activeProjectId) || null;
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdown(escapedLine) {
  const inlineCodes = [];
  let text = escapedLine.replace(/`([^`\n]+)`/g, (_, code) => {
    const token = `\u0000RIGIC${inlineCodes.length}\u0000`;
    inlineCodes.push(`<code class="rig-inline-code">${code}</code>`);
    return token;
  });

  // Only allow explicit http(s) links; javascript:/data: remain inert text
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );
  text = text.replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^\w])__([^\n_]+?)__(?=[^\w]|$)/g, '$1<strong>$2</strong>');
  text = text.replace(/~~([^\n~]+?)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[^*])\*([^\n*]+?)\*(?!\*)/g, '$1<em>$2</em>');

  inlineCodes.forEach((html, idx) => {
    // Function replacer: `$` sequences in agent text must stay literal.
    text = text.replace(`\u0000RIGIC${idx}\u0000`, () => html);
  });
  return text;
}

function renderCodeBlockHtml(lang, code) {
  const safeLang = String(lang || '').trim();
  const body = `<pre class="rig-code-block"><code>${code.replace(/\n+$/, '')}</code></pre>`;
  if (!safeLang) return body;
  return `<div class="rig-code-wrap"><div class="rig-code-lang">${safeLang}</div>${body}</div>`;
}

function isTableSeparatorLine(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableCells(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/** Longer input is shown as escaped plain text (cut at this length) instead of Markdown. */
export const MARKDOWN_MAX_CHARS = 200000;

/**
 * Safely renders Markdown (GFM subset) by escaping ALL HTML first before formatting.
 */
export function renderSafeMarkdown(rawText) {
  // NUL is the placeholder delimiter: stripping it means agent text cannot forge a placeholder.
  const source = String(rawText || '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  if (source.length > MARKDOWN_MAX_CHARS) {
    return (
      `<pre class="rig-code-block"><code>${escapeHtml(source.slice(0, MARKDOWN_MAX_CHARS))}</code></pre>` +
      `<p><em>${escapeHtml(t('md_truncated', { count: MARKDOWN_MAX_CHARS }))}</em></p>`
    );
  }
  const escaped = escapeHtml(source);
  const codeBlocks = [];

  const pushCode = (lang, code) => {
    const token = `\u0000RIGCB${codeBlocks.length}\u0000`;
    codeBlocks.push(renderCodeBlockHtml(lang, code));
    return token;
  };

  // Extract fenced ```lang ... ``` blocks cleanly before line-by-line parsing
  let text = escaped.replace(
    /(?:^|\n)[ \t]*```([a-zA-Z0-9._+-]*)[ \t]*\n([\s\S]*?)\n?[ \t]*```[ \t]*(?=\n|$)/g,
    (full, lang, code) => {
      const leadNl = full.startsWith('\n') ? '\n' : '';
      return `${leadNl}${pushCode(lang, code)}`;
    }
  );
  // Tolerate unclosed trailing fence
  text = text.replace(
    /(?:^|\n)[ \t]*```([a-zA-Z0-9._+-]*)[ \t]*\n([\s\S]+)$/g,
    (full, lang, code) => {
      const leadNl = full.startsWith('\n') ? '\n' : '';
      return `${leadNl}${pushCode(lang, code)}`;
    }
  );

  const lines = text.split('\n');
  const out = [];
  let listType = null; // 'ul' | 'ol'
  let paraBuf = [];
  let quoteBuf = [];

  const flushParagraph = () => {
    if (paraBuf.length === 0) return;
    out.push(`<p>${paraBuf.map((l) => formatInlineMarkdown(l)).join('<br />')}</p>`);
    paraBuf = [];
  };
  const flushList = () => {
    if (!listType) return;
    out.push(`</${listType}>`);
    listType = null;
  };
  const flushQuote = () => {
    if (quoteBuf.length === 0) return;
    out.push(
      `<blockquote><p>${quoteBuf.map((l) => formatInlineMarkdown(l)).join('<br />')}</p></blockquote>`
    );
    quoteBuf = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const cbMatch = line.match(/^\s*\u0000RIGCB(\d+)\u0000\s*$/);
    if (cbMatch) {
      flushAll();
      out.push(line.trim());
      continue;
    }

    if (line.trim() === '') {
      flushAll();
      continue;
    }

    const hrMatch = line.match(/^\s*(?:---+|\*\*\*+|___+)\s*$/);
    if (hrMatch) {
      flushAll();
      out.push('<hr />');
      continue;
    }

    const headMatch = line.match(/^\s*(#{1,6})\s+(.+)$/);
    if (headMatch) {
      flushAll();
      const lvl = Math.min(4, headMatch[1].length);
      out.push(`<h${lvl}>${formatInlineMarkdown(headMatch[2].trim())}</h${lvl}>`);
      continue;
    }

    const quoteMatch = line.match(/^\s*&gt;\s?(.*)$/);
    if (quoteMatch) {
      flushParagraph();
      flushList();
      quoteBuf.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      flushAll();
      const headers = splitTableCells(line);
      i += 1; // skip separator
      const rows = [];
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim() !== '') {
        if (/^\s*\u0000RIGCB\d+\u0000\s*$/.test(lines[i + 1])) break;
        i += 1;
        rows.push(splitTableCells(lines[i]));
      }
      const thHtml = headers.map((h) => `<th>${formatInlineMarkdown(h)}</th>`).join('');
      const bodyHtml = rows
        .map(
          (r) =>
            `<tr>${headers
              .map((_, cIdx) => `<td>${formatInlineMarkdown(r[cIdx] ?? '')}</td>`)
              .join('')}</tr>`
        )
        .join('');
      out.push(
        `<div class="rig-table-wrap"><table><thead><tr>${thHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`
      );
      continue;
    }

    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushParagraph();
      if (listType && listType !== 'ul') flushList();
      if (!listType) {
        out.push('<ul>');
        listType = 'ul';
      }
      const taskMatch = ulMatch[1].match(/^\[(x|X| )\]\s+(.+)$/);
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === 'x';
        out.push(
          `<li class="rig-task-item"><span class="rig-task-box ${
            checked ? 'is-checked' : ''
          }">${checked ? '✓' : ''}</span><span>${formatInlineMarkdown(taskMatch[2])}</span></li>`
        );
      } else {
        out.push(`<li>${formatInlineMarkdown(ulMatch[1])}</li>`);
      }
      continue;
    }

    const olMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (olMatch) {
      flushParagraph();
      if (listType && listType !== 'ol') flushList();
      if (!listType) {
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }

    flushList();
    paraBuf.push(line);
  }

  flushAll();

  let html = out.join('');
  codeBlocks.forEach((block, idx) => {
    html = html.replace(`\u0000RIGCB${idx}\u0000`, () => block);
  });
  return html;
}

export function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    const loc = getLocale() === 'tr' ? 'tr-TR' : 'en-US';
    return d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

export function getInitials(name = '') {
  const clean = String(name || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[&/\\._-]+/g, ' ')
    .trim();
  if (!clean) return 'A';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  const numToken = parts.find((p) => /^\d+(\.\d+)?$/.test(p));
  if (numToken) {
    return numToken.replace(/\./g, '').slice(0, 2);
  }
  const first = parts[0][0] || '';
  const second = parts.find((p, i) => i > 0 && p.length > 0 && p.toLowerCase() !== 'ekibi')?.[0] || parts[1]?.[0] || '';
  return `${first}${second}`.toUpperCase();
}

export function getRoleIcon(role = '', isLead = false, cls = 'w-4 h-4') {
  if (isLead) return icon('crown', cls);
  const r = String(role || '').toLowerCase();
  if (r.includes('mimar') || r.includes('arch')) return icon('layers', cls);
  if (r.includes('back') || r.includes('api') || r.includes('veri') || r.includes('algo')) {
    return icon('cpu', cls);
  }
  if (r.includes('front') || r.includes('ui') || r.includes('arayüz')) return icon('eye', cls);
  if (r.includes('qa') || r.includes('test') || r.includes('review') || r.includes('inceleme')) {
    return icon('shield', cls);
  }
  return icon('wrench', cls);
}
