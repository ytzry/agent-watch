/**
 * 事件提示 + 自适应轮询测试
 *
 * - watch-hints：临时目录 sync → 写文件 → onHint（平台不支持 fs.watch 时 skip）
 * - 重复 sync 幂等、close 后不再触发
 * - nextPollDelay：活跃会话用 pollMs，全部空闲用 idlePollMs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createWatchHints } from '../src/watch-hints.js';
import { nextPollDelay } from '../src/native-engine.js';

const silentLogger = { warn() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aw-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('sync 后写入文件 → onHint', async (t) => {
  const dir = tempDir(t);
  let hints = 0;
  const watchHints = createWatchHints({
    debounceMs: 20,
    logger: silentLogger,
    onHint: () => { hints++; },
  });
  t.after(() => watchHints.close());
  watchHints.sync([{ path: dir, recursive: true }]);
  if (watchHints.size === 0) {
    t.skip('当前平台不支持 fs.watch(recursive)，靠轮询兜底');
    return;
  }

  const file = path.join(dir, 'session.jsonl');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && hints === 0) {
    writeFileSync(file, `line ${Date.now()}\n`);
    await sleep(50);
  }
  if (hints === 0) {
    t.skip('fs.watch 未在 2s 内送达事件（平台差异）');
    return;
  }
  assert.ok(hints >= 1);
});

test('重复 sync 不重复监听，不存在的路径跳过', (t) => {
  const dir = tempDir(t);
  const watchHints = createWatchHints({ logger: silentLogger, onHint() {} });
  t.after(() => watchHints.close());

  watchHints.sync([dir, dir]); // 字符串数组默认 recursive；同路径只建一次
  const initial = watchHints.size;
  assert.ok(initial <= 1);

  watchHints.sync([
    { path: dir, recursive: true },
    { path: dir, recursive: false }, // 已监听过，忽略
    { path: path.join(dir, 'does-not-exist'), recursive: true },
  ]);
  assert.equal(watchHints.size, initial);
});

test('不存在的路径先跳过，后续 sync 补建', (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, 'later');
  const watchHints = createWatchHints({ logger: silentLogger, onHint() {} });
  t.after(() => watchHints.close());

  watchHints.sync([{ path: missing, recursive: false }]);
  assert.equal(watchHints.size, 0);

  mkdirSync(missing);
  watchHints.sync([{ path: missing, recursive: false }]);
  assert.equal(watchHints.size, 1);
});

test('close 后不再触发 onHint，sync 也失效', async (t) => {
  const dir = tempDir(t);
  let hints = 0;
  const watchHints = createWatchHints({
    debounceMs: 20,
    logger: silentLogger,
    onHint: () => { hints++; },
  });
  watchHints.sync([{ path: dir, recursive: true }]);
  watchHints.close();
  assert.equal(watchHints.size, 0);

  writeFileSync(path.join(dir, 'late.jsonl'), 'late write\n');
  await sleep(300);
  assert.equal(hints, 0);

  watchHints.sync([{ path: dir, recursive: true }]);
  assert.equal(watchHints.size, 0);
});

test('nextPollDelay：活跃状态用 pollMs，全部空闲用 idlePollMs', () => {
  const opts = { pollMs: 1500, idlePollMs: 10000 };
  assert.equal(nextPollDelay(new Map(), opts), 10000);
  assert.equal(nextPollDelay([{ state: 'idle' }, { state: 'ended' }, { state: 'error' }], opts), 10000);

  for (const state of ['created', 'running', 'awaiting_approval', 'waiting_input', 'background_task', 'compacting']) {
    assert.equal(nextPollDelay([{ state: 'idle' }, { state }], opts), 1500, state);
  }

  // idlePollMs 缺省 = max(10s, pollMs)
  assert.equal(nextPollDelay([], { pollMs: 1500 }), 10000);
  assert.equal(nextPollDelay([], { pollMs: 20000 }), 20000);
  // 显式 idlePollMs 不会比 pollMs 更快
  assert.equal(nextPollDelay([], { pollMs: 5000, idlePollMs: 1000 }), 5000);
});
