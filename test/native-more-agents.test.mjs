/**
 * 扩展 agent 的原生源测试：Qwen / Gemini / Kimi / MiniMax / Antigravity
 * 这些 agent 在本机多数未安装，用合成 fixture 覆盖解析逻辑；
 * Antigravity 另有真实库冒烟（见 README / 手工验证）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readQwenNative } from '../src/adapters/qwen/index.js';
import { readGeminiNative } from '../src/adapters/gemini/index.js';
import { readKimiNative } from '../src/adapters/kimi/index.js';
import { listMiniMaxFromDb, readMiniMaxFromDb } from '../src/adapters/minimax/index.js';
import { listAntigravityFromDb, readAntigravityFromDb } from '../src/adapters/antigravity/index.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-more-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJsonl(file, rows) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('Qwen：user/assistant JSONL → 标题 / 最后消息 / 模型 / cwd', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'projects', '-tmp-proj', 'chats', 's1.jsonl');
    writeJsonl(file, [
      { type: 'user', message: { parts: [{ text: 'hi' }] }, timestamp: '2026-12-09T00:00:00.000Z' },
      { type: 'assistant', message: { parts: [{ text: 'hello' }] }, model: 'qwen3-coder', timestamp: '2026-12-09T00:00:01.000Z' },
    ]);
    const s = readQwenNative(file, 's1');
    assert.equal(s.title, 'hi');
    assert.equal(s.lastMessage, 'hello');
    assert.equal(s.model, 'qwen3-coder');
    assert.equal(s.cwd, '/tmp/proj');
    assert.equal(s.replyState, 'done');
  });
});

test('Gemini：.json 会话对象与 .jsonl 事件流', () => {
  withTempDir((dir) => {
    const jsonFile = path.join(dir, 'session-2026-12-09-g1.json');
    writeFileSync(jsonFile, JSON.stringify({
      sessionId: 'g1',
      messages: [
        { type: 'user', content: 'hi' },
        { type: 'model', content: [{ type: 'text', text: 'hello' }] },
      ],
    }));
    const a = readGeminiNative(jsonFile);
    assert.equal(a.sessionId, 'g1');
    assert.equal(a.title, 'hi');
    assert.equal(a.lastMessage, 'hello');
    assert.equal(a.replyState, 'done');

    const jsonlFile = path.join(dir, 'session-2026-12-09-g2.jsonl');
    writeJsonl(jsonlFile, [
      { type: 'init', session_id: 'g2', model: 'gemini-3' },
      { type: 'user', content: 'go' },
      { type: 'tool_use', tool_id: 't1', tool_name: 'read_file', parameters: { path: 'a' } },
      { type: 'tool_result', tool_id: 't1', status: 'success', output: 'ok' },
      { type: 'result', status: 'success', stats: { input: 100, output: 20, cached: 50 } },
    ]);
    const b = readGeminiNative(jsonlFile);
    assert.equal(b.sessionId, 'g2');
    assert.equal(b.model, 'gemini-3');
    assert.equal(b.tool.name, 'read_file');
    assert.equal(b.tool.status, 'done');
    assert.equal(b.usage.contextTokens, 150);
    assert.equal(b.usage.cacheReadTokens, 50);
    assert.equal(b.replyState, 'done');
  });
});

test('Kimi：wire.jsonl 事件流 + state.json', () => {
  withTempDir((dir) => {
    const sessionDir = path.join(dir, 'sessions', 'k1');
    const wire = path.join(sessionDir, 'wire.jsonl');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(path.join(sessionDir, 'state.json'), JSON.stringify({ title: 'K', cwd: '/tmp/k', model: 'kimi-k2' }));
    writeJsonl(wire, [
      { type: 'turn.prompt', prompt: 'hi', timestamp: '2026-12-09T00:00:00.000Z' },
      { type: 'llm.request', model: 'kimi-k2', timestamp: '2026-12-09T00:00:01.000Z' },
      { type: 'context.append_message', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }, timestamp: '2026-12-09T00:00:02.000Z' },
      { type: 'tool.call', toolCallId: 't1', name: 'Bash', args: { cmd: 'ls' }, timestamp: '2026-12-09T00:00:03.000Z' },
      { type: 'tool.result', toolCallId: 't1', result: 'ok', timestamp: '2026-12-09T00:00:04.000Z' },
      { type: 'turn.completed', timestamp: '2026-12-09T00:00:05.000Z' },
    ]);
    const s = readKimiNative(wire, 'k1');
    assert.equal(s.title, 'K');
    assert.equal(s.cwd, '/tmp/k');
    assert.equal(s.model, 'kimi-k2');
    assert.equal(s.lastMessage, 'hello');
    assert.equal(s.tool.name, 'Bash');
    assert.equal(s.tool.status, 'done');
    assert.equal(s.replyState, 'done');
  });
});

test('MiniMax：runtime-state.sqlite + messages.jsonl', () => {
  withTempDir((dir) => {
    const messages = path.join(dir, 'v2', 'sessions', 'rel', 'messages.jsonl');
    writeJsonl(messages, [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE local_runtime_sessions (
      session_id TEXT, workspace_dir TEXT, title TEXT, created_at_ms INTEGER, updated_at_ms INTEGER,
      parent_session_id TEXT, history_relative_dir TEXT, archived INTEGER, visibility TEXT
    )`);
    db.prepare('INSERT INTO local_runtime_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('s1', '/tmp/m', 'M', 1000, Date.now() - 60_000, null, 'rel', 0, 'visible');

    const rows = listMiniMaxFromDb(db, { since: 0, dataDir: dir });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, 's1');

    const s = readMiniMaxFromDb(db, 's1', { dataDir: dir });
    assert.equal(s.title, 'M');
    assert.equal(s.cwd, '/tmp/m');
    assert.equal(s.lastMessage, 'hello');
    assert.equal(s.replyState, 'done');
    db.close();
  });
});

test('Antigravity：conversation_summaries 元数据 + 子会话过滤', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT,
    workspace_uris TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER,
    last_user_input_time TEXT, parent_conversation_id TEXT, nesting_depth INTEGER
  )`);
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('a1', 'A', 'preview A', 5, '2026-12-09 05:31:10.692634+00:00',
      '["file:///Users/ytzry/Documents/%E5%85%AC%E5%8F%B8/proj"]', 'CASCADE_RUN_STATUS_RUNNING', 1, 0,
      '2026-12-09 05:30:00+00:00', null, 0);
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('a2', 'child', '', 3, '2026-12-09 05:31:20+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, null, 'a1', 1);

  const rows = listAntigravityFromDb(db, { since: 0, dir: '/x' });
  assert.equal(rows.length, 1); // 子会话被过滤
  assert.equal(rows[0].sessionId, 'a1');

  const s = readAntigravityFromDb(db, 'a1', { dir: '/x' });
  assert.equal(s.cwd, '/Users/ytzry/Documents/公司/proj');
  assert.equal(s.title, 'A');
  assert.equal(s.lastMessage, 'preview A');
  assert.equal(s.replyState, 'running');
  assert.equal(s.lastActivityAt, Date.parse('2026-12-09T05:31:10.692Z'));
  db.close();
});
