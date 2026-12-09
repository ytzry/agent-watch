/**
 * Kimi Code 原生会话源
 *
 * 数据源：$KIMI_CODE_HOME（默认 ~/.kimi-code）/sessions/<sessionId>/
 *  - wire.jsonl : 事件流（turn.prompt / llm.request / context.append_message /
 *                 tool.call / tool.result / turn.completed / turn.failed / content.part）
 *  - state.json : 会话元数据（title / cwd / model / createdAt / updatedAt）
 *  - session_index.jsonl : sessionId → sessionDir 索引（可选）
 *
 * 无 hook，纯观察；工具/思考有则解析。
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { summarizeToolValue } from '../tool.js';
import { makeFileLister, parseJsonl, parseJsonFile, textOf, parseTime, signatureOf } from '../native-utils.js';

const ROOT = process.env.KIMI_CODE_HOME?.trim() || path.join(homedir(), '.kimi-code');
const listFiles = makeFileLister(ROOT, { recursive: true, match: (p, name) => name === 'wire.jsonl' });

function readState(sessionDir) {
  const file = path.join(sessionDir, 'state.json');
  if (!existsSync(file)) return {};
  return parseJsonFile(file) || {};
}

function sessionDirOf(wirePath) {
  return path.dirname(wirePath);
}

function messageText(record) {
  const msg = record?.message || record;
  return textOf(msg?.content ?? msg?.parts ?? msg?.text);
}

/** 列最近有写入的 Kimi 会话 */
export function listKimiNative({ since = 0, limit = 50 } = {}) {
  const rows = [];
  for (const filePath of listFiles()) {
    try {
      const st = statSync(filePath);
      if (st.mtimeMs < since) continue;
      const sessionId = path.basename(sessionDirOf(filePath));
      rows.push({
        sessionId,
        provider: 'kimi',
        filePath,
        mtimeMs: st.mtimeMs,
        signature: signatureOf(st),
      });
    } catch {}
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

/** 读一个 Kimi 会话 → NativeSession */
export function readKimiNative(wirePath, fallbackSessionId = '') {
  let st;
  try { st = statSync(wirePath); } catch { return null; }
  const sessionDir = sessionDirOf(wirePath);
  const state = readState(sessionDir);
  const records = parseJsonl(wirePath, 512 * 1024);

  let title = typeof state.title === 'string' ? state.title : '';
  let lastUser = '';
  let lastAssistant = '';
  let model = typeof state.model === 'string' ? state.model : '';
  let lastAt = 0;
  let lastEvent = '';
  let thought = '';
  let todo = null;
  const tools = new Map();
  let currentToolId = null;
  let usage = null;

  for (const r of records) {
    const at = parseTime(r.timestamp ?? r.time ?? r.createdAt ?? r.created_at);
    if (typeof r.model === 'string' && r.model.trim()) model = r.model.trim();

    if (r.type === 'turn.prompt') {
      const text = textOf(r.prompt ?? r.text ?? r.content ?? r.message).slice(0, 240);
      if (text && !text.startsWith('<')) {
        if (!title) title = text.slice(0, 120);
        lastUser = text;
        lastAt = at || lastAt;
        lastEvent = 'user';
      }
      continue;
    }

    if (r.type === 'llm.request') {
      if (r.model) model = r.model;
      if (lastEvent !== 'user') lastEvent = 'assistant';
      continue;
    }

    if (r.type === 'context.append_message') {
      const msg = r.message || {};
      const role = msg.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = messageText(r);
      if (!text) continue;
      if (role === 'user') {
        if (text.startsWith('<system-reminder>') || msg.origin?.kind === 'injection') continue;
        if (!title) title = text.slice(0, 120);
        lastUser = text.slice(0, 240);
        lastEvent = 'user';
      } else {
        lastAssistant = text.slice(0, 240);
        lastEvent = 'assistant';
      }
      lastAt = at || lastAt;
      // 思考块
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if ((b?.type === 'thinking' || b?.type === 'reasoning') && typeof b.text === 'string' && b.text.trim()) {
          thought = b.text.trim().slice(0, 240);
        }
      }
      continue;
    }

    if (r.type === 'content.part') {
      const part = r.part || {};
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        lastAssistant = part.text.trim().slice(0, 240);
        lastEvent = 'assistant';
        lastAt = at || lastAt;
      } else if ((part.type === 'thinking' || part.type === 'reasoning') && typeof part.text === 'string' && part.text.trim()) {
        thought = part.text.trim().slice(0, 240);
      }
      continue;
    }

    if (r.type === 'tool.call') {
      const id = String(r.toolCallId ?? r.tool_call_id ?? r.id ?? '').trim();
      const name = String(r.name ?? r.tool ?? 'tool');
      const input = r.args ?? r.arguments ?? r.input ?? {};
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

    if (r.type === 'tool.result') {
      const id = String(r.toolCallId ?? r.tool_call_id ?? r.id ?? '').trim();
      const t = tools.get(id);
      if (t) {
        t.status = r.error ? 'error' : 'done';
        t.output = summarizeToolValue(r.result ?? r.output ?? r.error, 200);
        t.error = r.error ? t.output : '';
        t.completedAt = at;
        t.durationMs = t.startedAt && at ? at - t.startedAt : null;
      }
      lastEvent = 'tool';
      continue;
    }

    if (r.type === 'turn.completed') { lastEvent = 'done'; lastAt = at || lastAt; }
    else if (r.type === 'turn.failed') { lastEvent = 'done'; lastAt = at || lastAt; }

    const u = r.usage || r.message?.usage || r.response?.usage;
    if (u && Number(u.input ?? u.input_tokens ?? u.prompt_tokens ?? 0) > 0) {
      const input = Number(u.input ?? u.input_tokens ?? u.prompt_tokens ?? 0);
      const output = Number(u.output ?? u.output_tokens ?? u.completion_tokens ?? 0);
      usage = {
        inputTokens: input || null,
        outputTokens: output || null,
        totalTokens: Number(u.total ?? u.total_tokens ?? input + output) || null,
        contextTokens: Number(u.total ?? u.total_tokens ?? input + output) || null,
        maxTokens: null,
        sessionTotalTokens: null,
        cacheHitRate: null,
      };
    }
  }

  const stateTime = parseTime(state.updatedAt ?? state.updated_at ?? state.createdAt ?? state.created_at);
  const lastActivityAt = lastAt || stateTime || st.mtimeMs;
  const tool = currentToolId ? tools.get(currentToolId) : (tools.size ? [...tools.values()][tools.size - 1] : null);
  const replyState = lastEvent === 'user' || lastEvent === 'tool' ? 'running' : lastEvent === 'assistant' || lastEvent === 'done' ? 'done' : null;
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastEvent === 'user' ? '等待模型响应' : (replyState === 'running' ? '思考中' : ''));
  if (!title && !lastUser && !lastAssistant && !tool) return null;

  return {
    provider: 'kimi',
    sessionId: typeof state.sessionId === 'string' ? state.sessionId : (fallbackSessionId || path.basename(sessionDir)),
    cwd: typeof state.cwd === 'string' ? state.cwd : (typeof state.workdir === 'string' ? state.workdir : ''),
    title: title || lastUser || '',
    mode: null,
    model,
    usage,
    lastMessage: lastAssistant || lastUser,
    thought,
    tool,
    todo,
    activity,
    replyState,
    replyStateAt: lastAt || stateTime || 0,
    lastActivityAt,
  };
}

export default {
  name: 'kimi',
  displayName: 'Kimi Code',
  logo: 'generic',
  normalize() { return null; },
  native: {
    list: listKimiNative,
    read: (_sessionId, row) => (row?.filePath ? readKimiNative(row.filePath, _sessionId) : null),
    watchPaths() {
      return [{ path: ROOT, recursive: true }];
    },
  },
};
