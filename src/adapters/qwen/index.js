/**
 * Qwen Code 原生会话源
 *
 * 数据源：~/.qwen/projects/<encoded-cwd>/chats/<sessionId>.jsonl
 * 行结构（Mira 已验证）：{ type: 'user' | 'assistant', message: { parts | content }, model?, ... }
 * 没有 hook，纯观察：标题/最后消息/模型/回复状态；工具与 todo 有则解析、没有不显示。
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { contextWindowFor } from '../../session-utils.js';
import { summarizeToolValue } from '../tool.js';
import { makeFileLister, parseJsonl, textOf, parseTime, signatureOf } from '../native-utils.js';

const ROOT = path.join(homedir(), '.qwen', 'projects');
const listFiles = makeFileLister(ROOT, { recursive: true, match: (p) => p.includes('/chats/') && p.endsWith('.jsonl') });

/** Qwen 项目目录名 → cwd（与 Claude 的编码一致：/ → -，原 - → --） */
function decodeCwd(filePath) {
  const parts = filePath.replace(/\\/g, '/').split('/');
  const idx = parts.indexOf('projects');
  const encoded = idx >= 0 ? parts[idx + 1] : '';
  if (!encoded || !encoded.startsWith('-')) return '';
  const decoded = encoded.replace(/--/g, '\u0000').replace(/-/g, '/').replace(/\u0000/g, '-');
  return decoded.startsWith('/') ? decoded : `/${decoded}`;
}

function recordText(r) {
  return textOf(r?.message?.parts ?? r?.message?.content ?? r?.message ?? r?.content ?? r?.text);
}

/** 列最近有写入的 Qwen 会话 */
export function listQwenNative({ since = 0, limit = 50 } = {}) {
  const rows = [];
  for (const filePath of listFiles()) {
    try {
      const st = statSync(filePath);
      if (st.mtimeMs < since) continue;
      rows.push({
        sessionId: path.basename(filePath, '.jsonl'),
        provider: 'qwen',
        filePath,
        mtimeMs: st.mtimeMs,
        signature: signatureOf(st),
      });
    } catch {}
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows.slice(0, limit);
}

/** 读一个 Qwen 会话 → NativeSession */
export function readQwenNative(filePath, sessionId = '') {
  let st;
  try { st = statSync(filePath); } catch { return null; }
  const records = parseJsonl(filePath, 256 * 1024);
  let title = '';
  let lastUser = '';
  let lastAssistant = '';
  let model = '';
  let lastAt = 0;
  let lastRole = '';
  let thought = '';
  let tool = null;
  let todo = null;
  let usage = null;

  for (const r of records) {
    const at = parseTime(r.timestamp ?? r.time ?? r.createdAt ?? r.created_at);
    if (typeof r.model === 'string' && r.model.trim()) model = r.model.trim();
    const text = recordText(r);

    if (r.type === 'user') {
      if (text && !text.startsWith('<')) {
        if (!title) title = text.slice(0, 120);
        lastUser = text.slice(0, 240);
        lastAt = at || lastAt;
        lastRole = 'user';
      }
    } else if (r.type === 'assistant' || r.type === 'model' || r.type === 'gemini') {
      if (text) {
        lastAssistant = text.slice(0, 240);
        lastAt = at || lastAt;
        lastRole = 'assistant';
      }
    }

    // 思考块（不同版本可能在 message.parts 里）
    const parts = Array.isArray(r.message?.parts) ? r.message.parts : [];
    for (const p of parts) {
      if ((p?.type === 'thinking' || p?.type === 'reasoning') && typeof p.text === 'string' && p.text.trim()) {
        thought = p.text.trim().slice(0, 240);
      }
    }

    // 工具（有则解析；Qwen 旧版本没有）
    const toolName = r.tool_name || r.toolName || (r.type === 'tool_use' || r.type === 'tool_call' ? r.name || r.tool : '');
    if (toolName) {
      tool = {
        name: toolName,
        status: 'running',
        input: summarizeToolValue(r.parameters ?? r.args ?? r.input ?? r.arguments),
        output: '', error: '', startedAt: at, completedAt: 0, durationMs: null,
      };
      if (r.type === 'tool_result' || r.status === 'completed' || r.status === 'success') {
        tool.status = r.status === 'error' || r.status === 'failed' ? 'error' : 'done';
        tool.output = summarizeToolValue(r.output ?? r.result ?? r.content, 200);
        tool.completedAt = at;
        tool.durationMs = tool.startedAt && at ? at - tool.startedAt : null;
      }
      if (/todo|plan/i.test(toolName)) {
        const input = r.parameters ?? r.args ?? r.input ?? r.arguments;
        if (Array.isArray(input?.todos)) todo = input.todos;
      }
    }

    const u = r.usage || r.message?.usage;
    if (u && (u.input_tokens || u.input || u.inputTokens)) {
      usage = {
        inputTokens: u.input_tokens ?? u.input ?? u.inputTokens ?? null,
        outputTokens: u.output_tokens ?? u.output ?? u.outputTokens ?? null,
        totalTokens: u.total_tokens ?? u.total ?? u.totalTokens ?? null,
        contextTokens: u.input_tokens ?? u.input ?? u.inputTokens ?? null,
        maxTokens: contextWindowFor(model || undefined),
        sessionTotalTokens: null,
        cacheHitRate: null,
      };
    }
  }

  if (!title && !lastUser && !lastAssistant && !tool) return null;
  const replyState = lastRole === 'user' ? 'running' : lastRole === 'assistant' ? 'done' : null;
  const activity = tool?.status === 'running'
    ? [tool.name, tool.input].filter(Boolean).join(' · ').slice(0, 120)
    : (lastRole === 'user' ? '等待模型响应' : '');
  const lastActivityAt = lastAt || st.mtimeMs;

  return {
    provider: 'qwen',
    sessionId: sessionId || path.basename(filePath, '.jsonl'),
    cwd: decodeCwd(filePath),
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
    replyStateAt: lastAt || st.mtimeMs,
    lastActivityAt,
  };
}

export default {
  name: 'qwen',
  displayName: 'Qwen Code',
  logo: 'generic',
  normalize() { return null; }, // 无 hook，纯原生源观察
  native: {
    list: listQwenNative,
    read: (_sessionId, row) => (row?.filePath ? readQwenNative(row.filePath, _sessionId) : null),
    watchPaths() {
      return [{ path: ROOT, recursive: true }];
    },
  },
};
