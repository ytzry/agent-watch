import { html, useState, useEffect, useRef } from '../lib/preact-lib.js';
import { Icon } from '../lib/icon.js';
import { Select } from '../components/aw-select.js';
import { isSmallScreen, applyRotate, resetRotate } from '../lib/landscape.js';
import {
  getSettings, getMasterVolume, setSetting, setMasterVolume, playSound,
  getVoiceSettings, setVoiceSetting, setVoiceEnabled, previewVoiceState,
  getZhSystemVoices, previewVoice, EDGE_VOICES, getAnnounceMode, setAnnounceMode,
} from '../lib/sound.js';

const STATUS_DEFS = {
  awaiting_approval: { name: '等待审批', desc: 'agent 请求工具权限时' },
  waiting_input: { name: '等待回复', desc: 'agent 提问需要你回复时' },
  idle: { name: 'AI 回复完成', desc: 'agent 完成一轮回复时' },
  background_task: { name: '后台任务', desc: 'agent 在跑后台任务时' },
  compacting: { name: '上下文压缩', desc: 'agent 压缩上下文时' },
  error: { name: '出错', desc: 'agent 回合出错时' },
  ended: { name: '会话结束', desc: 'agent 会话结束时' },
  ws_disconnected: { name: '连接断开', desc: '与服务器的 WebSocket 断链时' },
  ws_connected: { name: '连接恢复', desc: 'WebSocket 重新连接成功时' },
};

const SOUND_OPTIONS = [
  { value: 'beep', label: '哔哔' },
  { value: 'ding', label: '叮' },
  { value: 'chime', label: '风铃' },
  { value: 'alert', label: '提醒' },
  { value: 'success', label: '成功' },
  { value: 'error', label: '错误' },
];

function makeStatusRows() {
  const s = getSettings();
  return Object.keys(STATUS_DEFS).map((key) => ({ key, ...STATUS_DEFS[key], ...s[key] }));
}

function makeVoiceRows() {
  const s = getVoiceSettings();
  return Object.keys(STATUS_DEFS).map((key) => ({
    key,
    ...STATUS_DEFS[key],
    enabled: s.enabled[key] !== false,
  }));
}

/** 设置页：播报方式 / 全局音量 / 每状态提醒音或语音 */
export function Settings() {
  const [masterVolume, setMasterVol] = useState(getMasterVolume());
  const [mode, setModeState] = useState(getAnnounceMode());
  const [voiceRate, setVoiceRate] = useState(getVoiceSettings().rate);
  const [statusRows, setStatusRows] = useState(makeStatusRows());
  const [voiceRows, setVoiceRows] = useState(makeVoiceRows());
  const [systemVoices, setSystemVoices] = useState([]);
  const [voice, setVoiceState] = useState(getVoiceSettings().voice || '');
  const hostRef = useRef(null);

  // 全屏横屏同步：从首页全屏横屏状态进入时保持旋转；全屏退出/转屏时清理
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const sync = () => {
      const inFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (inFs && isSmallScreen() && window.innerHeight > window.innerWidth) {
        host.setAttribute('data-force-landscape', '');
        applyRotate(host);
      } else if (host.hasAttribute('data-force-landscape')) {
        host.removeAttribute('data-force-landscape');
        resetRotate(host);
      }
    };
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    window.addEventListener('orientationchange', sync);
    sync();
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
      window.removeEventListener('orientationchange', sync);
    };
  }, []);

  // 系统中文语音（异步加载后补齐下拉）
  useEffect(() => {
    let alive = true;
    getZhSystemVoices((list) => { if (alive) setSystemVoices(list); });
    return () => { alive = false; };
  }, []);

  const refreshRows = () => setStatusRows(makeStatusRows());
  const refreshVoiceRows = () => setVoiceRows(makeVoiceRows());

  const toggle = (key) => {
    const row = statusRows.find((r) => r.key === key);
    if (!row) return;
    setSetting(key, { enabled: !row.enabled });
    refreshRows();
  };
  const toggleVoice = (key) => {
    const row = voiceRows.find((r) => r.key === key);
    if (!row) return;
    setVoiceEnabled(key, !row.enabled);
    refreshVoiceRows();
  };
  const onSoundChange = (key, val) => {
    if (!val) return;
    setSetting(key, { sound: val });
    refreshRows();
    playSound(val, masterVolume);
  };
  const onMasterVolume = (e) => {
    const v = Number(e.target.value);
    setMasterVol(v);
    setMasterVolume(v);
  };
  const onVoiceChange = (val) => {
    if (!val) return;
    setVoiceState(val);
    setVoiceSetting({ voice: val });
  };
  const onVoiceRate = (e) => {
    const v = Number(e.target.value);
    setVoiceRate(v);
    setVoiceSetting({ rate: v });
  };
  const onMode = (m) => {
    setModeState(m);
    setAnnounceMode(m);
  };

  const voiceOptions = [
    ...EDGE_VOICES.map((x) => ({ value: x.id, label: `${x.label}（在线）` })),
    ...systemVoices.map((x) => ({ value: x.id, label: x.label })),
  ];
  if (voice && !voiceOptions.some((o) => o.value === voice)) {
    voiceOptions.push({ value: voice, label: voice });
  }

  return html`
    <link rel="stylesheet" href="/pages/settings.css" />
    <link rel="stylesheet" href="/components/aw-select.css" />
    <div class="aw-settings" ref=${hostRef}>
      <div class="page">
        <div class="header">
          <h1>声音播报设置</h1>
          <a href="#/">
            <${Icon} name="arrow-left" />返回
          </a>
        </div>

        <div class="row">
          <${Icon} name="megaphone" />
          <div class="label"><div class="name">播报方式</div></div>
          <div class="aw-seg">
            <button class=${mode === 'sound' ? 'aw-seg-btn on' : 'aw-seg-btn'} onClick=${() => onMode('sound')}>提醒音</button>
            <button class=${mode === 'voice' ? 'aw-seg-btn on' : 'aw-seg-btn'} onClick=${() => onMode('voice')}>语音播报</button>
          </div>
        </div>

        <div class="content">
          <div class="row master">
            <${Icon} name="volume-2" />
            <div class="label">
              <div class="name">全局音量</div>
              <div class="desc">当前播报方式下的音量</div>
            </div>
            <input class="aw-slider" type="range" min="0" max="1" step="0.05"
              value=${masterVolume} onInput=${onMasterVolume} />
            <button class="aw-btn aw-btn-secondary" onClick=${() => playSound('ding', masterVolume)}>
              <${Icon} name="play" />试听
            </button>
          </div>

          ${mode === 'voice' ? html`
            <div class="row">
              <div class="label">
                <div class="name">播报语音</div>
                <div class="desc">「会话标题 + 状态」语音播报</div>
              </div>
              <div class="select-wrap" style="flex:1;min-width:0">
                <${Select} options=${voiceOptions} value=${voice} onChange=${onVoiceChange} />
              </div>
              <button class="aw-btn aw-btn-secondary" onClick=${previewVoice}>
                <${Icon} name="play" />试听
              </button>
            </div>

            <div class="row">
              <div class="label"><div class="name">播报语速</div></div>
              <input class="aw-slider" type="range" min="0.5" max="2" step="0.1"
                value=${voiceRate} onInput=${onVoiceRate} />
            </div>

            ${voiceRows.map((row) => html`
              <div class="row" key=${row.key}>
                <div class="label">
                  <div class="name">${row.name}</div>
                  <div class="desc">${row.desc}</div>
                </div>
                <div class=${row.enabled ? 'aw-switch on' : 'aw-switch'} onClick=${() => toggleVoice(row.key)}></div>
                <button class="aw-btn aw-btn-secondary" onClick=${() => previewVoiceState(row.key)}>
                  <${Icon} name="play" />试听
                </button>
              </div>
            `)}
          ` : html`
            ${statusRows.map((row) => html`
              <div class="row" key=${row.key}>
                <div class="label">
                  <div class="name">${row.name}</div>
                  <div class="desc">${row.desc}</div>
                </div>
                <div class=${row.enabled ? 'aw-switch on' : 'aw-switch'} onClick=${() => toggle(row.key)}></div>
                <div class="select-wrap">
                  <${Select} options=${SOUND_OPTIONS} value=${row.sound}
                    onChange=${(v) => onSoundChange(row.key, v)} />
                </div>
                <button class="aw-btn aw-btn-secondary" onClick=${() => playSound(row.sound, masterVolume)}>
                  <${Icon} name="play" />试听
                </button>
              </div>
            `)}
          `}
        </div>
      </div>
    </div>
  `;
}
