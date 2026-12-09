/**
 * Gemini CLI 原生会话源
 *
 * 数据源：~/.gemini/tmp/<projectHash>/chats/session-*.json(l)
 *  - .json  : { sessionId, messages:[{type:'user'|'model'|'assistant', content}], lastUpdated, ... }
 *  - .jsonl : 逐行记录（init / message / tool_use / tool_result / result / error）
 * 项目路径映射：~/.gemini/projects.json → { projects: { <hash>: <path> } }
 *
 * 无 hook，纯观察；有工具/token 事件时一并解析。
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { contextWindowFor } from '../../session-utils.js';
import { summarizeToolValue } from '../tool.js';
import { makeFileLister, parseJsonl, parseJsonFile, textOf, parseTime, signatureOf, baseSessionId } from '../native-utils.js';

const GEMINI_HOME = path.join(homedir(), '.gemini');
const TMP = path.join(GEMINI_HOME, 'tmp');
const PROJECTS_FILE = path.join(GEMINI_HOME, 'projects.json');
const listFiles = makeFileLister(TMP, {
  recursive: true,
  match: (p, name) => p.includes('/chats/') && name.startsWith('session-') && (name.endsWith('.json') || name.endsWith('.jsonl')),
});

let projectsCache = { at: 0, map: {} };
function geminiProjects() {
  if (Date.now() - projectsCache.at < 5000) return projectsCache.map;
  const file = PROJECTS_FILE;
  let map = {};
  try {
    if (existsSync(file)) {
      const obj = parseJsonFile(file);
      const projects = obj?.projects;
      if (projects && typeof projects === 'object' && !Array.isArray(projects)) map = projects;
    }
  } catch {}
  projectsCache = { at: Date.now(), map };
  return map;
}

function projectHash(filePath) {
  const parts = filePath.replace(/\\/g, '/').split('/');
  const idx = parts.indexOf('tmp');
  return idx >= 0 ? parts[idx + 1] : '';
}

function cwdOf(filePath) {
  const hash = projectHash(filePath);
  const map = geminiProjects();
  return (hash && map[hash]) || '';
}

function sessionIdOf(filePath, meta, records) {
  if (meta?.sessionId) return String(meta.sessionId);
  for (const r of records) {
    if (r?.type === 'init' && r.session_id) return String(r.session_id);
    if (r?.sessionId) return String(r.sessionId);
  }
  const base = baseSessionId(filePath);
  return base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1] || base;
}

/** 列最近有写入的 Gemini 会话 */
export function listGeminiNative({ since = 0, limit = 50 } = {}) {
  const rows = [];
  for (const filePath of listFiles()) {
    try {
      const st = statSync(filePath);
      if (st.mtimeMs < since) continue;
      rows.push({
        sessionId: baseSessionId(filePath),
        provider: 'gemini',
        filePath,
        mtimeMs: st.mtimeMs,
        signature: signatureOf(st),
      });
    } catch {}
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

/** 读一个 Gemini 会话 → NativeSession */
export function readGeminiNative(filePath, fallbackSessionId = '') {
  let st;
  try { st = statSync(filePath); } catch { return null; }
  const isJson = filePath.endsWith('.json');
  let meta = null;
  let records;
  if (isJson) {
    meta = parseJsonFile(filePath);
    if (!meta) return null;
    records = Array.isArray(meta.messages) ? meta.messages : [meta];
  } else {
    records = parseJsonl(filePath, 512 * 1024);
  }

  let title = '';
  let lastUser = '';
  let lastAssistant = '';
  let model = '';
  let lastAt = 0;
  let lastEvent = '';
  let thought = '';
  let todo = null;
  let usage = null;
  const tools = new Map();
  let currentToolId = null;

  for (const r of records) {
    const at = parseTime(r.timestamp ?? r.time ?? r.createdAt ?? r.lastUpdated);
    if (typeof r.model === 'string' && r.model.trim()) model = r.model.trim();

    if (r.type === 'init') {
      if (r.model) model = r.model;
      lastEvent = 'init';
      continue;
    }

    const role = r.role || (r.type === 'user' ? 'user' : (r.type === 'model' || r.type === 'assistant' || r.type === 'gemini' ? 'assistant' : ''));
    const isMessage = r.type === 'message' || r.type === 'user' || r.type === 'model' || r.type === 'assistant' || r.type === 'gemini';
    const text = isMessage ? textOf(r.content ?? r.message ?? r.text) : '';

    if (isMessage && role === 'user') {
      if (text && !text.startsWith('<')) {
        if (!title) title = text.slice(0, 120);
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

    if (r.type === 'thought' || r.type === 'reasoning') {
      const t = textOf(r.content ?? r.text ?? r.message);
      if (t) thought = t.slice(0, 240);
      continue;
    }

    if (r.type === 'tool_use' || r.type === 'tool_call') {
      const id = String(r.tool_id || r.id || '').trim();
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

    if (r.type === 'tool_result') {
      const id = String(r.tool_id || r.id || '').trim();
      const t = tools.get(id);
      if (t) {
        t.status = r.status === 'error' || r.status === 'failure' || r.is_error === true || r.error ? 'error' : 'done';
        t.output = summarizeToolValue(r.output ?? r.error ?? r.content ?? r.result, 200);
        t.error = t.status === 'error' ? t.output : '';
        t.completedAt = at;
        t.durationMs = t.startedAt && at ? at - t.startedAt : null;
      }
      lastEvent = 'tool';
      continue;
    }

    if (r.type === 'result') {
      const stats = r.stats || {};
      const input = Number(stats.input ?? stats.input_tokens ?? 0);
      const output = Number(stats.output ?? stats.output_tokens ?? 0);
      const cached = Number(stats.cached ?? stats.cached_tokens ?? 0);
      if (input + output + cached > 0) {
        const context = input + cached;
        usage = {
          inputTokens: input || null,
          outputTokens: output || null,
          totalTokens: context || null,
          contextTokens: context || null,
          cacheReadTokens: cached || null,
          maxTokens: contextWindowFor(model || undefined),
          sessionTotalTokens: null,
          cacheHitRate: context > 0 ? cached / context : null,
        };
      }
      lastEvent = 'done';
      continue;
    }

    if (r.type === 'error') {
      lastEvent = 'done';
    }
  }

  // .json 元数据里的时间兜底
  const metaTime = parseTime(meta?.lastUpdated ?? meta?.startTime ?? meta?.createdAt);
  const lastActivityAt = lastAt || metaTime || st.mtimeMs;
  const tool = currentToolId ? tools.get(currentToolId) : (tools.size ? [...tools.values()][tools.size - 1] : null);
  const replyState = lastEvent === 'user' || lastEvent === 'tool' ? 'running' : lastEvent === 'assistant' || lastEvent === 'done' ? 'done' : null;
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastEvent === 'user' ? '等待模型响应' : (replyState === 'running' ? '思考中' : ''));
  if (!title && !lastUser && !lastAssistant && !tool) return null;

  return {
    provider: 'gemini',
    sessionId: sessionIdOf(filePath, meta, records) || fallbackSessionId,
    cwd: cwdOf(filePath),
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
    replyStateAt: lastAt || metaTime || 0,
    lastActivityAt,
  };
}

export default {
  name: 'gemini',
  displayName: 'Gemini CLI',
  logo: 'generic',
  normalize() { return null; },
  native: {
    list: listGeminiNative,
    read: (_sessionId, row) => (row?.filePath ? readGeminiNative(row.filePath, _sessionId) : null),
    watchPaths() {
      return [
        { path: TMP, recursive: true }, // <hash>/chats/session-*
        { path: PROJECTS_FILE, recursive: false }, // hash → 项目路径映射
      ];
    },
  },
};
