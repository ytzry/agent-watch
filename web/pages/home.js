import { html, useState, useEffect, useRef } from '../lib/preact-lib.js';
import { Icon } from '../lib/icon.js';
import { TaskCard } from '../components/task-card.js';
import { SessionDetail } from '../components/session-detail.js';
import { connect, getSnapshot, subscribe } from '../lib/ws-client.js';
import { announceStateChange } from '../lib/sound.js';
import { isSmallScreen, applyRotate, resetRotate, syncLandscapeState } from '../lib/landscape.js';

/** 从快照分组里按 id 查会话（始终取最新对象，保证 WS 更新时抽屉内容跟随） */
function findSessionById(groups, id) {
  if (!id) return null;
  for (const g of groups || []) {
    for (const s of g.sessions || []) {
      if (s.id === id) return s;
    }
  }
  return null;
}

/** 首页：按项目分组的任务卡片流 + 全屏横屏 + WS 状态 */
export function Home() {
  const [snap, setSnap] = useState(getSnapshot());
  const [connected, setConnected] = useState(false);
  const [fsIcon, setFsIcon] = useState('maximize');
  const [selectedId, setSelectedId] = useState(null);
  const hostRef = useRef(null);
  const wasConnected = useRef(false);

  // WS：订阅快照/状态变化；state_change 触发声音播报
  useEffect(() => {
    const unsub = subscribe((msg) => {
      if (msg.type === 'snapshot') {
        setSnap(msg.data);
      } else if (msg.type === 'state_change') {
        announceStateChange(msg.session.state, msg.session.title, msg.session.id);
        setSnap(getSnapshot());
      } else if (msg.type === 'updated' || msg.type === 'session_update') {
        setSnap(getSnapshot());
      } else if (msg.type === 'connected') {
        if (!wasConnected.current) announceStateChange('ws_connected');
        wasConnected.current = true;
        setConnected(true);
      } else if (msg.type === 'disconnected') {
        if (wasConnected.current) announceStateChange('ws_disconnected');
        wasConnected.current = false;
        setConnected(false);
      }
    });
    connect();
    setSnap(getSnapshot());
    return unsub;
  }, []);

  // 全屏/横屏/物理转屏：宿主持久化尺寸，强制横屏时旋转
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    syncLandscapeState(host);

    const fixHeight = () => {
      const h = hostRef.current;
      if (!h) return;
      if (h.hasAttribute('data-force-landscape')) {
        applyRotate(h);
        return;
      }
      h.style.height = window.innerHeight + 'px';
      h.style.position = '';
      h.style.width = '';
    };
    fixHeight();
    const timer = setTimeout(fixHeight, 200);
    window.addEventListener('resize', fixHeight);

    const onFs = () => {
      const h = hostRef.current;
      if (!h) return;
      const inFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (inFs) {
        // 仅小屏竖屏设备自动补旋转横屏；大屏/物理横屏直接用原生布局
        if (isSmallScreen() && window.innerHeight > window.innerWidth) {
          h.setAttribute('data-force-landscape', '');
          setFsIcon('minimize');
          applyRotate(h);
        }
      } else if (h.hasAttribute('data-force-landscape')) {
        h.removeAttribute('data-force-landscape');
        resetRotate(h);
        document.body.style.overflow = '';
        setFsIcon('maximize');
      }
      fixHeight();
    };

    const onOrientation = () => {
      const h = hostRef.current;
      if (!h) return;
      if (h.hasAttribute('data-force-landscape') && window.innerWidth > window.innerHeight) {
        // 物理转为横屏：清理残留旋转，避免方向错乱
        h.removeAttribute('data-force-landscape');
        resetRotate(h);
        setFsIcon('maximize');
      } else if (
        isSmallScreen() &&
        (document.fullscreenElement || document.webkitFullscreenElement) &&
        window.innerHeight > window.innerWidth
      ) {
        // 全屏态物理转竖屏：补齐旋转
        h.setAttribute('data-force-landscape', '');
        setFsIcon('minimize');
        applyRotate(h);
      }
      fixHeight();
    };

    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    if (screen.orientation?.addEventListener) screen.orientation.addEventListener('change', onOrientation);
    else window.addEventListener('orientationchange', onOrientation);

    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', fixHeight);
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
      if (screen.orientation?.removeEventListener) screen.orientation.removeEventListener('change', onOrientation);
      else window.removeEventListener('orientationchange', onOrientation);
    };
  }, []);

  // 抽屉选中项：只存 id；会话从快照消失时自动关闭，避免指向不存在的对象
  useEffect(() => {
    if (!selectedId) return;
    if (!findSessionById(snap.groups || [], selectedId)) setSelectedId(null);
  }, [snap, selectedId]);

  const toggleLandscape = () => {
    const host = hostRef.current;
    if (!host) return;
    // 全屏中再次点击 = 退出：无条件清理旋转
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      host.removeAttribute('data-force-landscape');
      resetRotate(host);
      setFsIcon('maximize');
      document.body.style.overflow = '';
      try {
        if (screen.orientation?.unlock) screen.orientation.unlock();
        if (document.exitFullscreen) document.exitFullscreen();
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      } catch {}
      return;
    }
    // 物理横屏：点击只进全屏（已横屏无需旋转）
    if (window.innerWidth > window.innerHeight) {
      (async () => {
        try {
          if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
          else if (document.documentElement.webkitRequestFullscreen) await document.documentElement.webkitRequestFullscreen();
        } catch {}
      })();
      return;
    }
    // 物理竖屏：先全屏，再尝试原生方向锁；失败降级 transform 旋转
    (async () => {
      try {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        } else if (document.documentElement.webkitRequestFullscreen) {
          await document.documentElement.webkitRequestFullscreen();
        } else {
          throw new Error('no fullscreen api');
        }
        if (!(document.fullscreenElement || document.webkitFullscreenElement)) {
          throw new Error('fullscreen not entered');
        }
        let locked = false;
        try {
          if (screen.orientation?.lock) {
            await screen.orientation.lock('landscape');
            locked = true;
          }
        } catch {
          locked = false;
        }
        setFsIcon('minimize');
        if (!locked) {
          host.setAttribute('data-force-landscape', '');
          applyRotate(host);
        }
      } catch {
        host.setAttribute('data-force-landscape', '');
        document.body.style.overflow = 'hidden';
        setFsIcon('minimize');
        applyRotate(host);
      }
    })();
  };

  const groups = snap.groups || [];
  const selectedSession = findSessionById(groups, selectedId);
  const c = snap.counts || {};
  const waitCount = (c.awaiting_approval || 0) + (c.waiting_input || 0);
  const runningCount = c.running || 0;
  const idleCount = c.idle || 0;

  return html`
    <link rel="stylesheet" href="/pages/home.css" />
    <link rel="stylesheet" href="/components/task-card.css" />
    <link rel="stylesheet" href="/components/session-detail.css" />
    <div class="aw-home" ref=${hostRef}>
      <div class="page">
        <div class="header">
          <div class="counts">
            <span class="count-item wait"><${Icon} name="bell" /><span class="num">${waitCount}</span></span>
            <span class="count-item"><${Icon} name="loader-circle" /><span class="num">${runningCount}</span></span>
            <span class="count-item"><${Icon} name="check" /><span class="num">${idleCount}</span></span>
          </div>
          <div class="header-right">
            <div class=${connected ? 'status-dot on' : 'status-dot'}></div>
            <button class="rotate-link" type="button" aria-label="切换全屏" onClick=${toggleLandscape}>
              <${Icon} name=${fsIcon} />
            </button>
            <a class="settings-link" href="#/settings" aria-label="设置">
              <${Icon} name="settings" />
            </a>
          </div>
        </div>

        <div class="list-area">
          ${!groups.length ? html`
            <div class="empty">
              <div>暂无任务</div>
              <div class="sub">等待 agent 会话事件接入…</div>
            </div>
          ` : null}

          ${groups.map((g) => html`
            <div class="group" key=${g.project}>
              <div class="group-title">
                <span class="bar"></span>
                <span>${g.project}</span>
                <span class="count">${g.sessions.length}</span>
              </div>
              <div class="cards">
                ${(g.sessions || []).map((s) => html`
                  <${TaskCard} session=${s} key=${s.id} onOpen=${() => setSelectedId(s.id)} />
                `)}
              </div>
            </div>
          `)}
        </div>
      </div>
      <${SessionDetail} session=${selectedSession} onClose=${() => setSelectedId(null)} />
    </div>
  `;
}
