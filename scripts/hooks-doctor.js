/**
 * npm run hooks:doctor — hook 配置自检（只读，不修改任何文件）
 *
 * 检查项：
 *  1. 服务可达：GET <hookBaseUrl>/api/health；配置了 AW_AUTH_TOKEN 时再带 Bearer
 *     请求 /api/auth/check，区分「服务没起」与「token 不匹配」。
 *  2. Claude Code：~/.claude/settings.json 是否存在，必要的 hook 事件是否齐全，
 *     URL 是否与当前 hookBaseUrl + token 完全一致。
 *  3. Codex：~/.codex/config.toml 是否有 agent-watch marker 且包含 /api/hooks/codex。
 *  4. ZCode：~/.zcode/cli/config.json 的 hooks.enabled 与 events 是否包含 /api/hooks/zcode。
 *  5. 数据源：列出 8 个 adapter 的 native 根目录是否存在（只提示，不算失败）。
 *
 * 退出码：有「已安装但服务不可达 / token 不匹配 / URL 不匹配 / 配置损坏」→ 1，否则 0。
 * 未安装、数据源缺失只显示 ⚠️，不视为失败。
 *
 * 用法：npm run hooks:doctor [-- --provider=claude-code|codex|zcode]
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { appendToken } from '../src/auth.js';

/** Codex 配置里的自动生成段落标记（与 install-hooks.js 保持一致） */
export const CODEX_MARKER = '# --- agent-watch hooks';
/** Claude doctor 至少要找到的事件（安装脚本会写更多，这里只校验核心链路） */
export const CLAUDE_REQUIRED_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'SessionEnd'];
/** ZCode 的核心事件（安装脚本写 7 个，这里只校验至少包含下面几个） */
export const ZCODE_REQUIRED_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop'];

export function stripTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

/** 当前配置下某条 hook 的期望 URL（含 token query，与 install-hooks.js 同源） */
export function expectedHookUrl(baseUrl, hookPath, token) {
  return appendToken(`${stripTrailingSlash(baseUrl)}${hookPath}`, token);
}

/**
 * 递归收集 hook 配置里所有 url / command 字符串。
 * 兼容 Claude 的 { hooks: [{ type:'http', url }] } 和 ZCode 的嵌套结构；
 * 字段名大小写不敏感（个别客户端会写 Url）。
 */
export function collectHookTargets(node) {
  const out = [];
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, val] of Object.entries(value)) {
      if (typeof val === 'string') {
        const k = key.toLowerCase();
        if (k === 'url' || k === 'command') out.push(val);
      } else if (val && typeof val === 'object') {
        walk(val);
      }
    }
  };
  walk(node);
  return out;
}

function unique(list) {
  return [...new Set(list)];
}

/** hook 目标值统一成 URL：Claude 的 url 本身就是 URL，ZCode/Curl 的 command 取其中的 http(s) 地址 */
function asUrl(target) {
  const value = String(target || '').trim();
  if (/^https?:\/\//i.test(value)) return value;
  return urlFromCommand(value) || value;
}

/**
 * 纯函数：分析 Claude settings.json 对象。
 * @param {object} settings 解析后的 settings
 * @param {{baseUrl?:string, token?:string, requiredEvents?:string[]}} opts
 */
export function analyzeClaudeSettings(settings, opts = {}) {
  const {
    baseUrl = config.hookBaseUrl,
    token = config.authToken,
    requiredEvents = CLAUDE_REQUIRED_EVENTS,
  } = opts;
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/claude-code', token);
  const hooks = settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const eventsWithHooks = [];
  const urls = [];
  for (const [event, entries] of Object.entries(hooks)) {
    const found = collectHookTargets(entries)
      .filter((u) => u.includes('/api/hooks/claude-code'))
      .map(asUrl);
    if (found.length) {
      eventsWithHooks.push(event);
      urls.push(...found);
    }
  }
  const uniqueUrls = unique(urls);
  const presentEvents = requiredEvents.filter((e) => eventsWithHooks.includes(e));
  return {
    expectedUrl,
    installed: uniqueUrls.length > 0,
    eventsWithHooks,
    urls: uniqueUrls,
    // null = 没找到 URL；true/false = 找到的 URL 是否全部与当前配置一致
    urlMatch: uniqueUrls.length ? uniqueUrls.every((u) => u.trim() === expectedUrl) : null,
    presentEvents,
    missingEvents: requiredEvents.filter((e) => !presentEvents.includes(e)),
  };
}

/**
 * 纯函数：分析 ZCode config.json 对象。
 */
export function analyzeZcodeConfig(cfg, opts = {}) {
  const {
    baseUrl = config.hookBaseUrl,
    token = config.authToken,
    requiredEvents = ZCODE_REQUIRED_EVENTS,
  } = opts;
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/zcode', token);
  const hooks = cfg?.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  const events = hooks.events && typeof hooks.events === 'object' ? hooks.events : {};
  const eventsWithHooks = [];
  const urls = [];
  for (const [event, entries] of Object.entries(events)) {
    const found = collectHookTargets(entries)
      .filter((u) => u.includes('/api/hooks/zcode'))
      .map(asUrl);
    if (found.length) {
      eventsWithHooks.push(event);
      urls.push(...found);
    }
  }
  const uniqueUrls = unique(urls);
  const presentEvents = requiredEvents.filter((e) => eventsWithHooks.includes(e));
  return {
    expectedUrl,
    enabled: hooks.enabled === true,
    installed: hooks.enabled === true && uniqueUrls.length > 0,
    hasHookEvents: uniqueUrls.length > 0,
    eventsWithHooks,
    urls: uniqueUrls,
    urlMatch: uniqueUrls.length ? uniqueUrls.every((u) => u.trim() === expectedUrl) : null,
    presentEvents,
    missingEvents: requiredEvents.filter((e) => !presentEvents.includes(e)),
  };
}

/** 从 TOML 文本里提取 command = "..."（只支持双引号 basic string，够用且容错） */
export function extractTomlCommands(text) {
  const commands = [];
  const re = /\bcommand\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    commands.push(m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"'));
  }
  return commands;
}

/** 从 command 里取第一个 http(s) URL（Windows 的 curl 绝对路径不会被误取） */
export function urlFromCommand(command) {
  const match = /https?:\/\/[^\s"']+/.exec(String(command || ''));
  return match ? match[0] : '';
}

/**
 * 纯函数：分析 Codex config.toml 文本。
 */
export function analyzeCodexConfig(content, opts = {}) {
  const { baseUrl = config.hookBaseUrl, token = config.authToken } = opts;
  const text = typeof content === 'string' ? content : '';
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/codex', token);
  const commands = extractTomlCommands(text).filter((cmd) => cmd.includes('/api/hooks/codex'));
  const urls = unique(commands.map(urlFromCommand).filter(Boolean));
  const hasMarker = text.includes(CODEX_MARKER);
  const hasHookPath = text.includes('/api/hooks/codex');
  const installed = hasMarker && hasHookPath;
  return {
    expectedUrl,
    hasMarker,
    hasHookPath,
    installed,
    commandCount: commands.length,
    urls,
    // 解析不到 command 时退回全文匹配，避免 TOML 里换行/注释等写法导致误报
    urlMatch: installed ? (urls.length ? urls.every((u) => u.trim() === expectedUrl) : text.includes(expectedUrl)) : null,
  };
}

/* ---------- 文件读取包装（容错：不存在 / JSON 损坏都返回结构化结果，不抛栈） ---------- */

function missingResult(expectedUrl, requiredEvents, exists) {
  return {
    exists,
    parseError: null,
    expectedUrl,
    installed: false,
    eventsWithHooks: [],
    urls: [],
    urlMatch: null,
    presentEvents: [],
    missingEvents: [...requiredEvents],
  };
}

export function analyzeClaudeFile(filePath, opts = {}) {
  const {
    baseUrl = config.hookBaseUrl,
    token = config.authToken,
    requiredEvents = CLAUDE_REQUIRED_EVENTS,
  } = opts;
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/claude-code', token);
  if (!existsSync(filePath)) return missingResult(expectedUrl, requiredEvents, false);
  let settings;
  try {
    settings = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      ...missingResult(expectedUrl, requiredEvents, true),
      parseError: err?.message || String(err),
    };
  }
  return {
    exists: true,
    parseError: null,
    ...analyzeClaudeSettings(settings, { baseUrl, token, requiredEvents }),
  };
}

export function analyzeZcodeFile(filePath, opts = {}) {
  const {
    baseUrl = config.hookBaseUrl,
    token = config.authToken,
    requiredEvents = ZCODE_REQUIRED_EVENTS,
  } = opts;
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/zcode', token);
  if (!existsSync(filePath)) return missingResult(expectedUrl, requiredEvents, false);
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    return {
      ...missingResult(expectedUrl, requiredEvents, true),
      enabled: false,
      hasHookEvents: false,
      parseError: err?.message || String(err),
    };
  }
  return {
    exists: true,
    parseError: null,
    ...analyzeZcodeConfig(cfg, { baseUrl, token, requiredEvents }),
  };
}

export function analyzeCodexFile(filePath, opts = {}) {
  const { baseUrl = config.hookBaseUrl, token = config.authToken } = opts;
  const expectedUrl = expectedHookUrl(baseUrl, '/api/hooks/codex', token);
  if (!existsSync(filePath)) {
    return {
      exists: false,
      parseError: null,
      expectedUrl,
      hasMarker: false,
      hasHookPath: false,
      installed: false,
      commandCount: 0,
      urls: [],
      urlMatch: null,
    };
  }
  let content;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (err) {
    return {
      exists: true,
      parseError: err?.message || String(err),
      expectedUrl,
      hasMarker: false,
      hasHookPath: false,
      installed: false,
      commandCount: 0,
      urls: [],
      urlMatch: null,
    };
  }
  return { exists: true, parseError: null, ...analyzeCodexConfig(content, { baseUrl, token }) };
}

/**
 * 8 个 adapter 的 native 数据源根目录（只用于提示，不参与失败判定）。
 * home/env 可注入，测试不会读真实用户目录。
 */
export function listDataSources({ home = homedir(), env = process.env } = {}) {
  const envDir = (name) => {
    const value = env?.[name];
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  };
  const kimiRoot = envDir('KIMI_CODE_HOME') || path.join(home, '.kimi-code');
  const minimaxRoot =
    envDir('MINIMAX_DATA_DIR') || envDir('MAVIS_DATA_DIR') || path.join(home, '.minimax');
  return [
    { name: 'Claude Code', roots: [path.join(home, '.claude', 'projects')] },
    { name: 'Codex', roots: [path.join(home, '.codex', 'sessions')] },
    { name: 'ZCode', roots: [path.join(home, '.zcode', 'cli', 'db')] },
    { name: 'Qwen Code', roots: [path.join(home, '.qwen', 'projects')] },
    { name: 'Gemini CLI', roots: [path.join(home, '.gemini', 'tmp')] },
    { name: 'Kimi Code', roots: [kimiRoot] },
    { name: 'MiniMax Code', roots: [minimaxRoot] },
    {
      name: 'Antigravity',
      roots: [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')],
    },
  ];
}

/** 带起止分隔的日志行（保留 token 参数名，值统一打码） */
export function redactUrl(value) {
  return String(value || '').replace(/([?&]token=)[^&\s"']*/g, '$1***');
}

/* ---------- CLI ---------- */

const PROVIDERS = {
  'claude-code': { label: 'Claude Code', file: (home) => path.join(home, '.claude', 'settings.json'), analyze: analyzeClaudeFile },
  codex: { label: 'Codex', file: (home) => path.join(home, '.codex', 'config.toml'), analyze: analyzeCodexFile },
  zcode: { label: 'ZCode', file: (home) => path.join(home, '.zcode', 'cli', 'config.json'), analyze: analyzeZcodeFile },
};

const PROVIDER_ALIASES = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  zcode: 'zcode',
};

export function parseArgs(argv = []) {
  let provider = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg.startsWith('--provider=')) provider = arg.slice('--provider='.length);
    else if (arg === '--provider') provider = argv[++i] || '';
  }
  return { provider: provider ? PROVIDER_ALIASES[provider] || provider : null, help };
}

async function fetchJson(url, { headers, timeout = 2500 } = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // 非 JSON 响应保留 status 供判断，不抛
    }
    return { ok: res.ok, status: res.status, body, error: null };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: describeFetchError(err) };
  }
}

function describeFetchError(err) {
  const code = err?.cause?.code || err?.code;
  if (code === 'ECONNREFUSED') return '连接被拒绝（服务未启动？）';
  if (code === 'ECONNRESET') return '连接被重置';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '主机名无法解析';
  if (code === 'ETIMEDOUT' || err?.name === 'TimeoutError') return '连接超时';
  return err?.cause?.message || err?.message || String(err);
}

async function checkService({ baseUrl, token }) {
  const base = stripTrailingSlash(baseUrl);
  const health = await fetchJson(`${base}/api/health`);
  const healthy = health.ok && health.body?.ok === true;
  const result = {
    baseUrl: base,
    reachable: healthy,
    error: healthy ? null : health.error || `响应异常（HTTP ${health.status || '?'}）`,
    uptime: Number(health.body?.uptime),
    tokenConfigured: Boolean(token),
    tokenOk: null,
    tokenStatus: null,
    tokenError: null,
  };
  if (!healthy) return result;
  if (!token) return result;

  const auth = await fetchJson(`${base}/api/auth/check`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  result.tokenStatus = auth.status;
  result.tokenError = auth.error;
  if (auth.ok) result.tokenOk = true;
  else if (auth.status === 401 || auth.status === 403) result.tokenOk = false;
  else result.tokenOk = null;
  return result;
}

function checkProvider(key, home, opts) {
  const spec = PROVIDERS[key];
  const file = spec.file(home);
  const analysis = spec.analyze(file, opts);
  return { key, label: spec.label, file, analysis };
}

function printProviderCheck(check) {
  const { label, file, analysis } = check;
  console.log(`\n[${label}]`);
  if (analysis.parseError) {
    console.log(`  ❌ 配置无法解析：${file}`);
    console.log(`     ${analysis.parseError}`);
    return;
  }
  if (!analysis.exists) {
    console.log(`  ⚠️ 未安装：${file} 不存在（该 agent 未使用或未安装）`);
    return;
  }
  if (!analysis.installed) {
    if (check.key === 'zcode' && analysis.hasHookEvents) {
      console.log(`  ⚠️ 已写入 ${analysis.eventsWithHooks.length} 个事件，但 hooks.enabled=false（hook 不会触发）`);
    } else if (check.key === 'codex' && analysis.hasMarker) {
      console.log(`  ⚠️ 找到 agent-watch 标记，但段落内没有 /api/hooks/codex（建议重跑 hooks:install）`);
    } else {
      console.log(`  ⚠️ 未安装：${file} 中没有 agent-watch hook`);
    }
    return;
  }

  if (analysis.urlMatch) {
    const detail =
      check.key === 'claude-code'
        ? `${analysis.eventsWithHooks.length} 个事件指向 /api/hooks/claude-code`
        : check.key === 'codex'
          ? `${analysis.commandCount} 条 command 指向 /api/hooks/codex`
          : `hooks.enabled=true，${analysis.eventsWithHooks.length} 个事件指向 /api/hooks/zcode`;
    console.log(`  ✅ 已安装：${detail}`);
    console.log(`     URL 一致：${redactUrl(analysis.expectedUrl)}`);
  } else {
    console.log('  ❌ 已安装但 URL 与当前配置不一致（hook 会打到旧地址或缺少/多出 token）');
    console.log('     提示：token 已在输出中打码；请确认 hooks:install 与 npm start 使用同一个 AW_AUTH_TOKEN。');
    console.log(`     期望：${redactUrl(analysis.expectedUrl)}`);
    if (analysis.urls.length) {
      for (const url of analysis.urls) console.log(`     实际：${redactUrl(url)}`);
    } else {
      console.log('     实际：未能从配置中解析出 URL');
    }
  }
  if (analysis.missingEvents?.length) {
    console.log(`  ⚠️ 缺少核心事件：${analysis.missingEvents.join(', ')}（建议重跑 npm run hooks:install）`);
  }
}

function printDataSources() {
  console.log('\n[数据源]');
  for (const source of listDataSources()) {
    const found = source.roots.find((root) => existsSync(root));
    if (found) console.log(`  ✅ ${source.name}：${found}`);
    else console.log(`  ⚠️ ${source.name}：未找到（${source.roots.join(' 或 ')}）`);
  }
  console.log('  提示：数据源缺失只表示该 agent 未安装/未使用，不影响 hook，也不计入失败。');
}

function usage() {
  console.log('用法：npm run hooks:doctor [-- --provider=claude-code|codex|zcode]');
}

async function main() {
  const { provider, help } = parseArgs(process.argv.slice(2));
  if (help) {
    usage();
    return;
  }
  if (provider && !PROVIDERS[provider]) {
    console.error(`❌ 未知 provider：${provider}（可用：${Object.keys(PROVIDERS).join(', ')}）`);
    process.exitCode = 2;
    return;
  }

  const token = config.authToken;
  const baseUrl = stripTrailingSlash(config.hookBaseUrl);
  const selectedKeys = provider ? [provider] : Object.keys(PROVIDERS);

  console.log('Agent Watch hook 自检');
  console.log(`  转发地址：${baseUrl}`);
  console.log(`  鉴权：${token ? 'AW_AUTH_TOKEN 已配置' : '未配置（hook 入口开放）'}`);
  if (provider) console.log(`  范围：只检查 ${PROVIDERS[provider].label}`);

  const service = await checkService({ baseUrl, token });
  const checks = selectedKeys.map((key) => checkProvider(key, homedir(), { baseUrl, token }));
  const anyInstalled = checks.some((c) => c.analysis.installed);

  console.log('\n[服务]');
  if (service.reachable) {
    const uptime = Number.isFinite(service.uptime) && service.uptime > 0 ? `，uptime ${Math.round(service.uptime)}s` : '';
    console.log(`  ✅ 可达：${service.baseUrl}/api/health${uptime}`);
  } else if (anyInstalled) {
    console.log(`  ❌ 不可达：${service.baseUrl}（${service.error}）；已安装的 hook 会全部失败`);
  } else {
    console.log(`  ⚠️ 不可达：${service.baseUrl}（${service.error}）；当前未检测到已安装的 hook`);
  }
  if (token) {
    if (!service.reachable) {
      console.log('  ⚠️ token 校验跳过：服务不可达');
    } else if (service.tokenOk === true) {
      console.log('  ✅ token 校验通过（AW_AUTH_TOKEN 与运行中的服务一致）');
    } else if (service.tokenOk === false) {
      console.log('  ❌ token 不匹配：/api/auth/check 返回 401（启动服务与 hooks:install 必须使用同一个 AW_AUTH_TOKEN）');
    } else {
      const status = service.tokenStatus ? `HTTP ${service.tokenStatus}` : service.tokenError || '未知响应';
      console.log(`  ⚠️ /api/auth/check 响应异常（${status}）`);
    }
  } else {
    console.log('  ✅ 未配置 AW_AUTH_TOKEN：hook 入口不鉴权（仅建议在可信网络使用）');
  }

  for (const check of checks) printProviderCheck(check);

  if (!provider) printDataSources();

  const failures = [];
  if (!service.reachable && anyInstalled) failures.push('服务不可达');
  if (service.reachable && token && service.tokenOk === false && anyInstalled) failures.push('token 不匹配');
  for (const check of checks) {
    if (check.analysis.parseError) failures.push(`${check.label} 配置无法解析`);
    else if (check.analysis.installed && check.analysis.urlMatch === false) failures.push(`${check.label} URL 不匹配`);
  }

  console.log('');
  if (failures.length) {
    console.log(`结论：❌ ${failures.length} 项需要处理 — ${failures.join('；')}`);
    process.exitCode = 1;
  } else {
    console.log('结论：✅ 检查通过（未安装 / 数据源缺失只作提示）');
    process.exitCode = 0;
  }
}

/* 只有直接 node scripts/hooks-doctor.js 时才执行；被测试 import 时不跑 */
const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  const a = path.resolve(entry);
  const b = path.resolve(self);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  main().catch((err) => {
    console.error(`❌ 自检失败：${err?.message || err}`);
    process.exitCode = 1;
  });
}
