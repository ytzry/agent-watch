/**
 * Claude Code adapter
 *
 * Hook 配置（~/.claude/settings.json）：
 *   hooks: { "<Event>": [ { matcher?, hooks: [ { type:"http", url:"...", timeout } ] } ] }
 *
 * 事件（官方文档）：SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
 * PostToolUseFailure, PermissionRequest, Notification, Stop, StopFailure, SessionEnd, ...
 *
 * 特点：
 * - 原生 type:"http" 直连本服务（最干净）
 * - Notification matcher agent_needs_input / permission_prompt → waiting_input
 * - todo：PostToolUse matcher TodoWrite 解析 tool_input.todos
 * - transcript：~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl（tailer 解析 usage）
 */
import {
  EVENTS, getSessionId, getCwd, getToolInput, getToolName,
  getLastAssistantMessage, getPermissionMode, getModel,
} from '../common.js';
import { readFileTail, contextWindowFor } from '../../session-utils.js';
import { summarizeToolValue } from '../tool.js';
import { readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { claudeSettingsPath, claudeProjectsDir } from '../../paths.js';

const eventMap = {
  SessionStart: EVENTS.SESSION_START,
  UserPromptSubmit: EVENTS.PROMPT,
  PreToolUse: EVENTS.TOOL_USE,
  PostToolUse: EVENTS.TOOL_USE,
  PostToolUseFailure: EVENTS.STOP_FAILURE,
  Stop: EVENTS.STOP,
  StopFailure: EVENTS.STOP_FAILURE,
  PreCompact: EVENTS.PRE_COMPACT,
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
  if (m === 'bypasspermissions') return 'bypass';
  if (m === 'dontask') return 'bypass';
  // default / 其他 → ask（默认询问）
  return 'ask';
}

/* ---------- transcript 解析（usage / 标题 / mode / 回复状态） ---------- */

/**
 * 解析 Claude transcript。只读文件尾部（避免大文件 OOM）。
 * 实测字段（2026-08）：
 *  - usage 在 assistant message 的 message.usage（input_tokens/output_tokens/
 *    cache_read_input_tokens/cache_creation.ephemeral_5m|1h_input_tokens）
 *  - 模型在 message.model（assistant 行）/ model（user 行）；代理路由时是真实模型
 *    （如 deepseek-v4-flash），'<synthetic>' 等占位值跳过 → 用于查真实上下文窗口
 *  - 当前上下文 = 最近一次请求的 input + cache_read + cache_creation。
 *    缓存命中场景下 input 只含未命中的新增部分（实测 input=67 / cache_read=516352），
 *    单看 input 会严重低估，且旧逻辑的 ≥500 过滤会取到更早的陈旧记录
 *  - 标题在 ai-title 行的 aiTitle 字段
 *  - 权限模式在 permission-mode 行的 permissionMode 字段（default/auto/plan/acceptEdits/...）
 */
export function parseTranscript(filePath) {
  const body = readFileTail(filePath, 1 * 1024 * 1024);
  const lines = body.split('\n').filter(Boolean);
  let totalInput = 0, totalOutput = 0, totalCacheRead = 0, totalCacheCreate = 0;
  let lastRecordCtx = 0; // 最近一次有用量记录的真实上下文快照（input+cache_read+cache_create）
  let lastText = '';
  let aiTitle = '';
  let firstPrompt = '';
  let cwd = '';
  let mode = null; // 最近一次 permission-mode 行
  let modelId = ''; // 最近一次非占位模型名（容量查询用）
  let lastTs = 0; // 最后一条 user/assistant 行时间戳（活跃判定用）
  let replyState = null; // done / running / null
  let replyStateAt = 0; // 决定 replyState 的那行的时间戳（hub 陈旧守卫用）
  let thought = ''; // 最新一段 thinking 文本
  let thoughtAt = 0; // 这段 thinking 的时间（判断是否属于当前轮）
  let lastTodo = null; // 最近一次 TodoWrite 的 todos
  const tools = new Map(); // tool_use id -> 工具进度（tool_result 回填状态/结果）
  let currentToolId = null;
  let lastUserAt = 0; // 最后一条真实用户输入（不含 tool_result）
  let lastAssistantAt = 0; // 最后一条 assistant 行
  const isPlaceholderModel = (m) => !m || String(m).startsWith('<');
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      // ai-title 行（官方标题）
      if (obj.type === 'ai-title' && obj.aiTitle && !aiTitle) aiTitle = obj.aiTitle;
      if (!cwd && obj.cwd) cwd = obj.cwd;
      // 权限模式（permission-mode 行，比 hook 更全；hook 的 PermissionRequest 也带，但回显时没有）
      if (obj.type === 'permission-mode' && obj.permissionMode) mode = normalizeMode(obj.permissionMode);
      // 首条真实 user 文本（fallback 标题，跳过 tool_result）
      if (!firstPrompt && obj.type === 'user' && obj.message?.content) {
        const c = obj.message.content;
        let text = '';
        if (typeof c === 'string') text = c.trim();
        else if (Array.isArray(c)) {
          text = c.filter((x) => x.type === 'text' && !x.text?.startsWith('<')).map((x) => x.text).join(' ').trim();
        }
        if (text && !text.startsWith('[Request') && !text.startsWith('<')) firstPrompt = text.slice(0, 120);
      }
      // 最后一条实质对话消息（user 提问 / assistant 文字回复），排除 thinking/tool_use/tool_result/system。
      // 同时从内容块里提取 thinking / tool_use / tool_result / TodoWrite，作为原生源的实时内容。
      if ((obj.type === 'user' || obj.type === 'assistant') && obj.message?.content) {
        const c = obj.message.content;
        const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
        const at = Number.isNaN(ts) ? 0 : ts;
        if (at) lastTs = Math.max(lastTs, at);
        let text = '';
        if (typeof c === 'string') {
          text = c.trim();
        } else if (Array.isArray(c)) {
          const texts = [];
          for (const b of c) {
            if (!b || typeof b !== 'object') continue;
            if (b.type === 'text' && typeof b.text === 'string' && !b.text.startsWith('<')) {
              texts.push(b.text);
            } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
              // 只保留最新一段（文件尾部的都是当前轮）
              thought = b.thinking.trim().slice(0, 240);
              thoughtAt = at;
            } else if (b.type === 'tool_use' && b.id) {
              tools.set(b.id, {
                name: b.name || '',
                status: 'running',
                input: summarizeToolValue(b.input),
                output: '',
                error: '',
                startedAt: at,
                completedAt: 0,
                durationMs: null,
              });
              currentToolId = b.id;
              // TodoWrite 的入参就是当前的 todo 列表（与 hook 路径同一口径）
              if (b.name === 'TodoWrite' && Array.isArray(b.input?.todos)) lastTodo = b.input.todos;
            } else if (b.type === 'tool_result') {
              const t = tools.get(b.tool_use_id);
              if (t) {
                t.status = b.is_error ? 'error' : 'done';
                t.output = summarizeToolValue(b.content, 200);
                t.completedAt = at;
                t.durationMs = t.startedAt && at ? at - t.startedAt : null;
                if (b.is_error) t.error = t.output;
              }
            }
          }
          text = texts.join(' ').trim();
        }
        if (text) lastText = text.slice(0, 200);
        if (obj.type === 'assistant' && at) lastAssistantAt = Math.max(lastAssistantAt, at);
        // tool_result 也是 user 行，但它不是"用户刚发消息"——只有真实文本才刷新
        if (obj.type === 'user' && text && at) lastUserAt = Math.max(lastUserAt, at);
      }
      if (obj.type === 'assistant' && obj.message?.usage) {
        const u = obj.message.usage;
        const input = u.input_tokens ?? u.inputTokens ?? 0;
        const output = u.output_tokens ?? u.outputTokens ?? 0;
        // cache_creation：新格式 cache_creation.ephemeral_5m/1h，旧格式 cache_creation_input_tokens
        const cc = u.cache_creation
          ? (u.cache_creation.ephemeral_5m_input_tokens || 0) + (u.cache_creation.ephemeral_1h_input_tokens || 0)
          : (u.cache_creation_input_tokens ?? 0);
        const cr = u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0;
        totalInput += input;
        totalOutput += output;
        totalCacheRead += cr;
        totalCacheCreate += cc;
        // 当前上下文 = 最近一次请求的 input + cache_read + cache_creation（快照语义，同 ZCode/Codex）。
        // 不设 ≥500 过滤——收尾请求可能只剩几十个非缓存 input（其余全在 cache_read 里）
        if (input + cc + cr > 0) lastRecordCtx = input + cc + cr;
      }
      // 模型名（容量查询）：assistant 行 message.model / user 行 model；'<synthetic>' 等占位跳过。
      // 一直覆盖到最后一行 → 会话中途换模型时以当前模型为准
      {
        const m = obj.message?.model ?? obj.model;
        if (!isPlaceholderModel(m)) modelId = m;
      }
      // 最后一条 assistant 是否带文字（决定 replyState）；同时记下该行时间戳——
      // 新 prompt 提交后、新消息落盘前，尾部仍是上一轮的文字回复（done），
      // 没有时间戳就无法分辨"真完成"和"上一轮遗留"
      if (obj.type === 'assistant' && obj.message?.content) {
        const c = obj.message.content;
        const hasText = Array.isArray(c) ? c.some((x) => x.type === 'text') : typeof c === 'string';
        if (hasText) replyState = 'done';
        else if (Array.isArray(c) && c.some((x) => x.type === 'tool_use')) replyState = 'running';
        if (replyState && obj.timestamp) {
          const t = Date.parse(obj.timestamp);
          if (!isNaN(t)) replyStateAt = t;
        }
      }
    } catch {}
  }
  const totalTokens = totalInput + totalOutput + totalCacheRead + totalCacheCreate;
  // 命中率分母 = 非缓存输入 + 缓存读取（Claude 的 input_tokens 不包含 cache_read，分开计数）。
  // cache_creation 是本次写入的冷启动 token，不计入命中率（它属于成本，不属于命中）。
  const hitDenom = totalInput + totalCacheRead;
  const usage = lastRecordCtx ? {
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheCreateTokens: totalCacheCreate,
    // 当前上下文 = 最近一次请求快照（input+cache_read+cache_create），进度条用这个；
    // sessionTotalTokens 是全会话流量累计（参考值，口径同 ccusage）
    totalTokens: lastRecordCtx,
    contextTokens: lastRecordCtx,
    sessionTotalTokens: totalTokens,
    // 缓存命中率 = cache_read / (input + cache_read)，范围 0-1
    cacheHitRate: hitDenom > 0 ? totalCacheRead / hitDenom : null,
  } : null;
  // 旧轮次的 thinking 不能冒充"当前在想什么"：只保留最新用户输入之后产生的思考
  if (thoughtAt < lastUserAt) thought = '';
  // 最后一次 tool_use 是"当前工具"；它的 tool_result 已在上面回填状态
  const tool = currentToolId ? tools.get(currentToolId) : (tools.size ? [...tools.values()][tools.size - 1] : null);
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastUserAt > lastAssistantAt ? '等待模型响应' : (replyState === 'running' ? '思考中' : ''));
  if (!usage && !aiTitle && !firstPrompt && !lastText && !mode && !lastTs && !thought && !tool) return null;
  return {
    usage, aiTitle, firstPrompt, lastMessage: lastText || null, cwd, mode, modelId,
    lastActivityAt: lastTs, replyState, replyStateAt,
    thought, tool: tool || null, todo: lastTodo, activity,
  };
}

/* ---------- 原生会话源（transcript 实时内容） ---------- */

const PROJECTS_DIR = claudeProjectsDir();

let claudeFileCache = { at: 0, files: [] };

/** 列出 ~/.claude/projects 下所有 transcript（5s 目录缓存；每次只 stat 文件） */
function claudeTranscriptFiles() {
  if (Date.now() - claudeFileCache.at < 5000) return claudeFileCache.files;
  const root = PROJECTS_DIR;
  const files = [];
  try {
    if (existsSync(root)) {
      for (const dir of readdirSync(root)) {
        const dirPath = path.join(root, dir);
        try {
          for (const f of readdirSync(dirPath)) {
            if (f.endsWith('.jsonl')) files.push(path.join(dirPath, f));
          }
        } catch {}
      }
    }
  } catch {}
  claudeFileCache = { at: Date.now(), files };
  return files;
}

/** 列最近有写入的 Claude 会话（轻量索引，内容由 read 按需解析） */
export function listClaudeNative({ since = 0, limit = 50 } = {}) {
  const rows = [];
  for (const filePath of claudeTranscriptFiles()) {
    try {
      const st = statSync(filePath);
      if (st.mtimeMs < since) continue;
      rows.push({
        sessionId: path.basename(filePath, '.jsonl'),
        provider: 'claude-code',
        filePath,
        mtimeMs: st.mtimeMs,
        signature: `${st.mtimeMs}:${st.size}`,
      });
    } catch {}
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

/** 读一个 Claude transcript → NativeSession */
export function readClaudeNative(filePath) {
  const r = parseTranscript(filePath);
  if (!r) return null;
  return {
    provider: 'claude-code',
    sessionId: path.basename(filePath, '.jsonl'),
    cwd: r.cwd || '',
    title: r.aiTitle || r.firstPrompt || '',
    mode: r.mode || null,
    model: r.modelId || '',
    usage: r.usage ? { ...r.usage, maxTokens: contextWindowFor(r.modelId || undefined) } : null,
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
  name: 'claude-code',
  displayName: 'Claude Code',
  logo: 'claude-code',
  hookConfigPath: claudeSettingsPath(),
  transcriptDir: claudeProjectsDir(),
  transcriptPattern: (sessionId, cwd) => {
    // ~/.claude/projects/<cwd 编码>/<sessionId>.jsonl
    const enc = (cwd || '')
      .replace(/^\/+/, '')
      .replace(/[^a-zA-Z0-9-_]/g, '-');
    return `${enc}/${sessionId}.jsonl`;
  },

  /** 原生会话源：transcript 实时内容（thinking / tool_use / tool_result / TodoWrite） */
  native: {
    list: listClaudeNative,
    read: (sessionId, row) => (row?.filePath ? readClaudeNative(row.filePath) : null),
    /** transcript 按项目分子目录 → 递归监听整个 projects 根 */
    watchPaths() {
      return [{ path: PROJECTS_DIR, recursive: true }];
    },
  },

  /** 统一文件解析：Claude transcript → SessionFileInfo */
  parseSessionFile(filePath) {
    const r = parseTranscript(filePath);
    if (!r) return null;
    return {
      usage: r.usage ? {
        ...r.usage,
        // transcript 里能拿到真实模型（代理路由时是实际模型）→ 查真实窗口；查不到回退 200k
        maxTokens: contextWindowFor(r.modelId || undefined),
      } : null,
      aiTitle: r.aiTitle || null,
      firstPrompt: r.firstPrompt || null,
      lastMessage: r.lastMessage || null,
      cwd: r.cwd || '',
      mode: r.mode || null,
      model: r.modelId || '',
      lastActivityAt: r.lastActivityAt || 0,
      replyState: r.replyState || null,
      replyStateAt: r.replyStateAt || 0,
    };
  },

  normalize(payload, rawEventName) {
    const sid = getSessionId(payload);
    const cwd = getCwd(payload);
    const toolName = getToolName(payload);
    const toolInput = getToolInput(payload);
    const mode = normalizeMode(getPermissionMode(payload));
    const lastMessage = getLastAssistantMessage(payload) || payload.message;
    const model = getModel(payload); // 官方 hook payload 不带 model，防御性提取（CCR 等代理可能注入）
    // Notification → 需要输入信号
    if (rawEventName === 'Notification') {
      const type = payload.notificationType || payload.notification_type || '';
      if (type === 'agent_needs_input' || type === 'permission_prompt' || type === 'idle_prompt') {
        return {
          provider: 'claude-code',
          sessionId: sid,
          event: EVENTS.ASK_USER,
          title: payload.message || payload.title,
          cwd,
          model,
        };
      }
      return null;
    }

    // PermissionRequest → 需要审批（Bash/Edit 等），AskUserQuestion 类走 ask_user
    if (rawEventName === 'PermissionRequest') {
      const isAsk = /AskUserQuestion|ask_user/i.test(toolName);
      return {
        provider: 'claude-code',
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
      provider: 'claude-code',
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
      if (toolName === 'TodoWrite' && toolInput?.todos) {
        out.event = EVENTS.TODO;
        out.todo = toolInput.todos;
      }
    }
    if (ev === EVENTS.STOP) {
      out.hasBackground = !!((payload.background_tasks || payload.backgroundTasks)?.length ||
        (payload.session_crons || payload.sessionCrons)?.length);
    }
    if (ev === EVENTS.SESSION_END) out.reason = payload.reason;
    if (ev === EVENTS.SUBAGENT_START || ev === EVENTS.SUBAGENT_STOP) {
      out.agentType = payload.agentType || payload.agent_type;
    }
    return out;
  },
};

export default adapter;
