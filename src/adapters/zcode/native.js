/**
 * ZCode 原生会话源（官方 SQLite）
 *
 * 与 rollout 文件的事后视角不同，`~/.zcode/cli/db/db.sqlite` 是 ZCode 运行过程中的
 * **实时状态存储**：消息、文本/思考/工具 part、工具执行记录、todo、轮次状态都在这里，
 * 且 `part.time_updated` 在工具执行中就会刷新（实测毫秒级）。Mira 对未托管 ZCode 的
 * 观察就是读这份库。
 *
 * 本模块只读、幂等、按 sessionId 查询（所有查询都走官方索引），不做任何写入。
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { zcodeDbPath } from '../../paths.js';
import { contextWindowFor } from '../../session-utils.js';
import { summarizeToolValue, normalizeToolStatus } from '../tool.js';
import { parseZCodePermission } from './mode.js';

export const ZCODE_DB_PATH = zcodeDbPath();

let db = null;

/** 只读打开官方库（与运行中的 ZCode 共存；失败返回 null，下次调用重试） */
function openDb() {
  if (db) return db;
  try {
    if (!existsSync(ZCODE_DB_PATH)) return null;
    db = new DatabaseSync(ZCODE_DB_PATH, { readOnly: true });
    return db;
  } catch {
    return null;
  }
}

function resetDb() {
  try { db?.close(); } catch {}
  db = null;
}

/** JSON 字符串 → 对象（损坏返回 null） */
function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

/** ZCode part/message 时间 → epoch ms */
function toMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

function messageTime(row, data) {
  const t = data?.time || {};
  return toMs(t.created ?? t.completed ?? t.updated) || toMs(row.time_created) || toMs(row.time_updated);
}

/** 工具状态 → 前端统一三态 */
/**
 * 读一个 ZCode 会话的实时快照（纯函数式：所有数据来自传入的 database，便于测试）。
 *
 * @param {DatabaseSync} database
 * @param {string} sessionId
 * @returns {object|null} NativeSession
 */
export function readZcodeNativeFromDb(database, sessionId) {
  if (!database || !sessionId) return null;

  const session = database
    .prepare('SELECT id, title, directory, permission, time_updated, time_archived FROM session WHERE id = ?')
    .get(sessionId);
  if (!session) return null;
  if (Number(session.time_archived) > 0) return null;

  // 最近若干条消息：倒序找最新的 user prompt / assistant 文本 / 思考 / 工具 / 用量
  const messages = database
    .prepare('SELECT id, sequence, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 24')
    .all(sessionId);
  const partStmt = database.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY sequence ASC');

  let lastUserText = '';
  let lastUserAt = 0;
  let lastAssistantText = '';
  let lastAssistantAt = 0;
  let thought = '';
  let thoughtAt = 0;
  let latestToolPart = null;
  let latestToolAt = 0;
  let lastTodoFromParts = null;
  let replyState = null;
  let replyStateAt = 0;
  let usageRaw = null;
  let modelId = '';
  let providerId = '';
  let newestAssistantSeen = false;

  for (const row of messages) {
    const data = parseJson(row.data);
    if (!data || data.synthetic === true || data.system === true) continue;
    const role = data.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const at = messageTime(row, data);

    if (role === 'user') {
      if (!lastUserText) {
        const parts = partStmt.all(row.id).map((p) => parseJson(p.data)).filter(Boolean);
        const text = parts
          .filter((p) => p.type === 'text' && typeof p.text === 'string' && !p.text.startsWith('<'))
          .map((p) => p.text)
          .join(' ')
          .trim();
        if (text) { lastUserText = text.slice(0, 240); lastUserAt = at; }
      }
    } else {
      // 最新一条 assistant 的 finish 决定本轮回复状态（即使它只有 tool part、没有文本）
      if (replyState == null) {
        replyStateAt = at;
        if (data.finish === 'tool-calls') replyState = 'running';
        else if (data.finish == null) replyState = 'running';
        else replyState = 'done';
      }
      // 最新一条 assistant 的时间（与是否有文本无关；不能只在"还没找到文本"时记，
      // 否则更旧的带文本消息会把时间覆盖回去）
      if (!newestAssistantSeen) { lastAssistantAt = at; newestAssistantSeen = true; }
      if (!modelId && data.modelId) modelId = data.modelId;
      if (!providerId && data.providerId) providerId = data.providerId;

      // 用量：取最新一条有真实 token 的 assistant 消息
      const t = data.tokens;
      if (!usageRaw && t && Number(t.input || 0) + Number(t.total || 0) > 0) {
        usageRaw = {
          inputTokens: t.input ?? null,
          outputTokens: t.output ?? null,
          totalTokens: t.total ?? ((Number(t.input || 0) + Number(t.output || 0)) || null),
          contextTokens: t.total ?? ((Number(t.input || 0) + Number(t.output || 0)) || null),
          cacheReadTokens: t.cache?.read ?? null,
          cacheCreateTokens: t.cache?.write ?? null,
          reasoningTokens: t.reasoning ?? null,
          maxTokens: contextWindowFor(data.modelId || modelId, data.providerId || providerId),
          sessionTotalTokens: null,
          cacheHitRate: null,
        };
        const denom = Number(t.input || 0) + Number(t.cache?.write || 0);
        usageRaw.cacheHitRate = denom > 0 ? Number(t.cache?.read || 0) / denom : null;
      }

      const parts = partStmt.all(row.id).map((p) => parseJson(p.data)).filter(Boolean);
      for (const p of parts) {
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim() && !lastAssistantText) {
          lastAssistantText = p.text.trim().slice(0, 240);
        }
        if (p.type === 'reasoning' && typeof p.text === 'string' && p.text.trim() && !thought) {
          thought = p.text.trim().slice(0, 240);
          thoughtAt = at;
        }
        if (p.type === 'tool' && at >= latestToolAt) {
          latestToolPart = p;
          latestToolAt = at;
        }
        // 兜底：TodoWrite 的入参里也有 todo（db todo 表是权威源，这里只做时序兜底）
        if (p.type === 'tool' && /todo/i.test(String(p.tool || ''))) {
          const input = parseJson(p.state?.input);
          if (Array.isArray(input?.todos) && !lastTodoFromParts) lastTodoFromParts = input.todos;
        }
      }
    }
  }

  // 旧轮次的 reasoning 不能冒充"当前在想什么"
  if (thoughtAt < lastUserAt) thought = '';

  // 工具执行记录（权威状态 + 耗时）
  let toolUsage = null;
  try {
    toolUsage = database
      .prepare('SELECT tool_name, status, started_at, completed_at, duration_ms, approval_status, cancelled_by_user, error_type, error_message FROM tool_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(sessionId) || null;
  } catch {}

  // 当前 todo（db 表是权威源）
  let todo = [];
  try {
    todo = database
      .prepare('SELECT content, status, priority FROM todo WHERE session_id = ? ORDER BY position ASC')
      .all(sessionId);
  } catch {}

  // 轮次终态（手动中断不发 hook，只有 turn_usage 知道）
  let turn = null;
  try {
    turn = database
      .prepare('SELECT status, cancelled_by_user, completed_at FROM turn_usage WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(sessionId) || null;
  } catch {}

  // 模型兜底：session 表没有 model 列，model_usage 最新一行就是当前模型
  if (!modelId) {
    try {
      modelId = database
        .prepare('SELECT model_id FROM model_usage WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
        .get(sessionId)?.model_id || '';
    } catch {}
  }

  const tool = buildTool(latestToolPart, toolUsage);
  const lastActivityAt = Math.max(lastUserAt, lastAssistantAt, 0) || 0;
  const activity = buildActivity(tool, replyState, lastUserAt, lastAssistantAt);

  // 启动回显状态：轮次终态比最后一条消息更新时，以 turn_usage 为准。
  // 手动中断/失败不写 model_io，回复状态会永远停在 running；只有轮次表能修正。
  let initialState = null;
  if (turn?.completed_at) {
    const completedAt = Number(turn.completed_at) || 0;
    if (completedAt >= lastActivityAt) {
      if (turn.status === 'cancelled') initialState = 'ended';
      else if (turn.status === 'error') initialState = 'error';
      else if (turn.status === 'completed') initialState = 'idle';
    }
  }

  return {
    provider: 'zcode',
    sessionId,
    cwd: session.directory || '',
    title: session.title || lastUserText || '', // 无官方标题时用最近一条用户输入兜底
    mode: parseZCodePermission(session.permission),
    model: modelId || '',
    usage: usageRaw,
    lastMessage: lastAssistantText,
    thought,
    tool,
    todo: lastTodoFromParts || todo,
    activity,
    replyState,
    replyStateAt,
    initialState,
    lastActivityAt,
    // 会话被打开/写入都会刷新 time_updated；作为廉价的变化信号
    signature: String(session.time_updated || ''),
  };
}

/** 最近一次工具 part + tool_usage → 统一 tool 对象 */
function buildTool(part, usage) {
  if (!part && !usage) return null;
  const st = parseJson(part?.state) || {};
  const status = normalizeToolStatus(usage?.status || st.status);
  const name = part?.tool || usage?.tool_name || '';
  const input = summarizeToolValue(st.input);
  const output = summarizeToolValue(st.output, 200);
  const error = st.error ? summarizeToolValue(st.error, 200) : (usage?.error_message || '');
  const startedAt = Number(usage?.started_at || st.time?.start || 0) || 0;
  const completedAt = Number(usage?.completed_at || st.time?.end || 0) || 0;
  const durationMs = usage?.duration_ms != null ? Number(usage.duration_ms) : (startedAt && completedAt ? completedAt - startedAt : null);
  if (!name && !input && !status) return null;
  return { name, status, input, output, error, startedAt, completedAt, durationMs };
}

/** 生成"当前在干什么"一行 */
function buildActivity(tool, replyState, lastUserAt, lastAssistantAt) {
  if (tool && tool.status === 'running') {
    return [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120);
  }
  if (lastUserAt && lastUserAt > lastAssistantAt) return '等待模型响应';
  if (replyState === 'running') return '思考中';
  return '';
}

/**
 * 列出最近有写入的 ZCode 会话（不含子代理/归档）。
 * 只返回轻量索引；内容由 readZcodeNative 按需读取。
 */
export function listZcodeNative({ since = 0, limit = 50 } = {}) {
  const database = openDb();
  if (!database) return [];
  try {
    const rows = database
      .prepare(`SELECT id, time_updated FROM session
                WHERE time_updated >= ?
                  AND id NOT LIKE 'sess_subagent_%'
                  AND COALESCE(time_archived, 0) = 0
                  AND EXISTS (SELECT 1 FROM message m WHERE m.session_id = session.id)
                ORDER BY time_updated DESC LIMIT ?`)
      .all(since, limit);
    return rows.map((r) => ({
      sessionId: r.id,
      provider: 'zcode',
      signature: String(r.time_updated || ''),
    }));
  } catch {
    resetDb();
    return [];
  }
}

/** 读一个 ZCode 会话（打开官方库） */
export function readZcodeNative(sessionId) {
  const database = openDb();
  if (!database) return null;
  try {
    return readZcodeNativeFromDb(database, sessionId);
  } catch {
    resetDb();
    return null;
  }
}
