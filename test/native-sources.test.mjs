/**
 * 原生会话源测试
 *
 * 覆盖三条官方存储的解析：
 *  - Claude transcript：thinking / tool_use / tool_result / TodoWrite
 *  - Codex rollout：reasoning / function_call / output / update_plan / task_complete
 *  - ZCode db：message / part / tool_usage / todo / turn_usage
 * 以及统一引擎的字段 diff 与状态收敛规则。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { parseTranscript } from '../src/adapters/claude-code/index.js';
import { parseRollout } from '../src/adapters/codex/index.js';
import { readZcodeNativeFromDb } from '../src/adapters/zcode/native.js';
import { buildNativePatch, applyNativeSnapshot } from '../src/native-engine.js';
import { hub, STATES } from '../src/hub.js';

function withTempLines(name, lines, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-native-'));
  const file = path.join(dir, name);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  try {
    return fn(file, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Claude transcript：thinking / 工具状态 / tool_result / TodoWrite', () => {
  const lines = [
    { type: 'user', cwd: '/tmp/proj', timestamp: '2026-12-09T00:00:00.000Z', message: { content: 'do it' } },
    {
      type: 'assistant', timestamp: '2026-12-09T00:00:01.000Z',
      message: {
        model: 'deepseek-v4.1-flash',
        content: [
          { type: 'thinking', thinking: 'pondering the plan' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } },
        ],
        usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
      },
    },
    {
      type: 'user', timestamp: '2026-12-09T00:00:02.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file list' }] },
    },
    {
      type: 'assistant', timestamp: '2026-12-09T00:00:03.000Z',
      message: {
        content: [
          { type: 'text', text: 'done!' },
          { type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [{ content: 'a', status: 'completed' }] } },
        ],
      },
    },
  ];
  withTempLines('session.jsonl', lines, (file) => {
    const r = parseTranscript(file);
    assert.equal(r.thought, 'pondering the plan');
    assert.equal(r.lastMessage, 'done!');
    assert.equal(r.todo.length, 1);
    assert.equal(r.todo[0].content, 'a');
    // 最后一个 tool_use 还没等到 tool_result → running
    assert.equal(r.tool.name, 'TodoWrite');
    assert.equal(r.tool.status, 'running');
    assert.equal(r.tool.input, '1 项待办');
    assert.match(r.activity, /^TodoWrite/);
    // 当前上下文 = 最近一次请求 input + cache_read + cache_create
    assert.equal(r.usage.contextTokens, 150);
    assert.equal(r.lastActivityAt, Date.parse('2026-12-09T00:00:03.000Z'));
  });
});

test('Codex rollout：reasoning / function_call / update_plan / task_complete', () => {
  const lines = [
    { timestamp: '2026-12-09T00:00:00.000Z', type: 'session_meta', payload: { id: 'sid1', cwd: '/tmp/proj' } },
    { timestamp: '2026-12-09T00:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.5', approval_policy: 'never' } },
    { timestamp: '2026-12-09T00:00:02.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'hi' } },
    { timestamp: '2026-12-09T00:00:03.000Z', type: 'event_msg', payload: { type: 'agent_reasoning', text: 'thinking hard' } },
    { timestamp: '2026-12-09T00:00:04.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: '{"cmd":"ls"}' } },
    { timestamp: '2026-12-09T00:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'file list' } },
    { timestamp: '2026-12-09T00:00:06.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c2', name: 'update_plan', arguments: '{"plan":[{"step":"a","status":"completed"}]}' } },
    { timestamp: '2026-12-09T00:00:07.000Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done!' } },
  ];
  withTempLines('rollout-2026-12-09T00-00-00-sid1.jsonl', lines, (file) => {
    const r = parseRollout(file);
    assert.equal(r.sessionId, 'sid1');
    assert.equal(r.cwd, '/tmp/proj');
    assert.equal(r.model, 'gpt-5.5');
    assert.equal(r.mode, 'bypass');
    assert.equal(r.thought, 'thinking hard');
    assert.equal(r.lastMessage, 'done!');
    assert.equal(r.todo.length, 1);
    assert.equal(r.todo[0].description, 'a');
    assert.equal(r.tool.name, 'update_plan');
    assert.equal(r.tool.status, 'running');
    assert.match(r.tool.input, /1 步计划/);
    assert.equal(r.replyState, 'done');
    assert.equal(r.lastActivityAt, Date.parse('2026-12-09T00:00:07.000Z'));
  });
});

test('ZCode db：message / part / tool_usage / todo / turn_usage', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE session (id TEXT, title TEXT, directory TEXT, permission TEXT, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE tool_usage (session_id TEXT, tool_name TEXT, status TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER, approval_status TEXT, cancelled_by_user INTEGER, error_type TEXT, error_message TEXT);
    CREATE TABLE todo (session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER);
    CREATE TABLE turn_usage (session_id TEXT, status TEXT, cancelled_by_user INTEGER, completed_at INTEGER);
    CREATE TABLE model_usage (session_id TEXT, model_id TEXT);
  `);
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, 0)').run('sess_test', 'T', '/tmp/proj', '{"mode":"build"}', 5000);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m1', 'sess_test', 1, 1000, 1000, JSON.stringify({ role: 'user', time: { created: 1000 } }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, ?)').run('p1', 'm1', 'sess_test', 1, 1000, 1000, JSON.stringify({ type: 'text', text: 'hello' }));
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'sess_test', 2, 2000, 2000, JSON.stringify({ role: 'assistant', finish: 'tool-calls', modelId: 'm', providerId: 'p', time: { created: 2000 }, tokens: { total: 100, input: 80, output: 20, cache: { read: 60, write: 0 } } }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, ?)').run('p2', 'm2', 'sess_test', 1, 2000, 2000, JSON.stringify({ type: 'reasoning', text: 'thinking...' }));
  db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?, ?)').run('p3', 'm2', 'sess_test', 2, 2000, 2000, JSON.stringify({ type: 'tool', tool: 'Bash', callID: 'c1', state: { status: 'running', input: { command: 'ls' }, output: '' } }));
  db.prepare('INSERT INTO tool_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('sess_test', 'Bash', 'completed', 1900, 2100, 200, 'none', 0, null, null);
  db.prepare('INSERT INTO todo VALUES (?, ?, ?, ?, ?)').run('sess_test', 'a', 'completed', 'high', 0);
  db.prepare('INSERT INTO todo VALUES (?, ?, ?, ?, ?)').run('sess_test', 'b', 'pending', 'low', 1);
  db.prepare('INSERT INTO turn_usage VALUES (?, ?, ?, ?)').run('sess_test', 'completed', 0, 2100);

  const s = readZcodeNativeFromDb(db, 'sess_test');
  assert.ok(s);
  assert.equal(s.cwd, '/tmp/proj');
  assert.equal(s.title, 'T');
  assert.equal(s.mode, 'auto'); // build → auto
  assert.equal(s.thought, 'thinking...');
  assert.equal(s.tool.name, 'Bash');
  assert.equal(s.tool.status, 'done'); // tool_usage 权威状态覆盖 part 的 running
  assert.equal(s.tool.durationMs, 200);
  assert.equal(s.todo.length, 2);
  assert.equal(s.replyState, 'running'); // 最新 assistant finish=tool-calls
  assert.equal(s.initialState, 'idle'); // 轮次表已完成 → 回显为 idle（优先于消息尾部）
  assert.equal(s.lastActivityAt, 2000);
  assert.equal(s.usage.contextTokens, 100);
  assert.equal(s.usage.cacheReadTokens, 60);
  db.close();
});

test('ZCode db：手动中断的轮次回显为 ended', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE session (id TEXT, title TEXT, directory TEXT, permission TEXT, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, sequence INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE turn_usage (session_id TEXT, status TEXT, cancelled_by_user INTEGER, completed_at INTEGER);
  `);
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, 0)').run('sess_cancel', 'T', '/tmp/proj', null, 3000);
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m1', 'sess_cancel', 1, 1000, 1000, JSON.stringify({ role: 'user', time: { created: 1000 } }));
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'sess_cancel', 2, 2000, 2000, JSON.stringify({ role: 'assistant', finish: 'tool-calls', time: { created: 2000 } }));
  db.prepare('INSERT INTO turn_usage VALUES (?, ?, ?, ?)').run('sess_cancel', 'cancelled', 1, 3000);

  const s = readZcodeNativeFromDb(db, 'sess_cancel');
  assert.ok(s);
  assert.equal(s.replyState, 'running'); // 取消不补写 model_io，消息尾部仍是 tool-calls
  assert.equal(s.initialState, 'ended'); // 启动回显以 turn_usage 的终态为准
  db.close();
});

test('buildNativePatch：标题不覆盖 / cwd 迁移 / todo 可清空 / usage 变化', () => {
  const cur = {
    cwd: '/old', project: 'old', title: '官方标题', model: 'm1', mode: 'ask',
    usage: { contextTokens: 10, totalTokens: 10, maxTokens: 200000, pct: 1, inputTokens: 10, outputTokens: 0, cacheHitRate: null },
    lastMessage: '', thought: '', activity: '', tool: null, todo: [{ content: 'a', status: 'pending' }], lastTool: null,
    lastActivityAt: 1000,
  };
  const patch = buildNativePatch(cur, {
    cwd: '/new/proj', title: '另一个', model: 'm2', mode: 'plan',
    usage: { contextTokens: 20, totalTokens: 20, maxTokens: 200000, inputTokens: 20, outputTokens: 0, cacheHitRate: null },
    lastMessage: 'hi', thought: 'th', activity: 'Bash · ls', tool: { name: 'Bash', status: 'running', input: 'ls', output: '', error: '' },
    todo: [], lastActivityAt: 2000,
  });
  assert.equal(patch.title, undefined); // 已有官方标题不被原生源覆盖
  assert.equal(patch.cwd, '/new/proj');
  assert.equal(patch.project, 'proj');
  assert.equal(patch.model, 'm2');
  assert.equal(patch.mode, undefined); // mode 只补空，不抢 hook 的结论
  assert.deepEqual(patch.todo, []);
  assert.equal(patch.usage.contextTokens, 20);
  assert.equal(patch.lastActivityAt, 2000);
  assert.equal(patch.lastTool, 'Bash');
  assert.equal(patch.thought, 'th');
  assert.equal(patch.activity, 'Bash · ls');
});

test('applyNativeSnapshot：不回补历史 / 不覆盖审批 / 新活动唤醒 idle', () => {
  hub.sessions.clear();
  const now = Date.now();

  // 历史会话不建卡
  const created = applyNativeSnapshot(
    { sessionId: 'old', provider: 'zcode', lastActivityAt: now - 10 * 60 * 1000 },
    { startedAt: now },
  );
  assert.equal(created, false);
  assert.equal(hub.sessions.has('old'), false);

  // 审批中不被文件的 running 打断
  hub.ensureSession('s1', 'zcode', { state: STATES.AWAITING_APPROVAL, stateChangedAt: now - 5000, lastActivityAt: now - 5000 });
  applyNativeSnapshot({ sessionId: 's1', provider: 'zcode', replyState: 'running', replyStateAt: now - 1000, lastActivityAt: now - 1000 }, { startedAt: now });
  assert.equal(hub.sessions.get('s1').state, STATES.AWAITING_APPROVAL);

  // idle 之后有新活动 → 唤醒 running
  hub.ensureSession('s2', 'zcode', { state: STATES.IDLE, stateChangedAt: now - 5000, lastActivityAt: now - 5000 });
  applyNativeSnapshot({ sessionId: 's2', provider: 'zcode', replyState: 'running', replyStateAt: now - 1000, lastActivityAt: now - 1000 }, { startedAt: now });
  assert.equal(hub.sessions.get('s2').state, STATES.RUNNING);

  // adapter 明确给出的终态优先（ZCode turn_usage 手动中断 → ended）
  const createdNew = applyNativeSnapshot(
    { sessionId: 's4', provider: 'zcode', initialState: 'ended', lastActivityAt: now },
    { startedAt: now },
  );
  assert.equal(createdNew, true);
  assert.equal(hub.sessions.get('s4').state, STATES.ENDED);
});
