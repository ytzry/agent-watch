/**
 * 文件变化提示（fs.watch 封装）
 *
 * 目的：给原生会话引擎提供"官方存储刚被写入"的低延迟信号，替代纯轮询的固定延迟。
 * 职责很窄：
 *   - sync(paths) 幂等：只为**尚未监听且存在**的路径创建 fs.watch；
 *     路径不存在就跳过（下次 sync 再试，覆盖"会话目录后来才创建"的情况）
 *   - 事件（change / rename）经 debounce 合并后只回调一次 onHint
 *   - watcher 出错或关闭时移除记录，避免泄漏；同一路径不会重复监听
 *
 * 注意：fs.watch 只是**提示**，不是可靠事件源（可能丢事件、合并事件）。
 * 调用方必须保留轮询兜底；本模块的所有异常都吞掉，只做限频日志。
 */
import { existsSync, watch } from 'node:fs';

export const MAX_WATCH_PATHS = 32;
export const DEFAULT_DEBOUNCE_MS = 120;
const LOG_INTERVAL_MS = 60_000;

/**
 * @param {object} opts
 * @param {() => void} [opts.onHint] 文件变化（debounce 后）回调
 * @param {number} [opts.debounceMs] 合并窗口，默认 120ms
 * @param {{warn?: Function}} [opts.logger] 日志器（默认 console）
 */
export function createWatchHints({ onHint, debounceMs = DEFAULT_DEBOUNCE_MS, logger = console } = {}) {
  /** path -> fs.FSWatcher */
  const watchers = new Map();
  /** key -> 上次日志时间（限频） */
  const lastLogAt = new Map();
  let timer = null;
  let closed = false;

  function logRateLimited(key, err) {
    const now = Date.now();
    if (now - (lastLogAt.get(key) || 0) < LOG_INTERVAL_MS) return;
    lastLogAt.set(key, now);
    try {
      logger?.warn?.(`[watch-hints] ${key}: ${err?.message || err}`);
    } catch {}
  }

  function scheduleHint() {
    if (closed || timer) return; // 窗口内合并事件；不重置窗口，避免流式写入把提示无限推迟
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      try {
        onHint?.();
      } catch (err) {
        logRateLimited('onHint', err);
      }
    }, Math.max(0, Number(debounceMs) || 0));
    timer.unref?.();
  }

  function remove(path, watcher) {
    if (watchers.get(path) === watcher) watchers.delete(path);
  }

  function add(path, recursive) {
    if (closed || watchers.has(path) || watchers.size >= MAX_WATCH_PATHS) return;
    try {
      if (!existsSync(path)) return; // 下次 sync 再试
    } catch {
      return;
    }
    let watcher;
    try {
      watcher = watch(path, { recursive }, () => scheduleHint());
    } catch (err) {
      // 目录不存在 / 平台不支持 recursive / fd 耗尽……都不影响启动，靠轮询兜底
      logRateLimited(`watch:${path}`, err);
      return;
    }
    watcher.on('error', (err) => {
      remove(path, watcher);
      try { watcher.close(); } catch {}
      logRateLimited(`error:${path}`, err);
    });
    watcher.on('close', () => remove(path, watcher));
    watchers.set(path, watcher);
  }

  /**
   * 同步监听集合（幂等）。
   * @param {Array<string|{path: string, recursive?: boolean}>} paths
   *   字符串数组默认递归；对象用显式 recursive（缺省 false）。
   */
  function sync(paths) {
    if (closed) return;
    const list = Array.isArray(paths) ? paths : paths ? [paths] : [];
    for (const entry of list) {
      if (entry == null) continue;
      let path;
      let recursive;
      if (typeof entry === 'string') {
        path = entry;
        recursive = true;
      } else if (typeof entry === 'object' && typeof entry.path === 'string') {
        path = entry.path;
        recursive = !!entry.recursive;
      } else {
        continue;
      }
      if (!path) continue;
      add(path, recursive);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const [path, watcher] of watchers) {
      watchers.delete(path);
      try { watcher.close(); } catch {}
    }
    watchers.clear();
    lastLogAt.clear();
  }

  return {
    sync,
    close,
    /** 当前监听数量（测试/诊断用） */
    get size() {
      return watchers.size;
    },
  };
}
