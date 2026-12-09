import { html } from '../lib/preact-lib.js';
import { Icon } from '../lib/icon.js';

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
const LOGO_PROVIDERS = new Set(['claude-code', 'codex', 'zcode']);

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const diff = Math.floor((Date.now() - d) / 1000);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtTokens(n) {
  if (!n || !isFinite(n) || n <= 0) return '';
  if (n >= 1e6) {
    const m = n / 1e6;
    return (m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')) + 'M';
  }
  return Math.round(n / 1e3) + 'k';
}

/** 任务卡片（纯展示组件，状态变化由 Home 的 WS 快照驱动；点击/回车打开会话详情） */
export function TaskCard({ session, onOpen }) {
  const s = session || {};
  const state = s.state || '';
  const stateLabel = STATE_LABELS[state] || state || '';
  const modeLabel = MODE_LABELS[s.mode] || (s.mode ? String(s.mode) : '');
  const provider = s.provider || 'zcode';
  const logoName = LOGO_PROVIDERS.has(provider) ? provider : 'generic';
  const logoUrl = `/assets/logos/${logoName}.svg`;

  const usage = s.usage || {};
  const hasUsage = usage.pct != null;
  const ctx = usage.contextTokens || usage.totalTokens || 0;
  const usageText = hasUsage ? `${fmtTokens(ctx)} / ${fmtTokens(usage.maxTokens || 0)} (${usage.pct}%)` : '';
  const hit = usage.cacheHitRate;
  const cacheHitText = hit != null && isFinite(hit) ? `${(hit * 100).toFixed(2)}%` : '';

  // 思考只在会话真正活跃时展示；空闲/结束卡片保留最后消息即可，避免旧思考误导
  const active = state === 'running' || state === 'compacting' || state === 'awaiting_approval';
  const thought = active ? (s.thought || '') : '';
  const toolLine = s.activity || s.lastTool || '';
  const todo = Array.isArray(s.todo) ? s.todo : [];
  const title = s.title || s.cwd || '（无标题）';
  const lastMessage = s.lastMessage || '';
  const modelLabel = s.model || '';
  const subagentRunning = s.subagentRunning || 0;
  const timeLabel = formatTime(s.updatedAt);
  const badgeClass = `aw-badge state-${state}`;
  const openDetail = () => {
    if (typeof onOpen === 'function') onOpen();
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      openDetail();
    }
  };

  return html`
    <div
      class="aw-task-card"
      data-provider=${provider}
      role="button"
      tabindex="0"
      aria-haspopup="dialog"
      aria-label=${`查看会话详情：${title}`}
      title="查看会话详情"
      onClick=${openDetail}
      onKeyDown=${onKeyDown}
    >
      <div class="card">
        <div class="bg-logo"><img src=${logoUrl} alt="" /></div>
        <div class="main">
          <div class="top">
            <span class="title">${title}</span>
            <span class=${badgeClass}>${stateLabel}</span>
            ${modeLabel ? html`<span class="mode">${modeLabel}</span>` : null}
          </div>
          <div class="meta">
            ${modelLabel ? html`<span><${Icon} name="cpu" />${modelLabel}</span>` : null}
            ${toolLine ? html`<span><${Icon} name="wrench" />${toolLine}</span>` : null}
            ${subagentRunning ? html`<span><${Icon} name="git-branch" />子代理 ×${subagentRunning}</span>` : null}
          </div>
          ${lastMessage ? html`<div class="msg">${lastMessage}</div>` : null}
          ${thought ? html`<div class="thought"><span class="tag">思考</span>${thought}</div>` : null}
          ${todo.length ? html`
            <div class="todos">
              ${todo.map((t, i) => {
                const done = t.status === 'completed' || t.status === 'done';
                return html`
                  <div class=${done ? 'todo done' : 'todo'} key=${`${i}-${t.content || t.description || ''}`}>
                    <span class="dot"><${Icon} name="check" /></span>
                    <span class="text">${t.content || t.description}</span>
                  </div>
                `;
              })}
            </div>
          ` : null}
          ${hasUsage ? html`
            <div class="usage"><div class="usage-bar" style=${`width:${usage.pct || 0}%`}></div></div>
            <div class="usage-text">
              <${Icon} name="gauge" />${usageText}${cacheHitText ? html`<span> · 缓存 ${cacheHitText}</span>` : null}
            </div>
          ` : null}
          <div class="time"><${Icon} name="clock" />${timeLabel}</div>
        </div>
      </div>
    </div>
  `;
}
