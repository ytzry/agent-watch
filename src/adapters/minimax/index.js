/**
 * MiniMax Code 原生会话源
 *
 * 数据源：$MINIMAX_DATA_DIR / $MAVIS_DATA_DIR（默认 ~/.minimax）
 *  - v2/sqlite/runtime-state.sqlite → local_runtime_sessions
 *      session_id / workspace_dir / title / created_at_ms / updated_at_ms /
 *      parent_session_id / history_relative_dir / archived / visibility
 *  - v2/sessions/<history_relative_dir>/messages.jsonl → 会话消息
 *
 * 无 hook，纯观察；30s 内有写入视为 running（Mira 同口径）。
 */
import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import path from 'node:path';
import { summarizeToolValue } from '../tool.js';
import { parseJsonl, textOf, parseTime, baseSessionId } from '../native-utils.js';

const RUNNING_WINDOW_MS = 30 * 1000;

export function miniMaxDataDir() {
  return process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim() || path.join(homedir(), '.minimax');
}

function dbPathOf(dataDir = miniMaxDataDir()) {
  return path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
}

let db = null;
function openDb() {
  if (db) return db;
  try {
    const p = dbPathOf();
    if (!existsSync(p)) return null;
    db = new DatabaseSync(p, { readOnly: true });
    return db;
  } catch {
    return null;
  }
}
function resetDb() {
  try { db?.close(); } catch {}
  db = null;
}

/** 从 DB 列会话（纯函数，便于测试） */
export function listMiniMaxFromDb(database, { since = 0, limit = 50, dataDir = miniMaxDataDir() } = {}) {
  let rows;
  try {
    rows = database.prepare('SELECT * FROM local_runtime_sessions').all();
  } catch {
    return [];
  }
  return rows
    .filter((r) => typeof r.session_id === 'string' && typeof r.workspace_dir === 'string')
    .filter((r) => r.parent_session_id == null)
    .filter((r) => !r.archived)
    .filter((r) => r.visibility !== 'hidden')
    .filter((r) => Number(r.updated_at_ms || 0) >= since)
    .sort((a, b) => Number(b.updated_at_ms || 0) - Number(a.updated_at_ms || 0))
    .slice(0, limit)
    .map((r) => ({
      sessionId: r.session_id,
      provider: 'minimax',
      dataDir,
      historyRelativeDir: r.history_relative_dir || '',
      mtimeMs: Number(r.updated_at_ms || 0),
      signature: String(r.updated_at_ms || ''),
    }));
}

function messagesPath(dataDir, relativeDir) {
  if (!relativeDir || path.isAbsolute(relativeDir) || relativeDir.split(/[\\/]/).includes('..')) return null;
  const p = path.join(dataDir, 'v2', 'sessions', relativeDir, 'messages.jsonl');
  try { return existsSync(p) ? p : null; } catch { return null; }
}

/** 从 DB 读一个会话（纯函数，便于测试） */
export function readMiniMaxFromDb(database, sessionId, { dataDir = miniMaxDataDir() } = {}) {
  let row;
  try {
    row = database.prepare('SELECT * FROM local_runtime_sessions WHERE session_id = ?').get(sessionId);
  } catch {
    return null;
  }
  if (!row) return null;

  const file = messagesPath(dataDir, row.history_relative_dir);
  const records = file ? parseJsonl(file, 512 * 1024) : [];
  let lastUser = '';
  let lastAssistant = '';
  let lastAt = 0;
  let lastEvent = '';
  let thought = '';
  let todo = null;
  let usage = null;
  const tools = new Map();
  let currentToolId = null;

  for (const r of records) {
    const at = parseTime(r.timestamp ?? r.time ?? r.createdAt ?? r.created_at);
    const msg = r.message || r;
    const role = r.role || msg.role || (r.type === 'user' ? 'user' : r.type === 'assistant' ? 'assistant' : '');
    const isMessage = role === 'user' || role === 'assistant' || r.type === 'message';
    const text = isMessage ? textOf(msg.content ?? msg.parts ?? msg.text ?? r.content) : '';
    if (isMessage && role === 'user') {
      if (text && !text.startsWith('<')) {
        lastUser = text.slice(0, 240);
        lastAt = at || lastAt;
        lastEvent = 'user';
      }
      continue;
    }
    if (isMessage && role === 'assistant') {
      if (text) {
        lastAssistant = text.slice(0, 240);
        lastAt = at || lastAt;
        lastEvent = 'assistant';
      }
      continue;
    }
    if (r.type === 'tool_use' || r.type === 'tool_call' || r.type === 'tool.call') {
      const id = String(r.tool_call_id || r.toolCallId || r.id || '').trim();
      const name = String(r.tool_name || r.name || r.tool || 'tool');
      const input = r.parameters ?? r.args ?? r.input ?? {};
      if (id) {
        tools.set(id, {
          name, status: 'running', input: summarizeToolValue(input),
          output: '', error: '', startedAt: at, completedAt: 0, durationMs: null,
        });
        currentToolId = id;
      }
      if (/todo|plan/i.test(name) && Array.isArray(input?.todos)) todo = input.todos;
      lastEvent = 'tool';
      continue;
    }
    if (r.type === 'tool_result' || r.type === 'tool.result') {
      const id = String(r.tool_call_id || r.toolCallId || r.id || '').trim();
      const t = tools.get(id);
      if (t) {
        t.status = r.status === 'error' || r.is_error ? 'error' : 'done';
        t.output = summarizeToolValue(r.output ?? r.result ?? r.content, 200);
        t.error = t.status === 'error' ? t.output : '';
        t.completedAt = at;
        t.durationMs = t.startedAt && at ? at - t.startedAt : null;
      }
      lastEvent = 'tool';
      continue;
    }
    if ((r.type === 'thinking' || r.type === 'reasoning') && typeof r.text === 'string') {
      thought = r.text.trim().slice(0, 240);
    }
    const u = r.usage || msg.usage;
    if (u && Number(u.input ?? u.input_tokens ?? 0) > 0) {
      const input = Number(u.input ?? u.input_tokens ?? 0);
      const output = Number(u.output ?? u.output_tokens ?? 0);
      usage = {
        inputTokens: input || null, outputTokens: output || null,
        totalTokens: Number(u.total ?? u.total_tokens ?? input + output) || null,
        contextTokens: Number(u.total ?? u.total_tokens ?? input + output) || null,
        maxTokens: null, sessionTotalTokens: null, cacheHitRate: null,
      };
    }
  }

  const updatedMs = Number(row.updated_at_ms || 0);
  const lastActivityAt = lastAt || updatedMs;
  const tool = currentToolId ? tools.get(currentToolId) : (tools.size ? [...tools.values()][tools.size - 1] : null);
  const recent = updatedMs > 0 && Date.now() - updatedMs < RUNNING_WINDOW_MS;
  const replyState = lastEvent === 'user' || lastEvent === 'tool' || recent ? 'running'
    : (lastEvent === 'assistant' ? 'done' : null);
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastEvent === 'user' ? '等待模型响应' : (replyState === 'running' ? '思考中' : ''));

  return {
    provider: 'minimax',
    sessionId,
    cwd: row.workspace_dir || '',
    title: row.title || lastUser || '',
    mode: null,
    model: '',
    usage,
    lastMessage: lastAssistant || lastUser,
    thought,
    tool,
    todo,
    activity,
    replyState,
    replyStateAt: lastAt || updatedMs,
    lastActivityAt,
  };
}

/** 列最近有写入的 MiniMax 会话 */
export function listMiniMaxNative({ since = 0, limit = 50 } = {}) {
  const database = openDb();
  if (!database) return [];
  try {
    return listMiniMaxFromDb(database, { since, limit });
  } catch {
    resetDb();
    return [];
  }
}

/** 读一个 MiniMax 会话 */
export function readMiniMaxNative(sessionId, row = {}) {
  const database = openDb();
  if (!database) return null;
  try {
    return readMiniMaxFromDb(database, sessionId, { dataDir: row.dataDir || miniMaxDataDir() });
  } catch {
    resetDb();
    return null;
  }
}

export default {
  name: 'minimax',
  displayName: 'MiniMax Code',
  logo: 'generic',
  normalize() { return null; },
  native: {
    list: listMiniMaxNative,
    read: (sessionId, row) => readMiniMaxNative(sessionId, row),
    watchPaths() {
      const dataDir = miniMaxDataDir();
      const dbPath = dbPathOf(dataDir);
      return [
        { path: dbPath, recursive: false },
        { path: `${dbPath}-wal`, recursive: false },
        { path: path.join(dataDir, 'v2', 'sessions'), recursive: true },
      ];
    },
  },
};
