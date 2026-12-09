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
 * 这些函数在调用时读 process.env：测试可随时覆盖；运行时以进程启动时的 env 为准。
 * Antigravity 没有官方数据根变量，固定读 ~/.gemini/antigravity（同为 Google 系但独立应用）。
 */
import path from 'node:path';
import { homedir } from 'node:os';

/** 读一个环境变量路径；未设置或空串返回 '' */
export function envPath(name) {
  const v = process.env[name];
  return typeof v === 'string' ? v.trim() : '';
}

/** 展开路径开头的 ~（上游 env 也允许写成 ~/xxx） */
export function expandHome(p) {
  if (!p) return '';
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

/* ---------- 数据根 ---------- */

export function claudeHome() {
  return expandHome(envPath('CLAUDE_CONFIG_DIR')) || path.join(homedir(), '.claude');
}

export function codexHome() {
  return expandHome(envPath('CODEX_HOME')) || path.join(homedir(), '.codex');
}

export function zcodeHome() {
  const base = envPath('ZCODE_DATA_BASE_DIR');
  return base ? path.join(expandHome(base), '.zcode') : path.join(homedir(), '.zcode');
}

export function qwenHome() {
  return expandHome(envPath('QWEN_HOME')) || path.join(homedir(), '.qwen');
}

export function geminiHome() {
  return expandHome(envPath('GEMINI_HOME')) || expandHome(envPath('GEMINI_DIR')) || path.join(homedir(), '.gemini');
}

export function kimiHome() {
  return expandHome(envPath('KIMI_CODE_HOME')) || path.join(homedir(), '.kimi-code');
}

export function minimaxHome() {
  return expandHome(envPath('MINIMAX_DATA_DIR'))
    || expandHome(envPath('MAVIS_DATA_DIR'))
    || path.join(homedir(), '.minimax');
}

/** Antigravity 候选数据目录（antigravity / antigravity-cli） */
export function antigravityHomes() {
  const home = homedir();
  return [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')];
}

/* ---------- 常用派生路径（adapter 与服务共用，避免各自拼字符串） ---------- */

export const claudeProjectsDir = () => path.join(claudeHome(), 'projects');
export const claudeSettingsPath = () => path.join(claudeHome(), 'settings.json');

export const codexSessionsDir = () => path.join(codexHome(), 'sessions');
export const codexStateDbPath = () => path.join(codexHome(), 'state_5.sqlite');
export const codexConfigPath = () => path.join(codexHome(), 'config.toml');

export const zcodeDbPath = () => path.join(zcodeHome(), 'cli', 'db', 'db.sqlite');
export const zcodeRolloutDir = () => path.join(zcodeHome(), 'cli', 'rollout');
export const zcodeCliConfigPath = () => path.join(zcodeHome(), 'cli', 'config.json');
export const zcodeV2ConfigPath = () => path.join(zcodeHome(), 'v2', 'config.json');
export const zcodeModelProvidersDir = () => path.join(zcodeHome(), 'cli', 'model-providers');

export const qwenProjectsDir = () => path.join(qwenHome(), 'projects');
export const geminiTmpDir = () => path.join(geminiHome(), 'tmp');
export const geminiProjectsFile = () => path.join(geminiHome(), 'projects.json');
