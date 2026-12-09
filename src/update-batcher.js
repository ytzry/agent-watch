/**
 * WebSocket 推送合并器（纯逻辑，可单测）
 *
 * 背景：8 个 agent 同时运行时，hub 每次 update 都会立即广播一条 session_update，
 * 前端每条都要重算快照并重渲染，消息高度碎片化。这里按 sessionId 合并普通更新，
 * 默认攒 100ms 发一帧 `{ type: 'session_updates', sessions: [publicView...] }`，
 * 同一 session 只保留最新状态。
 *
 * state_change 例外：它是前端播报声音的依据，必须即时且按序送达，绝不合并。
 * 发送 state_change 时丢弃该 session 的待发 update（state_change 自带完整 session），
 * 其它 session 的 pending 更新继续等下一轮 flush。
 *
 * 定时器惰性启动：只有 pending 非空时才挂 setTimeout，flush 后清掉；
 * 没有更新就没有定时器在跑。
 */

export const DEFAULT_BATCH_INTERVAL_MS = 100;

/**
 * @param {object} opts
 * @param {(frame: object) => void} opts.send 发送一帧（ws.js 里是广播）
 * @param {number} [opts.intervalMs] 攒批窗口，默认 100ms
 * @param {Function} [opts.setTimer] 可注入的 setTimeout（测试用）
 * @param {Function} [opts.clearTimer] 可注入的 clearTimeout（测试用）
 */
export function createUpdateBatcher({
  send,
  intervalMs = DEFAULT_BATCH_INTERVAL_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof send !== 'function') {
    throw new TypeError('createUpdateBatcher: send 必须是函数');
  }

  /** @type {Map<string, object>} sessionId -> 最新 publicView（插入顺序即发送顺序） */
  const pending = new Map();
  let timerId = null;
  let closed = false;

  function cancelTimer() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function flush() {
    if (closed) return;
    cancelTimer();
    if (pending.size === 0) return;
    const sessions = [...pending.values()];
    pending.clear();
    send({ type: 'session_updates', sessions });
  }

  function schedule() {
    if (closed || timerId !== null || pending.size === 0) return;
    timerId = setTimer(() => {
      timerId = null;
      flush();
    }, intervalMs);
  }

  /** 普通更新：同 session 覆盖为最新值，等下一次 flush 批量发送 */
  function update(session) {
    if (closed || !session || session.id == null) return;
    pending.set(session.id, session);
    schedule();
  }

  /**
   * 状态变化：即时发送，且同一 session 的待发 update 直接丢弃。
   * 同一窗口内多次 state_change 会逐条按调用顺序发出，不会只留最后一个。
   */
  function stateChange(session, from) {
    if (closed || !session || session.id == null) return;
    pending.delete(session.id);
    // 若丢掉该 update 后已无 pending，定时器也没必要再等一轮空 flush
    if (pending.size === 0) cancelTimer();
    send({ type: 'state_change', session, from });
  }

  /** 关闭：清掉定时器与 pending（setupWs 的 wss close 时调用） */
  function close() {
    closed = true;
    cancelTimer();
    pending.clear();
  }

  return {
    update,
    stateChange,
    flush,
    close,
    pendingCount: () => pending.size,
  };
}
