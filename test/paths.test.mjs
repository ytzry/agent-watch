/**
 * 数据根目录解析测试：上游环境变量优先，未设置时回退默认 home 路径。
 * paths.js 的函数在调用时读 process.env，所以这里可以直接改环境再断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { homedir } from 'node:os';
import {
  claudeHome, codexHome, zcodeHome, qwenHome, geminiHome, kimiHome, minimaxHome,
  zcodeDbPath, zcodeV2ConfigPath, zcodeModelProvidersDir, claudeProjectsDir,
  codexSessionsDir, qwenProjectsDir, geminiProjectsFile,
} from '../src/paths.js';

const ENV_NAMES = [
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ZCODE_DATA_BASE_DIR', 'QWEN_HOME',
  'GEMINI_HOME', 'GEMINI_DIR', 'KIMI_CODE_HOME', 'MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR',
];

function withEnv(values, fn) {
  const saved = new Map(ENV_NAMES.map((n) => [n, process.env[n]]));
  try {
    for (const n of ENV_NAMES) delete process.env[n];
    for (const [n, v] of Object.entries(values)) process.env[n] = v;
    return fn();
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

test('未设置环境变量时回退默认 home 路径', () => {
  withEnv({}, () => {
    assert.equal(claudeHome(), path.join(homedir(), '.claude'));
    assert.equal(codexHome(), path.join(homedir(), '.codex'));
    assert.equal(zcodeHome(), path.join(homedir(), '.zcode'));
    assert.equal(qwenHome(), path.join(homedir(), '.qwen'));
    assert.equal(geminiHome(), path.join(homedir(), '.gemini'));
    assert.equal(kimiHome(), path.join(homedir(), '.kimi-code'));
    assert.equal(minimaxHome(), path.join(homedir(), '.minimax'));
    assert.equal(claudeProjectsDir(), path.join(homedir(), '.claude', 'projects'));
    assert.equal(codexSessionsDir(), path.join(homedir(), '.codex', 'sessions'));
    assert.equal(qwenProjectsDir(), path.join(homedir(), '.qwen', 'projects'));
    assert.equal(geminiProjectsFile(), path.join(homedir(), '.gemini', 'projects.json'));
    assert.equal(zcodeDbPath(), path.join(homedir(), '.zcode', 'cli', 'db', 'db.sqlite'));
    assert.equal(zcodeV2ConfigPath(), path.join(homedir(), '.zcode', 'v2', 'config.json'));
    assert.equal(zcodeModelProvidersDir(), path.join(homedir(), '.zcode', 'cli', 'model-providers'));
  });
});

test('上游环境变量优先（含 ZCode 的 base dir 语义与多别名）', () => {
  withEnv({
    CLAUDE_CONFIG_DIR: '/tmp/aw-claude',
    CODEX_HOME: '/tmp/aw-codex',
    ZCODE_DATA_BASE_DIR: '/tmp/aw-zbase',
    QWEN_HOME: '/tmp/aw-qwen',
    GEMINI_HOME: '/tmp/aw-gemini',
    KIMI_CODE_HOME: '/tmp/aw-kimi',
    MINIMAX_DATA_DIR: '/tmp/aw-minimax',
  }, () => {
    assert.equal(claudeHome(), '/tmp/aw-claude');
    assert.equal(codexHome(), '/tmp/aw-codex');
    // ZCODE_DATA_BASE_DIR 是 HOME 语义：数据根 = <base>/.zcode
    assert.equal(zcodeHome(), path.join('/tmp/aw-zbase', '.zcode'));
    assert.equal(qwenHome(), '/tmp/aw-qwen');
    assert.equal(geminiHome(), '/tmp/aw-gemini');
    assert.equal(kimiHome(), '/tmp/aw-kimi');
    assert.equal(minimaxHome(), '/tmp/aw-minimax');
    assert.equal(zcodeDbPath(), path.join('/tmp/aw-zbase', '.zcode', 'cli', 'db', 'db.sqlite'));
  });

  // GEMINI_DIR 是次选别名；MAVIS_DATA_DIR 在 MINIMAX_DATA_DIR 之后兜底
  withEnv({ GEMINI_DIR: '/tmp/aw-gemini-dir', MAVIS_DATA_DIR: '/tmp/aw-mavis' }, () => {
    assert.equal(geminiHome(), '/tmp/aw-gemini-dir');
    assert.equal(minimaxHome(), '/tmp/aw-mavis');
  });
});

test('环境变量支持 ~ 展开', () => {
  withEnv({ CLAUDE_CONFIG_DIR: '~/custom-claude', ZCODE_DATA_BASE_DIR: '~/custom-zbase' }, () => {
    assert.equal(claudeHome(), path.join(homedir(), 'custom-claude'));
    assert.equal(zcodeHome(), path.join(homedir(), 'custom-zbase', '.zcode'));
  });
});
