/**
 * 原生会话引擎（Native Source Engine）
 *
 * 统一驱动各 adapter 的 `native` 能力：
 *   list({ since, limit }) → 轻量索引（sessionId + signature）
 *   read(sessionId, row)   → 实时快照（内容/工具/思考/todo/用量）
 *
 * 与 hook 的分工：
 *   - hook 是**状态权威**（prompt / 审批 / 提问 / 结束 / 子代理）
 *   - 原生源是**内容权威**（正在想什么、在跑什么工具、工具结果、todo、真实用量）
 * 所以这里只补内容字段；状态仅在"新一轮活动确实晚于上次状态变化"时收敛，
 * 不覆盖审批/提问/手动中断等主动状态。
 */
import { getAdapter, listAdapters } from './adapters/index.js';
import { hub, STATES } from './hub.js';
import { computeUsage } from './session-files.js';
import { projectFromCwd } from './hooks/ingest.js';
import { createWatchHints } from './watch-hints.js';

const POLL_MS = 1500;
const IDLE_POLL_MS = 10_000;
const WATCH_DEBOUNCE_MS = 120;
const RESTORE_WINDOW_MS = 5 * 60 * 1000; // 启动时回补的活跃窗口
const MAX_WINDOW_MS = 10 * 60 * 1000; // 单次 tick 最多回看多久，防长任务漏窗口
const OVERLAP_MS = 2000; // 相邻 tick 重叠，覆盖 tick 执行期间的新写入
const MAX_SIGNATURES = 2000;

let restoreWindowMs = RESTORE_WINDOW_MS;

function sameUsage(a, b) {
  if (!a || !b) return false;
  return (
    a.contextTokens === b.contextTokens &&
    a.totalTokens === b.totalTokens &&
    a.maxTokens === b.maxTokens &&
    a.pct === b.pct &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheHitRate === b.cacheHitRate
  );
}

function sameTool(a, b) {
  if (!a || !b) return false;
  return a.name === b.name && a.status === b.status && a.input === b.input && a.output === b.output && a.error === b.error;
}

function todoKey(t) {
  return `${t?.content ?? t?.description ?? ''}\u0000${t?.status ?? ''}`;
}

function sameTodo(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return a.length === b.length && a.every((t, i) => todoKey(t) === todoKey(b[i]));
}

/** 会话首次出现时的状态。
 * adapter 可用 initialState 覆盖（例如 ZCode 的 turn_usage 终态：手动中断 → ended），
 * 其余按最后一条回复的状态推断。 */
function initialStateOf(snap) {
  if (snap.initialState && Object.values(STATES).includes(snap.initialState)) return snap.initialState;
  if (snap.replyState === 'done') return STATES.IDLE;
  if (snap.replyState === 'running') return STATES.RUNNING;
  return STATES.WAITING_INPUT;
}

/**
 * 计算内容字段的增量 patch（纯函数，便于测试）。
 * 状态字段不在这里处理——调用方按"是否真的新一轮"单独收敛。
 */
export function buildNativePatch(cur, snap) {
  const patch = {};
  if (snap.cwd && snap.cwd !== cur.cwd) {
    patch.cwd = snap.cwd;
    patch.project = projectFromCwd(snap.cwd);
  }
  if (snap.title && !cur.title) patch.title = snap.title;
  if (snap.model && snap.model !== cur.model) patch.model = snap.model;
  if (snap.mode && !cur.mode) patch.mode = snap.mode;

  const usage = snap.usage ? computeUsage(snap.usage) : null;
  if (usage && !sameUsage(usage, cur.usage)) patch.usage = usage;

  if (snap.lastMessage && snap.lastMessage !== cur.lastMessage) patch.lastMessage = snap.lastMessage;
  if (snap.thought != null && snap.thought !== cur.thought) patch.thought = snap.thought;
  if (snap.activity != null && snap.activity !== cur.activity) patch.activity = snap.activity;

  if (snap.tool) {
    if (snap.tool.name && snap.tool.name !== cur.lastTool) patch.lastTool = snap.tool.name;
    if (!sameTool(snap.tool, cur.tool)) patch.tool = snap.tool;
  }
  // todo 是权威源时允许清空（ZCode 的 todo 表 / Claude 的空 TodoWrite / Codex 的 plan）
  if (Array.isArray(snap.todo) && !sameTodo(snap.todo, cur.todo)) patch.todo = snap.todo;

  if (snap.lastActivityAt && snap.lastActivityAt > (cur.lastActivityAt || 0)) {
    patch.lastActivityAt = snap.lastActivityAt;
  }
  return patch;
}

/**
 * 把一个原生快照应用到 hub。
 * @param {object} snap NativeSession
 * @param {{startedAt?: number}} [opts] 引擎启动时间（用于防止回补历史会话）
 * @returns {boolean} 是否创建了新会话
 */
export function applyNativeSnapshot(snap, { startedAt = 0, windowMs = restoreWindowMs } = {}) {
  if (!snap?.sessionId) return false;

  let cur = hub.sessions.get(snap.sessionId);
  let created = false;
  if (!cur) {
    // 只回补"最近还在活动"的会话；历史会话不建卡（避免面板堆旧任务）
    if (!snap.lastActivityAt || snap.lastActivityAt < startedAt - windowMs) return false;
    cur = hub.ensureSession(snap.sessionId, snap.provider, {
      cwd: snap.cwd || '',
      project: snap.cwd ? projectFromCwd(snap.cwd) : '',
      title: snap.title || '',
      model: snap.model || '',
      mode: snap.mode || null,
      usage: snap.usage ? computeUsage(snap.usage) : null,
      state: initialStateOf(snap),
      lastActivityAt: snap.lastActivityAt,
      stateChangedAt: snap.lastActivityAt,
      updatedAt: snap.lastActivityAt,
    });
    created = true;
  }

  const prevState = cur.state;
  const prevStateAt = cur.stateChangedAt || 0;
  const patch = buildNativePatch(cur, snap);
  if (Object.keys(patch).length) hub.update(snap.sessionId, patch, { activity: false });
  if (created) return true; // 首次创建已按 replyState 定状态；下轮再参与收敛

  if (snap.replyState === 'running') {
    // 用"回复结论时间"和"最近对话活动时间"里较新的一个：用户刚发新 prompt、
    // assistant 行还没落盘时，lastActivityAt 已经是新时间，能更快唤醒 idle。
    const at = Math.max(snap.replyStateAt || 0, snap.lastActivityAt || 0);
    const canPromote =
      prevState !== STATES.ENDED &&
      prevState !== STATES.AWAITING_APPROVAL &&
      !(prevState === STATES.WAITING_INPUT && cur.waitingForInput) &&
      prevState !== STATES.RUNNING &&
      at > prevStateAt;
    if (canPromote) {
      hub.update(snap.sessionId, { state: STATES.RUNNING }, { stateChangedBy: 'native_running' });
    }
  } else if (snap.replyState === 'done' && snap.replyStateAt) {
    // 复用 hub 的收敛规则：不打断审批/提问/后台任务等主动状态。
    // 必须带"结论落盘时间"——没有它就无法区分本轮完成和上一轮遗留，宁可不动。
    hub.applyReplyState(snap.sessionId, 'done', { at: snap.replyStateAt });
  }
  return false;
}

/** 活跃状态：存在任一即快速轮询；只有 idle / ended / error 时降频 */
export const ACTIVE_STATES = new Set([
  STATES.CREATED,
  STATES.RUNNING,
  STATES.AWAITING_APPROVAL,
  STATES.WAITING_INPUT,
  STATES.BACKGROUND_TASK,
  STATES.COMPACTING,
]);

/**
 * 根据当前会话状态算下一轮轮询延迟（纯函数，便于测试）。
 * @param {Map<string, {state?: string}>|Iterable<{state?: string}>} sessions
 * @param {{pollMs?: number, idlePollMs?: number}} [opts]
 * @returns {number} 活跃 → pollMs；全部空闲 → idlePollMs（默认 max(10s, pollMs)）
 */
export function nextPollDelay(sessions, { pollMs = POLL_MS, idlePollMs } = {}) {
  const fast = Number(pollMs) > 0 ? Number(pollMs) : POLL_MS;
  const slowRaw = Number(idlePollMs);
  const slow = Number.isFinite(slowRaw) && slowRaw > 0 ? Math.max(slowRaw, fast) : Math.max(IDLE_POLL_MS, fast);
  let iterable = [];
  if (sessions instanceof Map) iterable = sessions.values();
  else if (Array.isArray(sessions) || (sessions && typeof sessions[Symbol.iterator] === 'function')) iterable = sessions;
  else if (sessions && typeof sessions === 'object') iterable = Object.values(sessions);
  for (const session of iterable) {
    if (session && ACTIVE_STATES.has(session.state)) return fast;
  }
  return slow;
}

let timer = null;
let running = false;
let pending = false; // tick 运行期间收到 hint → 结束后立即补跑一次
let stopped = true;
let engineId = 0; // stop/start 代际，防止旧 tick 在重启后继续调度
let watchHints = null;
const lastSig = new Map();
const lastErrAt = new Map();

function logError(key, err) {
  const now = Date.now();
  if (now - (lastErrAt.get(key) || 0) < 60_000) return;
  lastErrAt.set(key, now);
  console.warn(`[native] ${key}:`, err?.message || err);
}

function rememberSignature(key, sig) {
  if (lastSig.size >= MAX_SIGNATURES) lastSig.clear();
  lastSig.set(key, sig);
}

/**
 * 启动原生会话引擎。
 *
 * 发现机制 = fs.watch 事件提示 + 自适应轮询兜底：
 *   - 各 adapter 的 native.watchPaths() 提供官方存储路径，事件经 120ms debounce 触发 tick
 *   - tick 运行期间到达的事件记为 pending，结束立即补跑一次（不并发）
 *   - 有活跃会话按 pollMs（默认 1.5s）、全部空闲按 idlePollMs（默认 10s）递归 setTimeout
 *   - watch=false（AW_NATIVE_WATCH=0）时没有事件提示，固定 pollMs 轮询
 * 服务启动时回补最近 5 分钟的活跃会话（启动回显也走这一条通道）。
 */
export function startNativeEngine({
  pollMs = POLL_MS,
  idlePollMs,
  windowMs = RESTORE_WINDOW_MS,
  watch: watchEnabled = true,
  watchDebounceMs = WATCH_DEBOUNCE_MS,
} = {}) {
  if (!stopped) return timer;
  stopped = false;
  const id = ++engineId;
  restoreWindowMs = Math.max(0, Number(windowMs) || RESTORE_WINDOW_MS);
  const pollEvery = Number(pollMs) > 0 ? Number(pollMs) : POLL_MS;
  const idleRaw = Number(idlePollMs);
  // 降频不能比正常轮询还快；watch 关闭时由调用方回退固定 pollMs
  const idleEvery = Number.isFinite(idleRaw) && idleRaw > 0 ? Math.max(idleRaw, pollEvery) : Math.max(IDLE_POLL_MS, pollEvery);
  const startedAt = Date.now();
  let since = startedAt - restoreWindowMs;

  /** 收集各 adapter 的监听路径并幂等同步（路径可能后来才出现，每轮 tick 后都试一次） */
  const syncWatchers = () => {
    if (!watchHints || stopped || id !== engineId) return;
    const paths = [];
    for (const name of listAdapters()) {
      const adapter = getAdapter(name);
      if (!adapter?.native?.watchPaths) continue;
      try {
        const extra = adapter.native.watchPaths();
        if (Array.isArray(extra)) paths.push(...extra);
      } catch (err) {
        logError(`${name}.watchPaths`, err);
      }
    }
    watchHints.sync(paths);
  };

  function schedule(delay) {
    if (stopped || id !== engineId) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      requestTick();
    }, Math.max(0, Number(delay) || 0));
    timer.unref?.();
  }

  function requestTick() {
    if (stopped || id !== engineId) return;
    if (running) {
      pending = true; // 不并发，结束后补跑
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    void tick();
  }

  const tick = async () => {
    if (stopped || id !== engineId) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = false;
    const tickStart = Date.now();
    // 回看窗口不能小于配置的启动回补窗口（否则 AW_NATIVE_WINDOW_MS=2h 会被 10min 上限吃掉）
    const maxLookback = Math.max(MAX_WINDOW_MS, restoreWindowMs);
    const from = Math.max(since, tickStart - maxLookback);
    try {
      for (const name of listAdapters()) {
        const adapter = getAdapter(name);
        if (!adapter?.native?.list) continue;
        let rows = [];
        try {
          rows = await adapter.native.list({ since: from, limit: 50 });
        } catch (err) {
          logError(`${name}.list`, err);
          continue;
        }
        for (const row of rows) {
          if (!row?.sessionId) continue;
          const key = `${name}:${row.sessionId}`;
          if (lastSig.get(key) === row.signature) continue;
          try {
            const snap = await adapter.native.read(row.sessionId, row);
            // 读成功（无论有没有内容）都记签名，避免对"确认无会话"的行每轮重读
            rememberSignature(key, row.signature);
            if (snap) applyNativeSnapshot(snap, { startedAt });
          } catch (err) {
            logError(`${name}.read`, err);
          }
        }
      }
    } catch (err) {
      logError('engine.tick', err);
    } finally {
      // 代际守卫：stop 后旧 tick 不得改共享状态（否则会和新引擎的 tick 抢 running 标记）
      if (id === engineId) {
        since = tickStart - OVERLAP_MS;
        running = false;
      }
      if (stopped || id !== engineId) return;
      // 新目录/新会话库可能在运行中才出现 → 每轮结束再幂等 sync 一次
      try {
        syncWatchers();
      } catch (err) {
        logError('engine.syncWatchers', err);
      }
      if (pending) {
        pending = false;
        tick().catch((err) => logError('engine.tick', err)); // 事件在 tick 期间到达：立即补跑一次（仍不并发）
        return;
      }
      // 无 watch 时没有事件提示，固定 pollMs 兜底；有 watch 时按会话状态自适应降频
      const delay = watchEnabled
        ? nextPollDelay(hub.sessions, { pollMs: pollEvery, idlePollMs: idleEvery })
        : pollEvery;
      schedule(delay);
    }
  };

  if (watchEnabled) {
    watchHints = createWatchHints({
      debounceMs: watchDebounceMs,
      logger: console,
      onHint: () => requestTick(),
    });
    syncWatchers();
  }

  tick().catch((err) => logError('engine.tick', err));
  return timer;
}

/** 停止引擎（测试/优雅退出用） */
export function stopNativeEngine() {
  stopped = true;
  engineId++;
  if (timer) clearTimeout(timer);
  timer = null;
  running = false;
  pending = false;
  try {
    watchHints?.close();
  } catch {}
  watchHints = null;
  lastSig.clear();
}
