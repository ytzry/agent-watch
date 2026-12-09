import { html, useState, useEffect, useRef } from '../lib/preact-lib.js';
import { Icon } from '../lib/icon.js';

/**
 * 会话详情抽屉
 * - 桌面：右侧滑出 420px 面板 + 半透明遮罩
 * - 窄屏（<640px）：底部上滑，最大高度 88vh
 * - 强制横屏（.aw-home[data-force-landscape]）：fixed 定位在旋转宿主内，随宿主一起旋转
 *
 * 只读 Home 通过 selectedId 从 WS 快照里查出的 session；快照更新时
 * session 对象替换，组件自然重渲染，抽屉内容跟随变化。
 */

const STATE_LABELS = {
  created: '新建',
  running: '执行中',
  awaiting_approval: '等待审批',
  waiting_input: '等待回复',
  idle: '已完成',
  background_task: '后台任务',
  compacting: '压缩中',
  error: '错误',
  ended: '已结束',
};

const MODE_LABELS = {
  ask: '询问',
  auto: '自动',
  plan: '计划',
  acceptEdits: '接受编辑',
  bypass: '完全访问',
};

const PROVIDER_LABELS = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  zcode: 'ZCode',
  qwen: 'Qwen',
  gemini: 'Gemini',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  antigravity: 'Antigravity',
};

const TOOL_STATUS_LABELS = {
  running: '执行中',
  done: '已完成',
  completed: '已完成',
  error: '失败',
  failed: '失败',
};

const LOGO_PROVIDERS = new Set(['claude-code', 'codex', 'zcode']);

function fmtTokens(n) {
  if (!n || !isFinite(n) || n <= 0) return '0';
  if (n >= 1e6) {
    const m = n / 1e6;
    return (m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')) + 'M';
  }
  if (n >= 1e3) return (n >= 1e4 ? Math.round(n / 1e3) : (n / 1e3).toFixed(1).replace(/\.0$/, '')) + 'k';
  return String(Math.round(n));
}

function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function fmtRelative(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** 绝对时间 + 相对时间，例如「2026/12/09 15:30:00（3 分钟前）」 */
function fmtTimePair(ts) {
  const abs = fmtDateTime(ts);
  if (!abs) return '';
  const rel = fmtRelative(ts);
  return rel ? `${abs}（${rel}）` : abs;
}

function fmtDuration(ms) {
  if (ms == null || !isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms < 60000) {
    const s = ms / 1000;
    return `${s >= 10 ? Math.round(s) : s.toFixed(1).replace(/\.0$/, '')} 秒`;
  }
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

/** 对象/数组/字符串统一格式化：字符串原样，对象 JSON 美化，便于 <pre> 展示 */
function fmtValue(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function todoState(t) {
  const st = String(t?.status || '').toLowerCase();
  if (st === 'completed' || st === 'done' || st === 'success') return 'done';
  if (st === 'in_progress' || st === 'in-progress' || st === 'running' || st === 'active') return 'active';
  return 'pending';
}

function todoText(t) {
  if (typeof t === 'string') return t;
  return t?.content || t?.description || t?.activeForm || t?.name || '';
}

/** 穿透 shadow root 取真实焦点元素（document.activeElement 只会停在宿主上） */
function deepActiveElement() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

function subagentInfo(a, i) {
  if (typeof a === 'string') return { title: a, status: '', meta: '' };
  const o = a || {};
  const title = o.description || o.title || o.name || o.agentType || o.type || o.id || `子代理 ${i + 1}`;
  const status = String(o.status || (o.running ? 'running' : ''));
  const usage = o.usage || {};
  const tokens = usage.totalTokens || usage.contextTokens || o.totalTokens || o.tokens || 0;
  const parts = [
    o.model || o.modelId || '',
    tokens ? fmtTokens(tokens) : '',
    o.durationMs != null ? fmtDuration(o.durationMs) : '',
  ].filter(Boolean);
  return { title, status, meta: parts.join(' · ') };
}

/** 详情抽屉（session 为 null 时播放退出动画后卸载） */
export function SessionDetail({ session, onClose }) {
  // shown：退场动画期间保留最后一份内容；open：控制遮罩/面板 transition
  const [shown, setShown] = useState(session || null);
  const [open, setOpen] = useState(false);
  const closeRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const isOpen = !!session;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // 打开期间 WS 更新会替换 session 对象：只更新展示数据，不重播入场动画
  useEffect(() => {
    if (session) setShown(session);
  }, [session]);

  useEffect(() => {
    let raf = 0;
    let timer = 0;
    if (isOpen) {
      // rAF 触发 transition；后台/不可见标签页里 rAF 可能被暂停，定时器兜底保证必开
      raf = requestAnimationFrame(() => setOpen(true));
      timer = setTimeout(() => setOpen(true), 60);
    } else {
      setOpen(false);
      // 等 transition 结束再卸载内容；若期间重新打开，cleanup 会清掉定时器
      timer = setTimeout(() => setShown(null), 260);
    }
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [isOpen]);

  // 滚动锁定：记录并恢复 body 原 overflow；若期间全屏逻辑改写过则不覆盖
  useEffect(() => {
    if (!isOpen) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      if (document.body.style.overflow === 'hidden') document.body.style.overflow = prev;
    };
  }, [isOpen]);

  // Esc 关闭 + 打开时聚焦关闭按钮、关闭后归还焦点
  useEffect(() => {
    if (!isOpen) return undefined;
    const prevFocus = deepActiveElement();
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current?.();
      }
    };
    document.addEventListener('keydown', onKey, true);
    const timer = setTimeout(() => closeRef.current?.focus?.({ preventScroll: true }), 30);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      clearTimeout(timer);
      try {
        prevFocus?.focus?.({ preventScroll: true });
      } catch {}
    };
  }, [isOpen]);

  if (!shown) return null;

  const s = shown;
  const provider = s.provider || 'zcode';
  const logoName = LOGO_PROVIDERS.has(provider) ? provider : 'generic';
  const logoUrl = `/assets/logos/${logoName}.svg`;
  const title = s.title || s.cwd || '（无标题）';
  const state = s.state || '';
  const stateLabel = STATE_LABELS[state] || state || '未知';
  const modeLabel = MODE_LABELS[s.mode] || (s.mode ? String(s.mode) : '');
  const providerLabel = PROVIDER_LABELS[provider] || provider;

  const usage = s.usage || null;
  const ctx = usage ? (usage.contextTokens || usage.totalTokens || 0) : 0;
  const pct = usage && usage.pct != null && isFinite(usage.pct)
    ? Math.max(0, Math.min(100, Math.round(usage.pct)))
    : null;
  const cacheHit = usage && usage.cacheHitRate != null && isFinite(usage.cacheHitRate)
    ? `${(usage.cacheHitRate * 100).toFixed(2)}%`
    : '—';

  const tool = s.tool || null;
  const toolStatus = tool?.status || '';
  const toolStatusLabel = TOOL_STATUS_LABELS[toolStatus] || toolStatus || '未知';
  let toolDuration = '';
  if (tool) {
    if (tool.durationMs != null) toolDuration = fmtDuration(tool.durationMs);
    else if (tool.status === 'running' && tool.startedAt) toolDuration = fmtDuration(Date.now() - tool.startedAt);
  }

  const todo = Array.isArray(s.todo) ? s.todo : [];
  const doneTodos = todo.filter((t) => todoState(t) === 'done').length;
  const subagents = Array.isArray(s.subagents) ? s.subagents : [];
  const subagentRunning = s.subagentRunning || 0;
  // 有工具详情时不再重复展示同名的 lastTool（原生源 activity 为空、tool.name 已足够）
  const activity = s.activity || (tool ? '' : s.lastTool || '');
  const thought = s.thought || '';
  const lastMessage = s.lastMessage || '';

  const metaRows = [
    { icon: 'cpu', label: '模型', value: s.model || '—' },
    { icon: 'folder', label: '项目', value: s.project || '—' },
    { icon: 'terminal', label: '工作目录', value: s.cwd || '—', mono: true },
    { icon: 'clock', label: '开始时间', value: fmtDateTime(s.startedAt) || '—' },
    {
      icon: 'activity',
      label: '最近活动',
      value: fmtTimePair(s.lastActivityAt || s.updatedAt) || '—',
    },
    {
      icon: 'git-branch',
      label: '子代理',
      value: subagentRunning > 0
        ? `${subagentRunning} 个运行中${subagents.length ? ` · 共 ${subagents.length} 个` : ''}`
        : (subagents.length ? `共 ${subagents.length} 个` : '无'),
    },
  ];
  if (s.endedAt) metaRows.push({ icon: 'clock', label: '结束时间', value: fmtDateTime(s.endedAt) || '—' });
  metaRows.push({ icon: 'hash', label: '会话 ID', value: s.id || '—', mono: true });

  return html`
    <div class=${`aw-session-detail${open ? ' open' : ''}`} data-provider=${provider}>
      <div class="sd-mask" aria-hidden="true" onClick=${() => onCloseRef.current?.()}></div>
      <aside class="sd-panel" role="dialog" aria-modal="true" aria-labelledby="aw-sd-title">
        <header class="sd-head">
          <div class="sd-logo"><img src=${logoUrl} alt="" /></div>
          <div class="sd-head-main">
            <div class="sd-title" id="aw-sd-title">${title}</div>
            <div class="sd-badges">
              <span class=${`aw-badge state-${state}`}>${stateLabel}</span>
              ${modeLabel ? html`<span class="sd-mode">${modeLabel}</span>` : null}
              <span class="sd-provider">${providerLabel}</span>
            </div>
          </div>
          <button
            class="sd-close"
            type="button"
            aria-label="关闭会话详情"
            ref=${closeRef}
            onClick=${() => onCloseRef.current?.()}
          >
            <${Icon} name="x" />
          </button>
        </header>

        <div class="sd-body">
          <section class="sd-section">
            <div class="sd-section-title"><${Icon} name="cpu" />元信息</div>
            <dl class="sd-meta">
              ${metaRows.map((r) => html`
                <div class="sd-kv" key=${r.label + r.value}>
                  <dt><${Icon} name=${r.icon} />${r.label}</dt>
                  <dd class=${r.mono ? 'mono' : ''}>${r.value}</dd>
                </div>
              `)}
            </dl>
          </section>

          ${usage ? html`
            <section class="sd-section">
              <div class="sd-section-title">
                <${Icon} name="gauge" />用量
                ${pct != null ? html`<span class="sd-section-extra">${pct}%</span>` : null}
              </div>
              ${pct != null ? html`
                <div class="sd-usage"><div class=${`sd-usage-bar${pct >= 90 ? ' high' : ''}`} style=${`width:${pct}%`}></div></div>
                <div class="sd-usage-caption">
                  <span>上下文 ${fmtTokens(ctx)} / ${fmtTokens(usage.maxTokens || 0)}</span>
                  ${usage.sessionTotalTokens ? html`<span>累计 ${fmtTokens(usage.sessionTotalTokens)}</span>` : null}
                </div>
              ` : null}
              <div class="sd-stats">
                <div class="sd-stat">
                  <span>输入</span>
                  <strong>${fmtTokens(usage.inputTokens)}</strong>
                </div>
                <div class="sd-stat">
                  <span>输出</span>
                  <strong>${fmtTokens(usage.outputTokens)}</strong>
                </div>
                <div class="sd-stat">
                  <span>缓存命中</span>
                  <strong>${cacheHit}</strong>
                </div>
                <div class="sd-stat">
                  <span>缓存读取</span>
                  <strong>${usage.cacheReadTokens ? fmtTokens(usage.cacheReadTokens) : '—'}</strong>
                </div>
              </div>
            </section>
          ` : null}

          <section class="sd-section">
            <div class="sd-section-title"><${Icon} name="wrench" />当前动作 / 工具</div>
            ${activity ? html`<div class="sd-activity"><${Icon} name="activity" /><span>${activity}</span></div>` : null}
            ${tool ? html`
              <div class="sd-tool">
                <div class="sd-tool-head">
                  <span class="sd-tool-name">${tool.name || '工具'}</span>
                  <span class=${`sd-tool-status ${toolStatus}`}>${toolStatusLabel}</span>
                  ${toolDuration ? html`<span class="sd-tool-dur"><${Icon} name="clock" />${toolDuration}</span>` : null}
                </div>
                ${tool.startedAt || tool.completedAt ? html`
                  <div class="sd-tool-times">
                    ${tool.startedAt ? `开始 ${fmtDateTime(tool.startedAt)}` : ''}
                    ${tool.completedAt ? `${tool.startedAt ? ' · ' : ''}结束 ${fmtDateTime(tool.completedAt)}` : ''}
                  </div>
                ` : null}
                ${tool.input ? html`
                  <div class="sd-field">
                    <div class="sd-label">输入</div>
                    <pre class="sd-pre">${fmtValue(tool.input)}</pre>
                  </div>
                ` : null}
                ${tool.error ? html`
                  <div class="sd-field">
                    <div class="sd-label error">错误</div>
                    <pre class="sd-pre sd-pre-error">${fmtValue(tool.error)}</pre>
                  </div>
                ` : null}
                ${tool.output ? html`
                  <div class="sd-field">
                    <div class="sd-label">输出</div>
                    <pre class="sd-pre">${fmtValue(tool.output)}</pre>
                  </div>
                ` : null}
                ${!tool.input && !tool.output && !tool.error ? html`
                  <div class="sd-empty-line">暂无工具输入/输出</div>
                ` : null}
              </div>
            ` : html`
              <div class="sd-empty-line">${activity ? '暂无工具详情' : '暂无工具调用'}</div>
            `}
          </section>

          ${thought ? html`
            <section class="sd-section">
              <div class="sd-section-title">
                <${Icon} name="sparkles" />思考
                <span class="sd-section-extra soft">当前片段，非完整历史</span>
              </div>
              <div class="sd-thought">${thought}</div>
            </section>
          ` : null}

          ${lastMessage ? html`
            <section class="sd-section">
              <div class="sd-section-title"><${Icon} name="message-square" />最后消息</div>
              <pre class="sd-pre sd-message">${lastMessage}</pre>
            </section>
          ` : null}

          ${todo.length ? html`
            <section class="sd-section">
              <div class="sd-section-title">
                <${Icon} name="list-checks" />待办
                <span class="sd-section-extra">${doneTodos}/${todo.length}</span>
              </div>
              <ul class="sd-todos">
                ${todo.map((t, i) => {
                  const st = todoState(t);
                  return html`
                    <li class=${`sd-todo ${st}`} key=${`${i}-${todoText(t)}`}>
                      <span class="sd-todo-dot">
                        ${st === 'done' ? html`<${Icon} name="check" />` : null}
                        ${st === 'active' ? html`<${Icon} name="loader-circle" />` : null}
                      </span>
                      <span class="sd-todo-text">${todoText(t)}</span>
                      <span class="sd-todo-status">${st === 'done' ? '已完成' : st === 'active' ? '进行中' : '待办'}</span>
                    </li>
                  `;
                })}
              </ul>
            </section>
          ` : null}

          ${subagents.length || subagentRunning ? html`
            <section class="sd-section">
              <div class="sd-section-title">
                <${Icon} name="bot" />子代理
                ${subagentRunning ? html`<span class="sd-section-extra">${subagentRunning} 个运行中</span>` : null}
              </div>
              ${subagents.length ? html`
                <ul class="sd-subagents">
                  ${subagents.map((a, i) => {
                    const info = subagentInfo(a, i);
                    return html`
                      <li class="sd-subagent" key=${`${i}-${info.title}`}>
                        <${Icon} name="bot" />
                        <div class="sd-subagent-main">
                          <div class="sd-subagent-title">
                            <span>${info.title}</span>
                            ${info.status ? html`<span class=${`sd-tool-status ${info.status}`}>${TOOL_STATUS_LABELS[String(info.status).toLowerCase()] || info.status}</span>` : null}
                          </div>
                          ${info.meta ? html`<div class="sd-subagent-meta">${info.meta}</div>` : null}
                        </div>
                      </li>
                    `;
                  })}
                </ul>
              ` : html`<div class="sd-empty-line">运行中的子代理暂无明细</div>`}
            </section>
          ` : null}
        </div>
      </aside>
    </div>
  `;
}
