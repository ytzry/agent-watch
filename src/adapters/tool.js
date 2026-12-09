/**
 * 工具调用展示的共用工具函数（三家 adapter 共用）
 */

/** 工具入参/结果/错误 → 一行可读摘要 */
export function summarizeToolValue(v, max = 160) {
  if (v == null) return '';
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim().slice(0, max);
  if (typeof v !== 'object') return String(v).slice(0, max);
  if (Array.isArray(v?.todos)) return `${v.todos.length} 项待办`;
  if (Array.isArray(v?.plan)) return `${v.plan.length} 步计划`;
  const pick =
    v.cmd ?? v.command ?? v.description ?? v.file_path ?? v.path ?? v.query ?? v.prompt ?? v.url ??
    v.content ?? v.text ?? v.message ?? v.stdout ?? v.output ?? v.pattern;
  const s = typeof pick === 'string' ? pick : JSON.stringify(v);
  return String(s).replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 各家工具状态 → 前端统一三态 */
export function normalizeToolStatus(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'error' || s === 'failed' || s === 'failure') return 'error';
  if (s === 'running' || s === 'pending' || s === 'started' || s === 'in_progress') return 'running';
  if (s === 'completed' || s === 'done' || s === 'success') return 'done';
  return s || '';
}
