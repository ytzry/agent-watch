/**
 * Codex CLI adapter
 *
 * Hook 配置（~/.codex/config.toml）：
 *   [hooks]
 *   PreToolUse = [ { matcher = "Bash", hooks = [ { type="command", command="curl -s --json @- http://127.0.0.1:<port>/api/hooks/codex", timeout=30 } ] } ]
 *   ...
 *
 * 事件（源码验证 11 个）：SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
 * PostToolUseFailure?, PermissionRequest, PreCompact, PostCompact, SessionEnd,
 * SubagentStart, SubagentStop, Stop
 *
 * 特点：
 * - 无原生 http，用 command+curl 转发
 * - permission_mode: default/acceptEdits/plan/dontAsk/bypassPermissions
 * - todo：PostToolUse matcher update_plan 解析 tool_response.plan
 * - SessionEnd 默认 1s 超时 → install 时设 timeout=2
 * - rollout/transcript：~/.codex/sessions/<id>.jsonl（tailer 解析）
 */
import {
  EVENTS, getSessionId, getCwd, getToolInput, getToolName,
  getLastAssistantMessage, getPermissionMode, getToolResponse, getModel,
} from '../common.js';
import { readFileTail } from '../../session-utils.js';
import { summarizeToolValue } from '../tool.js';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { homedir } from 'node:os';

const eventMap = {
  SessionStart: EVENTS.SESSION_START,
  UserPromptSubmit: EVENTS.PROMPT,
  PreToolUse: EVENTS.TOOL_USE,
  PostToolUse: EVENTS.TOOL_USE,
  PostToolUseFailure: EVENTS.STOP_FAILURE,
  PreCompact: EVENTS.PRE_COMPACT,
  PostCompact: EVENTS.PRE_COMPACT, // 归为压缩事件
  Stop: EVENTS.STOP,
  SubagentStart: EVENTS.SUBAGENT_START,
  SubagentStop: EVENTS.SUBAGENT_STOP,
  SessionEnd: EVENTS.SESSION_END,
};

function normalizeMode(raw) {
  if (!raw) return null;
  const m = String(raw).toLowerCase();
  if (m === 'plan') return 'plan';
  if (m === 'auto') return 'auto';
  if (m === 'acceptedits') return 'acceptEdits';
  if (m === 'bypasspermissions' || m === 'dontask') return 'bypass';
  return 'ask';
}

/** 从 update_plan 的 tool_response 解析 todo（plan 数组） */
function parsePlanTodos(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object') return null;
  const plan = toolResponse.plan || toolResponse.todos;
  if (!Array.isArray(plan)) return null;
  return plan.map((item) => {
    if (typeof item === 'string') return { description: item, status: 'pending' };
    return {
      description: item.step || item.description || item.title || '',
      status: item.status || item.state || 'pending',
    };
  });
}

/** 宽松 JSON 解析（已经是对象则原样返回） */
function safeJson(v) {
  if (v && typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** Codex approval_policy → 归一化 mode（never=从不询问；on-request/untrusted=询问） */
function normalizeCodexApproval(raw) {
  const m = String(raw).toLowerCase();
  if (m === 'never') return 'bypass';
  if (m === 'on-request' || m === 'untrusted') return 'ask';
  if (m === 'on-failure') return 'auto';
  return normalizeMode(raw);
}

/* ---------- rollout 解析（usage / 标题 / mode / 回复状态） ---------- */

/**
 * 解析 Codex rollout（Responses API 结构）。只读尾部（usage 在最新记录，避免大文件 OOM）。
 * 实测字段（2026-08，v0.119+）：
 *  - usage 在 event_msg 的 payload.type === 'token_count' 的 payload.info：
 *      total_token_usage（全会话累计）/ last_token_usage（最近一次请求）
 *      { input_tokens, cached_input_tokens, output_tokens, total_tokens, ... }
 *    cached_input_tokens 已含在 input_tokens 中（input = 非缓存 + 缓存）。
 *    ⚠ info 可能为 null（多次实测），此时跳过该记录。
 *  - 标题/首条 user：response_item 的 payload.type === 'message' 且 role === 'user'，
 *    content[].type === 'input_text'（实测；非 text）
 *  - 最后 assistant 文字：response_item message role=assistant content[].type === 'output_text'
 *  - 会话最后一条消息也可能是 event_msg payload.type === 'agent_message' 的 message（旁白）
 *  - mode 不在 rollout 里，由 scanner 从 threads.approval_mode 传入（parseSessionFile 不解析）
 */
export function parseRollout(filePath) {
  const body = readFileTail(filePath, 512 * 1024);
  const lines = body.split('\n').filter(Boolean);
  let lastUsage = null; // 最近一次有效 token_count 的 last_token_usage
  let lastText = '';
  let firstUserText = '';
  let cwd = '';
  let sessionId = '';
  let modelContextWindow = null;
  let model = ''; // 最近一次 turn_context 的模型名（如 gpt-5.4）
  let mode = null; // turn_context.approval_policy → 归一化 mode
  let thought = ''; // 最新一段 reasoning 文本
  let thoughtAt = 0; // 这段 reasoning 的时间（判断是否属于当前轮）
  let lastTodo = null; // 最近一次 update_plan 的 plan
  const tools = new Map(); // call_id -> 工具进度（function_call_output 回填）
  let currentToolId = null;
  let lastUserAt = 0; // 最后一条真实用户消息
  let lastAssistantAt = 0; // 最后一条 assistant 正文消息
  let lastTaskAt = 0; // task_started / task_complete
  let replyState = null;
  let replyStateAt = 0;
  // 命中率：累计所有 token_count 事件（input 含 cached，分母=总输入即可）
  let sumInput = 0, sumCached = 0;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      const at = Number.isNaN(ts) ? 0 : ts;
      if (!sessionId && obj.type === 'session_meta' && obj.payload?.id) sessionId = obj.payload.id;
      if (!cwd && obj.type === 'session_meta' && obj.payload?.cwd) cwd = obj.payload.cwd;
      // 模型名在 turn_context 行（payload.model），不在 session_meta；一直覆盖到最后一行
      if (obj.type === 'turn_context') {
        if (obj.payload?.model) model = obj.payload.model;
        if (obj.payload?.approval_policy) mode = normalizeCodexApproval(obj.payload.approval_policy);
      }
      if (obj.type === 'event_msg' && obj.payload?.type === 'token_count' && obj.payload.info) {
        const info = obj.payload.info;
        const u = info.last_token_usage || info.total_token_usage || null;
        if (u && (u.input_tokens ?? 0) > 0) {
          lastUsage = {
            inputTokens: u.input_tokens ?? null,
            outputTokens: u.output_tokens ?? null,
            totalTokens: u.total_tokens ?? null,
            cacheReadTokens: u.cached_input_tokens ?? null,
            contextTokens: u.input_tokens ?? null,
          };
          modelContextWindow = info.model_context_window ?? null;
          sumInput += u.input_tokens ?? 0;
          sumCached += u.cached_input_tokens ?? 0;
        }
      }
      if (obj.type === 'event_msg') {
        const p = obj.payload || {};
        if (p.type === 'agent_reasoning' && typeof p.text === 'string' && p.text.trim()) {
          thought = p.text.trim().slice(0, 240);
          thoughtAt = at;
        } else if (p.type === 'user_message') {
          lastUserAt = at;
          replyState = 'running';
          replyStateAt = at;
        } else if (p.type === 'agent_message' && p.message) {
          lastText = String(p.message).slice(0, 200);
          lastAssistantAt = at;
        } else if (p.type === 'task_started') {
          lastTaskAt = at;
          replyState = 'running';
          replyStateAt = at;
        } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
          lastTaskAt = at;
          lastAssistantAt = at;
          replyState = 'done';
          replyStateAt = at;
          if (p.last_agent_message) lastText = String(p.last_agent_message).slice(0, 200);
        }
      }
      if (obj.type === 'response_item') {
        const p = obj.payload || {};
        if (p.type === 'message') {
          const texts = (p.content || [])
            .filter((c) => c?.type === 'output_text' || c?.type === 'input_text')
            .map((c) => c.text)
            .join(' ');
          if (p.role === 'assistant') {
            if (texts.trim()) { lastText = texts.trim().slice(0, 200); lastAssistantAt = at; }
          } else if (p.role === 'user' && texts.trim()) {
            lastUserAt = at;
            if (!firstUserText) firstUserText = texts.trim().slice(0, 120);
          }
        } else if (p.type === 'reasoning') {
          const summary = Array.isArray(p.summary)
            ? p.summary.map((s) => s?.text || s?.summary_text || '').filter(Boolean).join(' ')
            : '';
          const content = Array.isArray(p.content)
            ? p.content.map((c) => c?.text || '').filter(Boolean).join(' ')
            : '';
          const txt = (summary || content).trim();
          if (txt) { thought = txt.slice(0, 240); thoughtAt = at; }
        } else if (p.type === 'function_call') {
          const callId = p.call_id || p.id || '';
          const args = safeJson(p.arguments);
          const name = p.name || '';
          if (callId) {
            tools.set(callId, {
              name,
              status: 'running',
              input: summarizeToolValue(args ?? p.arguments),
              output: '',
              error: '',
              startedAt: at,
              completedAt: 0,
              durationMs: null,
            });
            currentToolId = callId;
          }
          if (name === 'update_plan') {
            const todos = parsePlanTodos(args);
            if (todos) lastTodo = todos;
          }
          replyState = 'running';
          replyStateAt = at;
        } else if (p.type === 'function_call_output') {
          const t = tools.get(p.call_id);
          if (t) {
            t.status = 'done';
            t.output = summarizeToolValue(p.output, 200);
            t.completedAt = at;
            t.durationMs = t.startedAt && at ? at - t.startedAt : null;
          }
        } else if (p.type === 'web_search_call') {
          const callId = p.id || p.call_id || '';
          if (callId) {
            tools.set(callId, {
              name: 'web_search',
              status: p.status === 'completed' ? 'done' : 'running',
              input: summarizeToolValue(p.action?.query || p.action),
              output: '',
              error: '',
              startedAt: at,
              completedAt: p.status === 'completed' ? at : 0,
              durationMs: null,
            });
            currentToolId = callId;
          }
        }
      }
    } catch {}
  }
  // 命中率 = cached / 总输入（input_tokens 已含 cached）。cache_creation 无此概念。
  const hitDenom = sumInput;
  // 旧轮次的 reasoning 不能冒充"当前在想什么"
  if (thoughtAt < lastUserAt) thought = '';
  const tool = currentToolId ? tools.get(currentToolId) : (tools.size ? [...tools.values()][tools.size - 1] : null);
  const lastActivityAt = Math.max(lastUserAt, lastAssistantAt, lastTaskAt);
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastUserAt > lastAssistantAt ? '等待模型响应' : (replyState === 'running' ? '思考中' : ''));
  if (!lastUsage && !firstUserText && !lastText && !cwd && !sessionId && !thought && !tool) return null;
  return {
    usage: lastUsage ? {
      ...lastUsage,
      cacheHitRate: hitDenom > 0 ? sumCached / hitDenom : null,
      // Codex 的 model_context_window 本身就是数值窗口（实测 258400），直接透传；非法时回落 200k
      maxTokens: modelContextWindow || 200000,
      sessionTotalTokens: null, // Codex 无单次 vs 累计区分：last_token_usage 已是单次
    } : null,
    firstPrompt: firstUserText || null,
    lastMessage: lastText || null,
    cwd,
    sessionId,
    model: model || null,
    mode,
    replyState, // task_started/user_message/function_call → running；task_complete/turn_aborted → done
    replyStateAt,
    thought,
    tool: tool || null,
    todo: lastTodo,
    activity,
    lastActivityAt,
  };
}

/* ---------- 原生会话源（rollout 实时内容） ---------- */

let codexFileCache = { at: 0, files: [] };

const SESSIONS_DIR = path.join(homedir(), '.codex/sessions');
const STATE_DB = path.join(homedir(), '.codex/state_5.sqlite');

/** 列出 ~/.codex/sessions 下所有 rollout（5s 目录缓存；每次只 stat 文件） */
function codexRolloutFiles() {
  if (Date.now() - codexFileCache.at < 5000) return codexFileCache.files;
  const root = SESSIONS_DIR;
  const files = [];
  const walk = (dir) => {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) files.push(p);
      }
    } catch {}
  };
  if (existsSync(root)) walk(root);
  codexFileCache = { at: Date.now(), files };
  return files;
}

/** rollout-<ts>-<uuid>.jsonl → uuid（取不到就用文件名） */
function codexSessionId(filePath) {
  const base = path.basename(filePath, '.jsonl');
  return base.match(/rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1] || base;
}

/** 列最近有写入的 Codex 会话（轻量索引，内容由 read 按需解析） */
export function listCodexNative({ since = 0, limit = 50 } = {}) {
  const rows = [];
  for (const filePath of codexRolloutFiles()) {
    try {
      const st = statSync(filePath);
      if (st.mtimeMs < since) continue;
      rows.push({
        sessionId: codexSessionId(filePath),
        provider: 'codex',
        filePath,
        mtimeMs: st.mtimeMs,
        signature: `${st.mtimeMs}:${st.size}`,
      });
    } catch {}
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

/** Codex 官方线程索引（title / cwd / approval_mode）；只读打开，失败返回 null */
let threadsDb = null;
function codexThreadMeta(sessionId) {
  if (!sessionId) return null;
  try {
    if (!threadsDb) {
      const dbPath = STATE_DB;
      if (!existsSync(dbPath)) return null;
      threadsDb = new DatabaseSync(dbPath, { readOnly: true });
    }
    return threadsDb
      .prepare('SELECT title, cwd, approval_mode FROM threads WHERE id = ?')
      .get(sessionId) || null;
  } catch {
    try { threadsDb?.close(); } catch {}
    threadsDb = null;
    return null;
  }
}

/** 读一个 Codex rollout → NativeSession */
export function readCodexNative(filePath, fallbackSessionId = '') {
  const r = parseRollout(filePath);
  if (!r) return null;
  const sid = r.sessionId || fallbackSessionId;
  const meta = codexThreadMeta(sid);
  return {
    provider: 'codex',
    sessionId: sid,
    cwd: r.cwd || meta?.cwd || '',
    title: meta?.title || r.firstPrompt || '',
    mode: r.mode || (meta?.approval_mode ? normalizeMode(meta.approval_mode) : null),
    model: r.model || '',
    usage: r.usage,
    lastMessage: r.lastMessage || '',
    thought: r.thought || '',
    tool: r.tool || null,
    todo: r.todo ?? null,
    activity: r.activity || '',
    replyState: r.replyState || null,
    replyStateAt: r.replyStateAt || 0,
    lastActivityAt: r.lastActivityAt || 0,
  };
}

const adapter = {
  name: 'codex',
  displayName: 'Codex',
  logo: 'codex',
  hookConfigPath: '~/.codex/config.toml',
  transcriptDir: '~/.codex/sessions',
  transcriptPattern: (sessionId) => `${sessionId}.jsonl`,

  /** 原生会话源：rollout 实时内容（reasoning / function_call / output / update_plan） */
  native: {
    list: listCodexNative,
    read: (sessionId, row) => (row?.filePath ? readCodexNative(row.filePath, sessionId) : null),
    watchPaths() {
      return [
        { path: SESSIONS_DIR, recursive: true },
        { path: STATE_DB, recursive: false },
      ];
    },
  },

  /** 统一文件解析：Codex rollout → SessionFileInfo */
  parseSessionFile(filePath) {
    const r = parseRollout(filePath);
    if (!r) return null;
    return {
      usage: r.usage,
      firstPrompt: r.firstPrompt,
      lastMessage: r.lastMessage,
      cwd: r.cwd || '',
      sessionId: r.sessionId || '',
      mode: null, // 由 scanner 从 threads.approval_mode 传入
      model: r.model || '',
      lastActivityAt: 0,
      replyState: null,
    };
  },

  normalize(payload, rawEventName) {
    const sid = getSessionId(payload);
    const cwd = getCwd(payload);
    const toolName = getToolName(payload);
    const toolInput = getToolInput(payload);
    const toolResponse = getToolResponse(payload);
    const mode = normalizeMode(getPermissionMode(payload));
    const lastMessage = getLastAssistantMessage(payload);
    const model = getModel(payload); // SessionStart payload 顶层带 model（codex-rs hooks schema）
    if (rawEventName === 'PermissionRequest') {
      const isAsk = /request_user_input|ask_user|ask/i.test(toolName);
      return {
        provider: 'codex',
        sessionId: sid,
        event: isAsk ? EVENTS.ASK_USER : EVENTS.PERMISSION_REQUEST,
        toolName,
        toolInput,
        title: toolInput?.description || toolInput?.command,
        cwd,
        mode,
        model,
      };
    }

    const ev = eventMap[rawEventName];
    if (!ev) return null;

    const out = {
      provider: 'codex',
      sessionId: sid,
      event: ev,
      title:
        payload.prompt ||
        lastMessage ||
        toolInput?.description ||
        toolInput?.command ||
        '',
      cwd,
      mode,
      model,
      lastMessage,
    };

    if (ev === EVENTS.TOOL_USE) {
      out.toolName = toolName;
      out.toolInput = toolInput;
      const todos = parsePlanTodos(toolResponse);
      if (toolName === 'update_plan' && todos) {
        out.event = EVENTS.TODO;
        out.todo = todos;
      }
    }
    // PostToolUseFailure 携带失败工具信息
    if (ev === EVENTS.STOP_FAILURE) {
      out.toolName = toolName;
      out.toolInput = toolInput;
      out.reason = payload.reason || payload.error || 'tool failure';
    }
    if (ev === EVENTS.SESSION_END) out.reason = payload.reason;
    return out;
  },
};

export default adapter;
