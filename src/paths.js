/**
 * 各家 agent 官方数据根目录解析
 *
 * 优先读上游官方环境变量（与 Mira / 各家 CLI 自身保持一致），未设置时回退默认 home 路径：
 *   CLAUDE_CONFIG_DIR   → ~/.claude
 *   CODEX_HOME          → ~/.codex
 *   ZCODE_DATA_BASE_DIR → <base>/.zcode（上游语义是 HOME，不是 .zcode 本身）
 *   QWEN_HOME           → ~/.qwen
 *   KIMI_CODE_HOME      → ~/.kimi-code
 *   MINIMAX_DATA_DIR / MAVIS_DATA_DIR → ~/.minimax
 *   GEMINI_HOME / GEMINI_DIR → ~/.gemini（Gemini CLI 没有官方变量，这两个是自定义兜底）
 *
 * 所有函数都可以注入 { home, env }（默认 homedir() / process.env），
 * 便于测试与 doctor 在临时 HOME 下只读检查；正常调用直接 `claudeHome()`。
 * Antigravity 没有官方数据根变量，固定读 ~/.gemini/antigravity（同为 Google 系但独立应用）。
 */
import path from 'node:path';
import { homedir } from 'node:os';

/** 读一个环境变量路径；未设置或空串返回 '' */
export function envPath(name, env = process.env) {
  const v = env?.[name];
  return typeof v === 'string' ? v.trim() : '';
}

/** 展开路径开头的 ~（上游 env 也允许写成 ~/xxx） */
export function expandHome(p, home = homedir()) {
  if (!p) return '';
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

const optsOf = (opts = {}) => ({
  home: opts.home || homedir(),
  env: opts.env || process.env,
});

/* ---------- 数据根 ---------- */

export function claudeHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('CLAUDE_CONFIG_DIR', env), home) || path.join(home, '.claude');
}

export function claudeSettingsPath(opts) {
  return path.join(claudeHome(opts), 'settings.json');
}

export function claudeProjectsDir(opts) {
  return path.join(claudeHome(opts), 'projects');
}

export function codexHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('CODEX_HOME', env), home) || path.join(home, '.codex');
}

export function codexSessionsDir(opts) {
  return path.join(codexHome(opts), 'sessions');
}

export function codexStateDbPath(opts) {
  return path.join(codexHome(opts), 'state_5.sqlite');
}

export function codexConfigPath(opts) {
  return path.join(codexHome(opts), 'config.toml');
}

export function zcodeHome(opts) {
  const { home, env } = optsOf(opts);
  const base = envPath('ZCODE_DATA_BASE_DIR', env);
  return base ? path.join(expandHome(base, home), '.zcode') : path.join(home, '.zcode');
}

export function zcodeDbPath(opts) {
  return path.join(zcodeHome(opts), 'cli', 'db', 'db.sqlite');
}

export function zcodeRolloutDir(opts) {
  return path.join(zcodeHome(opts), 'cli', 'rollout');
}

export function zcodeCliConfigPath(opts) {
  return path.join(zcodeHome(opts), 'cli', 'config.json');
}

export function zcodeV2ConfigPath(opts) {
  return path.join(zcodeHome(opts), 'v2', 'config.json');
}

export function zcodeModelProvidersDir(opts) {
  return path.join(zcodeHome(opts), 'cli', 'model-providers');
}

export function qwenHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('QWEN_HOME', env), home) || path.join(home, '.qwen');
}

export function qwenProjectsDir(opts) {
  return path.join(qwenHome(opts), 'projects');
}

export function geminiHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('GEMINI_HOME', env), home)
    || expandHome(envPath('GEMINI_DIR', env), home)
    || path.join(home, '.gemini');
}

export function geminiTmpDir(opts) {
  return path.join(geminiHome(opts), 'tmp');
}

export function geminiProjectsFile(opts) {
  return path.join(geminiHome(opts), 'projects.json');
}

export function kimiHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('KIMI_CODE_HOME', env), home) || path.join(home, '.kimi-code');
}

export function minimaxHome(opts) {
  const { home, env } = optsOf(opts);
  return expandHome(envPath('MINIMAX_DATA_DIR', env), home)
    || expandHome(envPath('MAVIS_DATA_DIR', env), home)
    || path.join(home, '.minimax');
}

/** Antigravity 候选数据目录（antigravity / antigravity-cli） */
export function antigravityHomes(opts = {}) {
  const { home } = optsOf(opts);
  return [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')];
}
