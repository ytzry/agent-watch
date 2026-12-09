import { WebSocketServer } from 'ws';
import { hub } from './hub.js';
import { createUpdateBatcher, DEFAULT_BATCH_INTERVAL_MS } from './update-batcher.js';

/**
 * @param {import('node:http').Server} server
 * @param {object} [opts]
 * @param {number} [opts.batchIntervalMs] 普通更新攒批窗口；<= 0 关闭合并、回退旧的单条 session_update 广播
 */
export function setupWs(server, { batchIntervalMs = DEFAULT_BATCH_INTERVAL_MS } = {}) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const batching = Number.isFinite(batchIntervalMs) && batchIntervalMs > 0;

  /** 广播一帧给所有已连接客户端 */
  function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(data);
    }
  }

  const batcher = batching ? createUpdateBatcher({ send: broadcast, intervalMs: batchIntervalMs }) : null;

  wss.on('connection', (ws) => {
    // 先 flush：避免新客户端拿到全量快照后，又被攒批里的旧视图覆盖回退。
    // 同一 socket 上 flush 帧在前、snapshot 在后，最终状态以快照为准。
    batcher?.flush();
    // 连接即推全量快照
    ws.send(JSON.stringify({ type: 'snapshot', data: hub.snapshot() }));
    // 补发最近事件（前端重连后能恢复状态）
    ws.send(JSON.stringify({ type: 'events', data: hub.recentEvents(50) }));

    // 应用层心跳：响应前端 ping，用作连接假死探测
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg && msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      } catch {}
    });
  });

  // hub 变化 → 广播。state_change 即时按序发送，普通更新交给 batcher 合并。
  function onHubChange(session, meta = {}) {
    // 无客户端时不攒批、不启动定时器（连接时会推全量快照）
    if (wss.clients.size === 0) return;
    const view = hub.publicView(session);
    if (meta.event === 'state_change') {
      if (batcher) batcher.stateChange(view, meta.from);
      else broadcast({ type: 'state_change', session: view, from: meta.from });
      return;
    }
    if (batcher) batcher.update(view);
    // 兼容旧前端：关闭合并时保留原有 session_update 单条格式
    else broadcast({ type: 'session_update', session: view, from: meta.from });
  }
  hub.on('change', onHubChange);

  wss.on('close', () => {
    hub.off('change', onHubChange);
    batcher?.close();
  });

  wss.on('error', (err) => console.error('[ws] error:', err.message));
  return wss;
}
