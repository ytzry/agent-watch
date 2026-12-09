/**
 * ZCode 权限模式归一化（纯函数，无依赖）
 *
 * 单独成文件是为了避免循环依赖：
 *   adapters/zcode/native.js ←→ scanner.js 都需要它，
 *   而 scanner.js 会间接导入 adapters/index.js。
 */

/** ZCode 权限模式字符串 → 归一化 mode（plan / auto / acceptEdits / bypass / ask，未知保留原值） */
export function normalizeZcodeMode(raw) {
  if (!raw) return null;
  const m = String(raw).toLowerCase();
  if (m.includes('plan')) return 'plan';
  if (m.includes('auto')) return 'auto';
  if (m.includes('accept')) return 'acceptEdits';
  if (m.includes('bypass') || m.includes('dontask') || m.includes('yolo')) return 'bypass';
  // build = 自动构建/执行（实测 db permission 常见 {"mode":"build"}）
  if (m.includes('build')) return 'auto';
  if (m.includes('ask') || m.includes('default') || m.includes('manual')) return 'ask';
  return raw;
}

/** db session.permission（JSON 字符串，如 {"mode":"build"}）→ 归一化 mode */
export function parseZCodePermission(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed.mode === 'string') return normalizeZcodeMode(parsed.mode);
  } catch {}
  return null;
}
