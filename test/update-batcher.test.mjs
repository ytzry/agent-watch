import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createUpdateBatcher, DEFAULT_BATCH_INTERVAL_MS } from '../src/update-batcher.js';

/** 可控假时钟：测试不依赖真实 100ms 睡眠 */
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    tick(ms) {
      now += ms;
      // 循环执行本轮到期的定时器（回调里可能再调度新 timer）
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now);
        if (due.length === 0) break;
        for (const [id, t] of due) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pending() {
      return timers.size;
    },
  };
}

function harness(overrides = {}) {
  const clock = createFakeClock();
  const frames = [];
  const batcher = createUpdateBatcher({
    send: (frame) => frames.push(frame),
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
    ...overrides,
  });
  return { clock, frames, batcher };
}

test('默认批量窗口为 100ms', () => {
  assert.equal(DEFAULT_BATCH_INTERVAL_MS, 100);
});

test('同 session 多次更新合并为一条，保留最新值，满 100ms 才发送', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 's1', title: 'v1' });
  batcher.update({ id: 's1', title: 'v2' });
  batcher.update({ id: 's1', title: 'v3' });

  assert.equal(batcher.pendingCount(), 1, '同 session 只占一个 pending');
  assert.equal(clock.pending(), 1, '只在有 pending 时挂一个定时器');
  assert.equal(frames.length, 0, '未到窗口不发送');

  clock.tick(99);
  assert.equal(frames.length, 0);
  clock.tick(1);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], {
    type: 'session_updates',
    sessions: [{ id: 's1', title: 'v3' }],
  });
  assert.equal(batcher.pendingCount(), 0, 'flush 后清空 pending');
  assert.equal(clock.pending(), 0, 'flush 后清掉定时器');
});

test('多 session 合并进同一批量帧，每 session 只留最新状态', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 'a', n: 1 });
  batcher.update({ id: 'b', n: 1 });
  batcher.update({ id: 'a', n: 2 });

  assert.equal(batcher.pendingCount(), 2);
  assert.equal(clock.pending(), 1, '多个更新共用同一个 flush 定时器');
  clock.tick(100);

  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], {
    type: 'session_updates',
    sessions: [
      { id: 'a', n: 2 },
      { id: 'b', n: 1 },
    ],
  });
});

test('state_change 即时发送，丢弃同 session 的待发 update，其它 pending 继续等下一轮', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 'a', n: 1 });
  batcher.update({ id: 'b', n: 1 });

  batcher.stateChange({ id: 'a', state: 'idle', n: 2 }, 'running');
  // 不等定时器，立即发出
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], {
    type: 'state_change',
    session: { id: 'a', state: 'idle', n: 2 },
    from: 'running',
  });
  assert.equal(batcher.pendingCount(), 1, '同 session 的 pending update 已丢弃');
  assert.equal(clock.pending(), 1, '其它 session 的 pending 仍在等 flush');

  clock.tick(100);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], {
    type: 'session_updates',
    sessions: [{ id: 'b', n: 1 }],
  }, 'flush 里不应再出现被 state_change 覆盖的 a');
});

test('state_change 丢弃唯一的 pending 后，不留下空转定时器', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 'a', n: 1 });
  assert.equal(clock.pending(), 1);

  batcher.stateChange({ id: 'a', state: 'error', n: 2 }, 'running');
  assert.equal(clock.pending(), 0, 'pending 已空，定时器应取消');
  clock.tick(1000);
  assert.equal(frames.length, 1, '不应再有空的批量帧');
});

test('同一 session 多次 state_change 全部即时、按调用顺序发送（不合并）', () => {
  const { clock, frames, batcher } = harness();
  batcher.stateChange({ id: 's', state: 'running' }, 'created');
  batcher.stateChange({ id: 's', state: 'waiting_input' }, 'running');
  batcher.stateChange({ id: 's', state: 'idle' }, 'waiting_input');

  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((f) => f.type), ['state_change', 'state_change', 'state_change']);
  assert.deepEqual(frames.map((f) => f.session.state), ['running', 'waiting_input', 'idle']);
  assert.deepEqual(frames.map((f) => f.from), ['created', 'running', 'waiting_input']);
  assert.equal(clock.pending(), 0, 'state_change 不经过定时器');
});

test('state_change 之后同 session 的新 update 仍会正常攒批', () => {
  const { clock, frames, batcher } = harness();
  batcher.stateChange({ id: 's', state: 'idle' }, 'running');
  batcher.update({ id: 's', state: 'idle', lastMessage: 'done' });
  assert.equal(frames.length, 1, 'state_change 已即时发出');
  clock.tick(100);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], {
    type: 'session_updates',
    sessions: [{ id: 's', state: 'idle', lastMessage: 'done' }],
  });
});

test('无 pending 时 flush 不发帧，也不启动定时器', () => {
  const { clock, frames, batcher } = harness();
  assert.equal(clock.pending(), 0, '初始无定时器');

  batcher.flush();
  assert.equal(frames.length, 0);
  assert.equal(clock.pending(), 0);

  clock.tick(500);
  assert.equal(frames.length, 0);
});

test('手动 flush 后再次 flush / 等待均不重复发送', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 'a', n: 1 });
  batcher.flush();
  assert.equal(frames.length, 1);
  assert.equal(batcher.pendingCount(), 0);
  assert.equal(clock.pending(), 0, '手动 flush 会清掉待执行定时器');

  batcher.flush();
  clock.tick(1000);
  assert.equal(frames.length, 1);
});

test('close 清理 pending 与定时器，之后不再发送', () => {
  const { clock, frames, batcher } = harness();
  batcher.update({ id: 'a', n: 1 });
  batcher.close();
  assert.equal(batcher.pendingCount(), 0);
  assert.equal(clock.pending(), 0);

  batcher.update({ id: 'a', n: 2 });
  batcher.stateChange({ id: 'a', state: 'idle' }, 'running');
  clock.tick(1000);
  assert.equal(frames.length, 0);
});
