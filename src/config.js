/** 正数环境变量（非法/缺失回退默认值） */
function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig() {
  // 默认 8799：本机 8787 被 ace MCP 服务占用（ZCode 的 IDE 上下文工具），避免冲突
  const port = Number(process.env.AW_PORT || 8799);
  // 原生源轮询：有活跃会话时的间隔；全部空闲时的降频间隔
  const nativePollMs = positiveNumber(process.env.AW_NATIVE_POLL_MS, 1500);
  const nativeIdlePollMs = positiveNumber(
    process.env.AW_NATIVE_IDLE_POLL_MS,
    Math.max(10_000, nativePollMs),
  );
  return {
    port,
    host: process.env.AW_HOST || '0.0.0.0',
    // hook 转发目标（默认跟随本服务端口；局域网访问时需改为 Mac 的局域网 IP）
    hookBaseUrl: process.env.AW_HOOK_URL || `http://127.0.0.1:${port}`,
    // 原生源启动回补窗口：服务启动时把最近 N 分钟内有活动的会话重新显示出来
    nativeWindowMs: Number(process.env.AW_NATIVE_WINDOW_MS || 5 * 60 * 1000),
    // 自适应轮询：活跃会话 pollMs，全部 idle/ended/error 时 idlePollMs（降低空闲 CPU）
    nativePollMs,
    nativeIdlePollMs: Math.max(nativeIdlePollMs, nativePollMs),
    // fs.watch 事件提示；AW_NATIVE_WATCH=0 关闭，此时回退固定 nativePollMs 轮询
    nativeWatch: process.env.AW_NATIVE_WATCH !== '0',
    // 局域网写入保护：为空表示不鉴权（向后兼容）；非空时只保护 /api/hooks/*
    authToken: (process.env.AW_AUTH_TOKEN || '').trim(),
  };
}

export const config = loadConfig();
