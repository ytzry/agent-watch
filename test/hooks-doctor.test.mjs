/**
 * hooks:doctor 纯解析函数测试
 *
 * 只构造临时 fixture / 内存对象，不读取本机 ~/.claude、~/.codex、~/.zcode，
 * 避免测试结果依赖开发机实际安装状态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  CLAUDE_REQUIRED_EVENTS,
  CODEX_MARKER,
  analyzeClaudeSettings,
  analyzeClaudeFile,
  analyzeCodexConfig,
  analyzeCodexFile,
  analyzeZcodeConfig,
  analyzeZcodeFile,
  extractTomlCommands,
  urlFromCommand,
  listDataSources,
  expectedHookUrl,
  parseArgs,
  redactUrl,
} from '../scripts/hooks-doctor.js';

const BASE = 'http://192.168.1.5:8799';
const TOKEN = 'tok/en=';
const OPTS = { baseUrl: BASE, token: TOKEN };

const CLAUDE_URL = expectedHookUrl(BASE, '/api/hooks/claude-code', TOKEN);
const CODEX_URL = expectedHookUrl(BASE, '/api/hooks/codex', TOKEN);
const ZCODE_URL = expectedHookUrl(BASE, '/api/hooks/zcode', TOKEN);

function claudeSettings(url = CLAUDE_URL, events = CLAUDE_REQUIRED_EVENTS) {
  const hooks = {};
  for (const ev of events) hooks[ev] = [{ hooks: [{ type: 'http', url, timeout: 10 }] }];
  return { hooks };
}

function zcodeConfig(url = ZCODE_URL, { enabled = true, events = CLAUDE_REQUIRED_EVENTS } = {}) {
  const out = {};
  for (const ev of events) out[ev] = [{ hooks: [{ type: 'command', command: `curl -s --json @- ${url}`, timeout: 10 }] }];
  return { hooks: { enabled, events: out } };
}

/* ---------- Claude ---------- */

test('Claude：核心事件齐全且 URL（含 token）一致', () => {
  const r = analyzeClaudeSettings(claudeSettings(), OPTS);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, true);
  assert.deepEqual(r.missingEvents, []);
  assert.equal(r.urls.length, 1);
  assert.equal(r.urls[0], CLAUDE_URL);
});

test('Claude：缺少核心事件只算不完整，不算 URL 不匹配', () => {
  const events = CLAUDE_REQUIRED_EVENTS.filter((e) => e !== 'Stop');
  const r = analyzeClaudeSettings(claudeSettings(CLAUDE_URL, events), OPTS);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, true);
  assert.deepEqual(r.missingEvents, ['Stop']);
});

test('Claude：token 未写入 URL → urlMatch=false', () => {
  const oldUrl = `${BASE}/api/hooks/claude-code`;
  const r = analyzeClaudeSettings(claudeSettings(oldUrl), OPTS);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, false);
});

test('Claude：没有 agent-watch hook → 未安装', () => {
  const r = analyzeClaudeSettings({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } }, OPTS);
  assert.equal(r.installed, false);
  assert.equal(r.urlMatch, null);
});

test('Claude 文件读取：不存在 / JSON 损坏都返回结构化结果，不抛异常', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-doctor-claude-'));
  try {
    const missing = analyzeClaudeFile(path.join(dir, 'nope.json'), OPTS);
    assert.equal(missing.exists, false);
    assert.equal(missing.installed, false);

    const broken = path.join(dir, 'settings.json');
    writeFileSync(broken, '{ not json');
    const r = analyzeClaudeFile(broken, OPTS);
    assert.equal(r.exists, true);
    assert.ok(r.parseError);
    assert.equal(r.installed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- Codex ---------- */

function codexToml(url = CODEX_URL) {
  return [
    '# 用户自己的配置',
    'model = "gpt-5"',
    '',
    `${CODEX_MARKER} (自动生成，勿手改) ---`,
    '[hooks]',
    `SessionStart = [ { hooks = [ { type = "command", command = "curl -s --json @- ${url}", timeout = 30 } ] } ]`,
    '',
  ].join('\n');
}

test('Codex：marker + /api/hooks/codex + token URL 一致', () => {
  const r = analyzeCodexConfig(codexToml(), OPTS);
  assert.equal(r.hasMarker, true);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, true);
  assert.equal(r.commandCount, 1);
});

test('Codex：marker 存在但 URL 缺少 token → 不匹配', () => {
  const r = analyzeCodexConfig(codexToml(`${BASE}/api/hooks/codex`), OPTS);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, false);
});

test('Codex：无 marker → 未安装（即便文本里出现路径）', () => {
  const r = analyzeCodexConfig(`[hooks]\nStop = "${BASE}/api/hooks/codex"\n`, OPTS);
  assert.equal(r.hasHookPath, true);
  assert.equal(r.installed, false);
});

test('Codex：TOML command 解析兼容 Windows curl 绝对路径与转义引号', () => {
  const cmd =
    '"C:\\Program Files\\Git\\mingw64\\bin\\curl.exe" -s --json @- http://127.0.0.1:8799/api/hooks/codex?token=x';
  const escaped = cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const text = `${CODEX_MARKER}\n[hooks]\nStop = [ { hooks = [ { type = "command", command = "${escaped}", timeout = 30 } ] } ]\n`;
  const commands = extractTomlCommands(text);
  assert.equal(commands.length, 1);
  assert.match(commands[0], /Program Files/);
  assert.equal(urlFromCommand(commands[0]), 'http://127.0.0.1:8799/api/hooks/codex?token=x');
});

test('Codex 文件读取：不存在返回结构化结果', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-doctor-codex-'));
  try {
    const r = analyzeCodexFile(path.join(dir, 'config.toml'), OPTS);
    assert.equal(r.exists, false);
    assert.equal(r.installed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- ZCode ---------- */

test('ZCode：enabled=true 且核心事件含 /api/hooks/zcode + token', () => {
  const r = analyzeZcodeConfig(zcodeConfig(), OPTS);
  assert.equal(r.enabled, true);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, true);
  assert.deepEqual(r.missingEvents, []);
});

test('ZCode：hooks.enabled=false 时即便事件存在也算未安装', () => {
  const r = analyzeZcodeConfig(zcodeConfig(ZCODE_URL, { enabled: false }), OPTS);
  assert.equal(r.enabled, false);
  assert.equal(r.hasHookEvents, true);
  assert.equal(r.installed, false);
});

test('ZCode：URL 缺少 token → 不匹配；缺事件 → missingEvents', () => {
  const events = CLAUDE_REQUIRED_EVENTS.filter((e) => e !== 'PermissionRequest');
  const r = analyzeZcodeConfig(zcodeConfig(`${BASE}/api/hooks/zcode`, { events }), OPTS);
  assert.equal(r.installed, true);
  assert.equal(r.urlMatch, false);
  assert.deepEqual(r.missingEvents, ['PermissionRequest']);
});

test('ZCode 文件读取：JSON 损坏不抛栈', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-doctor-zcode-'));
  try {
    const file = path.join(dir, 'config.json');
    writeFileSync(file, '{oops');
    const r = analyzeZcodeFile(file, OPTS);
    assert.equal(r.exists, true);
    assert.ok(r.parseError);
    assert.equal(r.installed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 数据源 / CLI 辅助 ---------- */

test('数据源：固定 8 个 adapter，env 覆盖生效，不读真实 home', () => {
  const home = path.join(tmpdir(), 'aw-fake-home');
  const list = listDataSources({ home, env: { KIMI_CODE_HOME: '/custom/kimi', MINIMAX_DATA_DIR: '/custom/minimax' } });
  assert.equal(list.length, 8);
  assert.deepEqual(
    list.map((x) => x.name),
    ['Claude Code', 'Codex', 'ZCode', 'Qwen Code', 'Gemini CLI', 'Kimi Code', 'MiniMax Code', 'Antigravity'],
  );
  assert.equal(list.find((x) => x.name === 'Kimi Code').roots[0], '/custom/kimi');
  assert.equal(list.find((x) => x.name === 'MiniMax Code').roots[0], '/custom/minimax');
  assert.ok(list.find((x) => x.name === 'Claude Code').roots[0].startsWith(home));
});

test('parseArgs：支持 --provider= 与 --provider 别名', () => {
  assert.deepEqual(parseArgs(['--provider=zcode']), { provider: 'zcode', help: false });
  assert.deepEqual(parseArgs(['--provider', 'claude']), { provider: 'claude-code', help: false });
  assert.deepEqual(parseArgs(['-h']), { provider: null, help: true });
});

test('redactUrl：输出不泄露 token', () => {
  assert.equal(
    redactUrl('http://x/api/hooks/codex?foo=1&token=secret-value'),
    'http://x/api/hooks/codex?foo=1&token=***',
  );
});
