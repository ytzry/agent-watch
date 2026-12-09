/**
 * 原生会话源的共用工具（无 provider 依赖）
 *  - 文件索引（目录扫描 + 5s 缓存）
 *  - JSONL / JSON 读取
 *  - 文本抽取（string / blocks / parts）
 *  - 时间归一（ISO / epoch ms / epoch ns / Antigravity datetime）
 *  - workspace_uris 解码
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { readFileTail } from '../session-utils.js';

/** 目录扫描器：返回匹配文件的绝对路径，带 5s 缓存（每轮只 stat 文件） */
export function makeFileLister(root, { recursive = true, match = () => true, ttl = 5000 } = {}) {
  let cache = { at: 0, files: [] };
  return function list() {
    if (Date.now() - cache.at < ttl) return cache.files;
    const files = [];
    const walk = (dir) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (recursive) walk(p);
        } else if (match(p.replace(/\\/g, '/'), e.name)) {
          files.push(p);
        }
      }
    };
    if (existsSync(root)) walk(root);
    cache = { at: Date.now(), files };
    return files;
  };
}

/** 读 JSONL 尾部并逐行解析（损坏行跳过）；返回对象数组 */
export function parseJsonl(filePath, maxBytes = 512 * 1024) {
  const body = readFileTail(filePath, maxBytes);
  const out = [];
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {}
  }
  return out;
}

/** 读一个 JSON 文件（失败返回 null） */
export function parseJsonFile(filePath) {
  try {
    const body = readFileTail(filePath, 8 * 1024 * 1024);
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** 任意消息 content → 纯文本（兼容 string / [{type:'text',text}] / parts / 嵌套 message） */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const x of content) {
      if (typeof x === 'string') parts.push(x);
      else if (x && typeof x === 'object') {
        if (typeof x.text === 'string') parts.push(x.text);
        else if (typeof x.content === 'string') parts.push(x.content);
        else if (x.parts) parts.push(textOf(x.parts));
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text.trim();
    if (typeof content.content === 'string') return content.content.trim();
    if (content.content || content.parts) return textOf(content.content ?? content.parts);
  }
  return '';
}

/** 从对象/数组/字符串里取数组（Antigravity workspace_uris / plan 等） */
export function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** 时间归一化 → epoch ms（支持 ISO / 'YYYY-MM-DD HH:mm:ss.SSS+00:00' / 秒 / 毫秒 / 纳秒 epoch） */
export function parseTime(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return 0;
    if (v > 1e15) return Math.round(v / 1e6); // 纳秒（Antigravity FTS）
    if (v > 1e12) return v; // 毫秒
    if (v > 1e9) return v * 1000; // 秒
    return v;
  }
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseTime(Number(s));
  // Antigravity: "2026-12-09 05:31:10.692634+00:00" → ISO；毫秒后多余精度裁掉
  const iso = (s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s).replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

/** file:// URI 列表 → 第一个本地路径（Antigravity workspace_uris） */
export function workspaceFromUris(v) {
  const arr = asArray(v);
  const uri = arr.find((x) => typeof x === 'string' && x.startsWith('file://')) || arr[0];
  if (typeof uri !== 'string' || !uri) return '';
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return uri.replace(/^file:\/\//, '');
  }
}

/** stat → 变化签名 */
export function signatureOf(st) {
  return `${st.mtimeMs}:${st.size}`;
}

/** 文件 basename（去扩展名）作为 sessionId 兜底 */
export function baseSessionId(filePath) {
  return path.basename(filePath).replace(/\.(jsonl?|db)$/i, '');
}
