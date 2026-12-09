/**
 * hook 写入入口的可选 token 鉴权
 *
 * 设计取舍：
 *  - token 为空 → 一律放行（保持旧行为，单机/无鉴权部署完全不受影响）。
 *  - token 非空 → 只保护 /api/hooks/*（写入入口）；静态页 / /api/state / WS 不校验，
 *    否则手机看板也得带 token，体验不可接受。
 *  - 支持三种传递方式：Authorization: Bearer、X-AW-Token、?token=（curl hook 在
 *    Windows cmd 下加 header 引号极易踩坑，query 最稳）。
 *  - 比较用 timingSafeEqual，避免 token 长度/前缀被时序侧信道探测。
 */
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

/** 大小写不敏感取 header（Node 的 IncomingHttpHeaders 已是小写，但测试/别处可能传原样键） */
function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const v = headers[key];
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
    return typeof v === 'string' ? v : '';
  }
  return '';
}

function safeEqual(a, b) {
  if (!a || !b) return false; // 空值永远不通过（防 ?token= 空串绕过）
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 从请求 URL（相对或绝对）取 ?token=；解析失败按无 token 处理 */
function queryToken(url) {
  try {
    return new URL(String(url || ''), 'http://localhost').searchParams.get('token') || '';
  } catch {
    return '';
  }
}

/**
 * 纯鉴权判定（不依赖 express，便于测试）
 * @param {object} headers 请求头（大小写不敏感）
 * @param {string} url     请求 URL（req.originalUrl / req.url，可带 query）
 * @param {string} token   服务端配置的 token；空 = 不鉴权
 * @returns {boolean}
 */
export function isAuthorized(headers, url, token) {
  const expected = String(token ?? '').trim();
  if (!expected) return true; // 未配置 token：向后兼容，全部放行

  // 1) Authorization: Bearer <token>
  const auth = headerValue(headers, 'authorization').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer && safeEqual(bearer[1].trim(), expected)) return true;

  // 2) X-AW-Token: <token>
  if (safeEqual(headerValue(headers, 'x-aw-token').trim(), expected)) return true;

  // 3) ?token=<token>
  if (safeEqual(queryToken(url).trim(), expected)) return true;

  return false;
}

/**
 * 把 token 追加到 hook URL（query 方式）。安装脚本与 doctor 共用，保证两边生成一致。
 * 已带 query 时用 & 追加。
 */
export function appendToken(url, token) {
  const expected = String(token ?? '').trim();
  if (!expected) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx === -1 ? url : url.slice(0, hashIdx);
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx);
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(expected)}${hash}`;
}

/**
 * 生成 requireHookToken 中间件。
 * @param {string|(() => string)} tokenOrGetter 固定 token，或每次请求读取的函数
 */
export function createRequireHookToken(tokenOrGetter) {
  const readToken = typeof tokenOrGetter === 'function' ? tokenOrGetter : () => tokenOrGetter;
  return function requireHookToken(req, res, next) {
    const token = String(readToken() ?? '').trim();
    if (!token) return next(); // 未配置：不改变现有行为
    const url = req.originalUrl || req.url || '';
    if (isAuthorized(req.headers, url, token)) return next();
    res.set?.('WWW-Authenticate', 'Bearer, X-AW-Token');
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  };
}

/** 默认中间件：延迟读取 config.authToken（启动后改配置也能生效，测试也好替换） */
export const requireHookToken = createRequireHookToken(() => config.authToken);
