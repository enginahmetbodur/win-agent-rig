#!/usr/bin/env node
/**
 * Standard Model Context Protocol (MCP) Server over stdio for win-agent-rig.
 * Exposes hierarchical orchestration tools to CLI sessions.
 */
import readline from 'node:readline';

// No default port: the server sets RIG_SERVER_URL to the port it actually listens on.
const SERVER_URL = (process.env.RIG_SERVER_URL || '').trim();
const SEAT_ID = process.env.RIG_SEAT_ID || '';
const TEAM_ID = process.env.RIG_TEAM_ID || '';
const PROJECT_ID = process.env.RIG_PROJECT_ID || '';
const TASK_ID = process.env.RIG_TASK_ID || '';
const BUS_TOKEN = process.env.RIG_BUS_TOKEN || '';

const TOOLS = [
  {
    name: 'assign_task',
    description:
      '(Lead Manager only) Assigns a new task to a specialist worker seat in the persistent team and automatically wakes up that agent.',
    inputSchema: {
      type: 'object',
      properties: {
        to_seat_id: {
          type: 'string',
          description: 'Target worker seat ID (seat_id)',
        },
        title: { type: 'string', description: 'Task title' },
        description: { type: 'string', description: 'Detailed task description and technical context' },
        acceptance_criteria: { type: 'string', description: 'Acceptance criteria' },
        review_of_task_id: { type: 'string', description: 'Optional original task ID when assigning a QA review' },
      },
      required: ['to_seat_id', 'title', 'description'],
    },
  },
  {
    name: 'ask_manager',
    description:
      '(Worker seats and sub-agents) Asks your supervisor (the Team Manager, or your parent agent) when you are missing information they may have. For an approval or a decision only the User can make, use ask_user instead.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Related task ID' },
        question: { type: 'string', description: 'Clear question for the Team Manager' },
        context: { type: 'string', description: 'Technical context or inspected files' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional suggested choices',
        },
        forward_question_id: {
          type: 'string',
          description:
            'Optional: the id of an open question a sub-agent asked you, when you pass it on; a User answer then goes straight to that sub-agent',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'ask_user',
    description:
      '(Any seat) Asks the human Product Owner (User) directly, only for an approval or a decision only they can make. Their answer comes straight back to you. One open question per seat.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Related task ID' },
        question: { type: 'string', description: 'Clear, concise question for the User' },
        context: { type: 'string', description: 'Brief context to help the User decide' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Quick-reply option buttons to display to the User',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'answer_agent',
    description:
      '(Lead Manager only) Answers a question from a worker agent and automatically resumes the worker with your instructions.',
    inputSchema: {
      type: 'object',
      properties: {
        question_id: { type: 'string', description: 'Question ID to answer' },
        answer: { type: 'string', description: 'Clear technical answer and instructions from the Manager' },
      },
      required: ['question_id', 'answer'],
    },
  },
  {
    name: 'escalate_to_user',
    description:
      '(Lead Manager only) Escalates a critical product or requirement question to the human Product Owner (User).',
    inputSchema: {
      type: 'object',
      properties: {
        question_id: {
          type: 'string',
          description: 'Original worker question ID if escalating a worker question (optional)',
        },
        question: { type: 'string', description: 'Clear, concise question for the User' },
        context: { type: 'string', description: 'Brief context to help the User decide' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Quick-reply option buttons to display to the User',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'submit_report',
    description:
      '(Worker seats only) Submits a detailed completion and test report to the Team Manager upon finishing an assigned task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Completed task ID' },
        summary: {
          type: 'string',
          description: 'Detailed summary of changes made, tests run, and results',
        },
        changed_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of modified or created files',
        },
      },
      required: ['summary'],
    },
  },
  {
    name: 'get_team_status',
    description: 'Retrieves the current status of team seats, tasks, and open questions.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'spawn_subagent',
    description:
      'Spawns a temporary focused sub-agent under your supervision to handle a bounded subtask and report back to you when finished.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short sub-agent name (e.g. Schema Researcher)' },
        role: { type: 'string', description: 'Sub-agent specialty/role' },
        cli: {
          type: 'string',
          description: 'Optional provider (agy, claude, codex, ollama, nvidia); defaults to yours',
        },
        model: { type: 'string', description: 'Optional model override for the sub-agent' },
        title: { type: 'string', description: 'Subtask title' },
        description: { type: 'string', description: 'Detailed subtask instructions' },
        task_id: { type: 'string', description: 'Optional parent task ID' },
        system_prompt: { type: 'string', description: 'Optional custom instructions' },
      },
      required: ['title', 'description'],
    },
  },
];

async function callBus(command, args = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (BUS_TOKEN) {
    headers['X-Rig-Token'] = BUS_TOKEN;
  }

  // Identity always comes from the environment; tool arguments cannot override it.
  const bodyObj = {
    ...args,
    command,
    team_id: TEAM_ID,
    project_id: PROJECT_ID,
    from_seat_id: SEAT_ID,
  };
  if (!bodyObj.task_id && TASK_ID) {
    bodyObj.task_id = TASK_ID;
  }

  const res = await fetch(`${SERVER_URL}/api/bus`, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
  });

  const rawText = await res.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { error: rawText || `HTTP ${res.status}` };
  }
  return { ok: res.ok, status: res.status, data };
}

function sendResponse(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'
  );
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = req;

  try {
    if (method === 'initialize') {
      sendResponse(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'win-agent-rig-team-bus', version: '1.0.0' },
      });
    } else if (method === 'notifications/initialized') {
      // No response needed
    } else if (method === 'tools/list') {
      sendResponse(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const commandMap = {
        assign_task: 'assign-task',
        ask_manager: 'ask-manager',
        ask_user: 'ask-user',
        answer_agent: 'answer-agent',
        escalate_to_user: 'escalate-user',
        submit_report: 'submit-report',
        get_team_status: 'status',
        spawn_subagent: 'spawn-subagent',
      };
      const busCmd = commandMap[toolName];
      if (!busCmd) {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }
      if (!SERVER_URL) {
        sendResponse(id, {
          isError: true,
          content: [{ type: 'text', text: 'RIG_SERVER_URL is not set' }],
        });
        return;
      }
      const { ok, data } = await callBus(busCmd, toolArgs);
      sendResponse(id, {
        isError: !ok,
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      });
    } else if (id !== undefined) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id !== undefined) {
      sendError(id, -32000, err.message);
    }
  }
});
