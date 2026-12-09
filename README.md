# Agent Watch

通过各 agent 的 hook / 官方会话存储，把 **Claude Code / Codex / ZCode / Qwen / Gemini / Kimi / MiniMax / Antigravity** 的会话实时汇总到本地 Node 服务，归一化成统一状态，用 WebSocket 推送到 **Preact + htm** 前端（手机 / 平板 / 副屏浏览器均可访问）。

## 功能

- **任务卡片流**：首页按项目分组展示所有 agent 会话，每张卡片显示：
  - agent 品牌 logo（非文本，水印 + 品牌色）
  - 会话标题（prompt / 最后消息）
  - 状态徽章（执行中 / 等待审批 / 等待回复 / 已完成 / 后台任务 / 压缩中 / 错误 / 已结束）
  - 回复模式（询问 / 自动 / 计划 / 接受编辑 / 完全访问，各家归一化）
  - 会话在用的**模型名**（zcode=model.modelId / claude=transcript 的 message.model / codex=turn_context 的 payload.model）
  - **子代理运行计数**（ZCode 读官方 db turn_usage，Claude/Codex 走 SubagentStart/Stop hook）
  - **当前动作**（如 `Bash · git status` / `思考中` / `等待模型响应`）与最后工具名
  - **当前思考**（Claude thinking / Codex reasoning / ZCode reasoning，活跃时展示、截断 240 字）
  - todo 待办列表（ZCode 官方 `todo` 表 / Claude `TodoWrite` / Codex `update_plan`）
  - 上下文使用进度条（ZCode 官方 db `message.tokens`；Claude transcript / Codex rollout 的 usage；容量按 用户模型配置（`~/.zcode/v2/config.json` 的 limit.context，含第一方/自添加模型）→ 安装目录 model catalog（Windows 从注册表解析安装路径）→ 模型名已知表 的顺序读取，兜底 200k）
  - 最后消息摘要
- **原生会话源（零 hook 观察）**：除 hook 外，直接读各家官方存储，未装 hook 也能看到正在跑的会话：
  - **Claude Code / Codex / ZCode**：完整内容（思考 / 工具 / todo / 真实用量 / 状态）
  - **Qwen Code**：`~/.qwen/projects/<cwd>/chats/*.jsonl`（标题 / 最后消息 / 模型 / 回复状态）
  - **Gemini CLI**：`~/.gemini/tmp/<hash>/chats/session-*.json(l)`（工具 / token / 状态；项目路径读 `projects.json`）
  - **Kimi Code**：`~/.kimi-code/sessions/*/wire.jsonl` + `state.json`（思考 / 工具 / 状态）
  - **MiniMax Code**：`~/.minimax/v2/sqlite/runtime-state.sqlite` + `v2/sessions/*/messages.jsonl`
  - **Antigravity**：`~/.gemini/antigravity/conversation_summaries.db`（标题 / 状态 / 工作区 / 最近消息）
  - 引擎每 1.5s 做一次变化检测（文件 mtime:size / db time_updated），字段有变化才广播；hook 仍是状态权威，原生源负责内容与用量
- **兼容面**：新 agent 只需实现 `native.list/read` 两个方法，hub / ws / 前端 / 状态机全部复用；没有品牌图的 agent 自动用通用占位 logo
- **声音播报**：提醒音 / 语音播报两种模式
  - **提醒音**（Web Audio 合成）：内置 6 种提示音，每状态可独立开关 + 选音
  - **语音播报**：播报「会话标题 + 状态」，`edge-tts`（微软免费神经语音）优先，失败 / 无网络自动降级到系统语音；可选手音、语速、每状态独立开关
  - 全局音量 + 每模式音量，全部存 localStorage
- **WebSocket 实时推送**：状态变化即时更新所有已打开页面
- **屏幕常亮**：打开页面即保持不熄屏（Wake Lock API，手机看板场景）
- **全屏横屏**：移动端一键全屏，竖持时自动旋转为横屏看板
- **目录级适配层**：新增 agent 只需加一个目录 + 注册一行

## 快速开始

```bash
npm install
npm start          # 启动服务，默认 http://0.0.0.0:8799
```

### 安装 hook 配置（自动）

> hook 现在是**可选增强**：不装也能通过原生源看到会话、思考、工具、todo 和用量；
> 装 hook 后才能拿到即时的状态变化（提问 / 审批 / 结束）与声音播报。

```bash
npm run hooks:install              # 安装全部三家
npm run hooks:install -- --provider=zcode   # 只装 ZCode
```

会备份原配置文件到 `~/.agent-watch-backups/`，然后写入：

| Agent       | 配置文件                   | hook 方式                                  |
| ----------- | -------------------------- | ------------------------------------------ |
| Claude Code | `~/.claude/settings.json`  | 原生 `type:"http"` 直连                    |
| Codex       | `~/.codex/config.toml`     | `[hooks]` command+curl 转发                |
| ZCode       | `~/.zcode/cli/config.json` | `hooks.enabled + events` command+curl 转发 |

安装后**完全重启对应 agent 客户端**使 hook 生效。

卸载：

```bash
npm run hooks:uninstall
```

### 局域网写入保护（可选 token）

`/api/hooks/*` 是 hook 的写入入口。默认不鉴权（单机使用无需配置）；设置 `AW_AUTH_TOKEN` 后，**启动服务与安装 hook 必须使用同一个 token**：

```bash
AW_AUTH_TOKEN=xxx npm start
AW_AUTH_TOKEN=xxx npm run hooks:install
```

安装脚本会自动把 `?token=<encodeURIComponent(token)>` 追加到 Claude / Codex / ZCode 的 hook URL（不写 header，避免 Windows cmd 下的引号问题）。token 只保护 hook 写入入口：

- 看板静态页、`/api/state`、`/api/tts`、WebSocket 都**不需要** token，手机 / 平板直接打开即可。
- token 不一致时 hook 收到 401，状态不会更新；用 `npm run hooks:doctor` 可定位是「服务没起」还是「token 不匹配」。
- 修改 token 后需要重新执行 `npm run hooks:install`（旧 URL 里的 token 已过期）。

### hook 自检

```bash
npm run hooks:doctor                        # 检查服务 + 三家 hook + 数据源
npm run hooks:doctor -- --provider=zcode    # 只检查某一家
```

检查内容：服务 `/api/health` 是否可达、token 是否与运行中的服务一致、Claude / Codex / ZCode 的 hook 是否安装且 URL 与当前 `AW_HOOK_URL` + `AW_AUTH_TOKEN` 完全一致，并列出 8 个 agent 原生数据源目录是否存在（仅提示）。已安装但不可达 / token 或 URL 不匹配时以 exit code 1 退出，未安装只显示 ⚠️。

### 手机 / 平板访问

1. 确保手机与 Mac 在同一 Wi-Fi
2. 找到 Mac 局域网 IP：`ipconfig getifaddr en0`（macOS）
3. 浏览器访问 `http://<Mac-IP>:<端口>`（如 `http://192.168.1.2:8799`）

> 注意：hook 转发默认指向 `127.0.0.1:<端口>`（`AW_HOOK_URL`），只在 Mac 本机生效。
> 若 agent 客户端跑在**另一台机器**上要连到本服务，启动时设 `AW_HOOK_URL=http://<Mac-IP>:<端口> npm start`。
>
> 原生源默认只回补启动前 5 分钟内有活动的会话；想看到最近 2 小时跑过的任务：
> `AW_NATIVE_WINDOW_MS=7200000 npm start`。
>
> 原生源轮询可调：活跃会话 `AW_NATIVE_POLL_MS`（默认 1500ms）、全部空闲
> `AW_NATIVE_IDLE_POLL_MS`（默认 10000ms）；`AW_NATIVE_WATCH=0` 关闭 fs.watch
> 事件提示，回退固定 `AW_NATIVE_POLL_MS` 轮询。

### 自定义数据目录（多账号 / 非默认安装）

8 家 adapter 与 hook 安装脚本优先读上游官方环境变量，未设置时回退默认 `~/` 路径：

| Agent | 环境变量 | 默认目录 |
| --- | --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` | `~/.claude` |
| Codex | `CODEX_HOME` | `~/.codex` |
| ZCode | `ZCODE_DATA_BASE_DIR` | `~/.zcode`（变量是 HOME 语义，实际取 `<base>/.zcode`） |
| Qwen Code | `QWEN_HOME` | `~/.qwen` |
| Gemini CLI | `GEMINI_HOME` / `GEMINI_DIR`（自定义兜底） | `~/.gemini` |
| Kimi Code | `KIMI_CODE_HOME` | `~/.kimi-code` |
| MiniMax Code | `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` | `~/.minimax` |
| Antigravity | – | `~/.gemini/antigravity` |

示例（ZCode 数据在移动硬盘、Claude 用独立账号）：

```bash
ZCODE_DATA_BASE_DIR=/Volumes/data CLAUDE_CONFIG_DIR=~/.claude-work npm start
```

hook 安装脚本使用同一套变量，因此 hook 与原生源始终指向同一份数据。

## 支持的 Agent

| Agent | 观察方式 | 状态 | 思考 / 工具 | todo | 用量 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code | hook + transcript | ✅ | ✅ | ✅ | ✅ | 完整 |
| Codex | hook + rollout / state_5.sqlite | ✅ | ✅ | ✅ | ✅ | 完整 |
| ZCode | hook + 官方 db | ✅ | ✅ | ✅ | ✅ | 完整 |
| Qwen Code | `~/.qwen/projects/**/chats/*.jsonl` | ✅ | 有则解析 | 有则解析 | 有则解析 | 无 hook |
| Gemini CLI | `~/.gemini/tmp/<hash>/chats/session-*.json(l)` | ✅ | 有则解析 | 有则解析 | ✅ | 无 hook；项目路径读 `projects.json` |
| Kimi Code | `~/.kimi-code/sessions/*/wire.jsonl` | ✅ | ✅ | 有则解析 | 有则解析 | 无 hook |
| MiniMax Code | `~/.minimax/v2/sqlite/runtime-state.sqlite` | ✅ | 有则解析 | 有则解析 | 有则解析 | 无 hook |
| Antigravity | `~/.gemini/antigravity/conversation_summaries.db` | ✅ | – | – | – | 元数据级（单会话 db 是 protobuf，暂不硬解） |

> ✅ = 已实现；「有则解析」= 该 agent 的记录里出现工具/用量事件时解析，没有就不显示。
> 本机实际安装并端到端验证：Claude Code、Codex、ZCode、Antigravity；其余按官方/Mira 已验证格式实现，用合成 fixture 覆盖。

## 架构

两条数据通道，汇入同一个状态中枢：

```
① hook（状态权威）                       ② 原生源（内容权威，8 家）
agent hook (HTTP POST / stdin curl)      transcript / rollout / SQLite（见支持矩阵）
        │                                        │
        ▼                                        ▼
POST /api/hooks/:provider               src/native-engine.js（fs.watch 事件 + 自适应轮询 + 字段 diff）
        │                                        │
        └──────────────┬─────────────────────────┘
                       ▼
              src/hub.js（纯内存 Map + 状态机 + 广播）
                       ▼
              src/ws.js（snapshot / state_change / session_update）
                       ▼
              web/  Preact + htm 前端（零构建，首页卡片流 + 设置页 + 声音播报）
```

- **hook** 负责状态：prompt → running、PermissionRequest → 等待审批、AskUserQuestion → 等待回复、Stop → 已完成/后台任务、SessionEnd → 已结束
- **原生源** 负责内容：思考、当前工具/入参/结果、todo、真实 token 用量、模型名；只补字段，不抢审批/提问等主动状态
- 两家都有会话时，hub 按字段 diff 合并，避免两套口径来回覆盖

```
agent-watch/
├── server.js                  # 入口（Express + WS + 静态 + /api/tts 语音合成）
├── src/
│   ├── config.js              # 端口 / host / hook 转发地址 / 原生源轮询参数
│   ├── hub.js                 # 会话状态中枢 + 状态机
│   ├── ws.js                  # WebSocket 广播
│   ├── native-engine.js       # 原生源引擎：发现 + 读取 + 字段 diff + 状态收敛 + 启动回显
│   ├── watch-hints.js         # fs.watch 事件提示（debounce / 幂等 sync / 泄漏清理）
│   ├── tailer.js              # 无 native 的 provider 才用的文件 tail 兜底
│   ├── paths.js               # 各家数据根目录（上游环境变量优先）
│   ├── zcode-turns.js         # ZCode 轮次轮询：官方 db turn_usage 识别手动中断 + 子代理计数
│   ├── session-files.js       # 会话本地文件统一访问层（tailer/hook/扫描共用）
│   ├── session-utils.js       # 尾部读取 / 上下文窗口推断 / 文本抽取（无 provider 依赖）
│   ├── edge-tts.js            # edge-tts 协议直连（微软免费神经语音，零依赖无 key）
│   ├── hooks/ingest.js        # POST /api/hooks/:provider
│   └── adapters/              # ★ 扩展点：新增 agent 加目录
│       ├── index.js           # 注册表 + 公共字段提取
│   ├── common.js              # 各家共用的 payload 字段提取
│   ├── native-utils.js        # 原生源共用：文件索引 / JSONL / 文本 / 时间 / workspace URI
│   ├── tool.js                # 工具入参/结果摘要 + 状态归一（各家共用）
│   ├── claude-code/           # Claude Code adapter（含 native：transcript）
│   ├── codex/                 # Codex adapter（含 native：rollout + state_5.sqlite）
│   ├── zcode/                 # ZCode adapter（含 native：官方 db）
│   │   ├── index.js
│   │   ├── native.js          # message/part/tool_usage/todo/turn_usage 读取
│   │   └── mode.js            # 权限模式归一化（避免循环依赖）
│   ├── qwen/                  # Qwen Code（native：chats/*.jsonl）
│   ├── gemini/                # Gemini CLI（native：session-*.json(l) + projects.json）
│   ├── kimi/                  # Kimi Code（native：wire.jsonl + state.json）
│   ├── minimax/               # MiniMax Code（native：runtime-state.sqlite + messages.jsonl）
│   └── antigravity/           # Antigravity（native：conversation_summaries.db）
├── scripts/
│   ├── install-hooks.js       # 自动写三家 hook 配置（带备份）
│   └── uninstall-hooks.js
└── web/                       # Preact + htm 前端（零构建）
    ├── index.html             # 只挂 #app + 加载 app.js / theme.css
    ├── app.js                 # hash 路由（#/ / #/settings）+ shadow root 挂载
    ├── pages/
    │   ├── home.js            # 首页卡片流 + 全屏横屏 + WS 订阅
    │   ├── home.css
    │   ├── settings.js        # 声音播报设置
    │   └── settings.css
    ├── components/
    │   ├── task-card.js       # 任务卡片（纯展示）
    │   ├── task-card.css
    │   ├── aw-select.js       # 原生 select + shadcn 外观
    │   └── aw-select.css
    ├── lib/
    │   ├── preact.mjs         # vendored Preact（~11KB）
    │   ├── preact-hooks.mjs   # vendored hooks
    │   ├── htm.mjs            # vendored htm（~1KB）
    │   ├── preact-lib.js      # h/render/html/hooks 统一出口
    │   ├── icon.js            # lucide SVG 组件
    │   ├── ws-client.js       # WS 客户端
    │   ├── sound.js           # 提醒音合成 + 语音播报 + 音量设置
    │   ├── landscape.js       # 全屏 / 强制横屏旋转
    │   ├── theme.css          # shadcn 风格主题变量
    │   ├── icons.js           # lucide 图标数据
    │   └── wake-lock.js       # 屏幕常亮
    └── assets/logos/          # 各 agent 品牌 logo SVG
```

### 前端说明

- **零构建**：Preact / htm 直接 vendored 到 `web/lib/`，`npm start` 即可，不需要 Vite/Webpack
- **单 shadow root**：整个应用挂在 `#app` 的 shadow DOM 里，页面/卡片 CSS 互相隔离，也不会污染 `theme.css`
- **路由**：`#/` 首页、`#/settings` 设置页；在 `web/app.js` 里加一行映射即可新增页面
- **状态**：WS 快照驱动，页面只订阅 `ws-client`；刷新/断线重连由客户端处理
- **加页面**：新建 `pages/foo.js`（返回 html 模板）+ `pages/foo.css`，在 `app.js` 的 `route()` 里映射路径

## 扩展新 agent

在 `src/adapters/` 下新建目录（如 `grok/`），包含：

```js
// src/adapters/grok/index.js
import { EVENTS, getSessionId, getCwd } from '../index.js';

export default {
  name: 'grok',
  displayName: 'Grok',
  logo: 'grok',                    // web/assets/logos/grok.svg
  hookConfigPath: '~/.grok/hooks/agent-monitor.json',
  normalize(payload, rawEventName) {
    // 把 grok 的 hook payload 归一化为统一事件模型
    return { provider: 'grok', sessionId: getSessionId(payload), event: EVENTS.SESSION_START, ... };
  },
  // 可选：原生会话源（不装 hook 也能看到内容与用量）
  native: {
    list({ since, limit }) { /* 返回 [{ sessionId, provider, signature, filePath? }] */ },
    read(sessionId, row) { /* 返回 NativeSession：usage/lastMessage/thought/tool/todo/activity/replyState */ },
    // 可选：需要 fs.watch 提示的绝对路径（目录可 recursive）；未实现则纯轮询
    watchPaths() { return [{ path: '/abs/path', recursive: true }]; },
  },
};
```

然后：

1. `src/adapters/index.js` 的 `listAdapters()` 加 `'grok'`
2. `scripts/install-hooks.js` 加 installers 条目
3. `web/assets/logos/` 加 logo SVG
4. （可选）实现 `native.list/read` → 自动接入 `src/native-engine.js`，无需改 hub/ws/前端

## 状态机

```
created → running → awaiting_approval → running
                  ↘ waiting_input     → running
                  ↘ idle              → running
                  ↘ background_task   → running
                  ↘ compacting        → running
                  ↘ error             → (可恢复 running)
任意状态 → ended
```

- **awaiting_approval**：PermissionRequest（工具审批）
- **waiting_input**：AskUserQuestion / request_user_input / agent_needs_input（需人回复）
- **idle**：Stop（AI 完成一轮回复）

## 已知限制

- **模型名**：各家来源不同（ZCode 官方 db `message.modelId` / Claude transcript message.model / Codex turn_context），格式与字段可能随版本变更，解析容错，取不到则不显示
- **子代理计数**：ZCode 靠轮询官方 db（子代理会话 `sess_subagent_*` 的 parent_id + turn_usage running）；Claude/Codex 走 `SubagentStart/SubagentStop` hook
- **语音播报**依赖微软 Edge 免费 TTS 接口（`speech.platform.bing.com`，边缘接口不保证长期稳定），失败 / 无网络时前端自动降级到浏览器 `speechSynthesis` 系统语音
- **原生源延迟与空闲开销**：引擎优先用 `fs.watch` 监听各家官方存储（transcript 目录递归、SQLite 主库及 `-wal`），文件变化经 120ms debounce 触发一次增量 tick，内容变化通常百毫秒级可见；同时保留自适应轮询兜底——存在活跃会话（created/running/等待审批/等待输入/后台任务/压缩中）时 `AW_NATIVE_POLL_MS`（默认 1500ms），全部 idle/ended/error 时 `AW_NATIVE_IDLE_POLL_MS`（默认 10000ms），降低空闲 CPU。`AW_NATIVE_WATCH=0` 关闭事件监听并回退固定 `AW_NATIVE_POLL_MS`。watch 只是提示，丢事件由轮询兜底；hook 事件仍是即时状态信号
- **上下文用量**依赖官方存储（ZCode `message.tokens` / Claude transcript usage / Codex rollout token_count），官方格式变更时解析容错、降级为不显示
- **todo 列表**：ZCode 读官方 `todo` 表（权威）；Claude 捕获 `TodoWrite` 工具调用；Codex 捕获 `update_plan` 的 plan
- **扩展 agent 的覆盖深度**：Qwen Code / Gemini CLI / Kimi Code / MiniMax Code / Antigravity 没有 hook，状态靠官方存储推断；Antigravity 目前只做元数据级（标题/状态/工作区/最近消息），单会话 `conversations/<id>.db` 是 protobuf，暂不解析 thinking/工具/todo/用量
- **格式稳定性**：扩展 agent 的解析按官方 / Mira 已验证结构实现；本机未安装的（Qwen/Gemini/Kimi/MiniMax）用合成 fixture 覆盖，官方改格式时需要更新对应 adapter
- **启动回显**：服务启动后 native-engine 第一次 tick 自动恢复最近 `AW_NATIVE_WINDOW_MS`（默认 5 分钟）内有活动的会话，无需额外存储；8 家 agent 走同一套 `native.list/read`，不再维护启动扫描专用解析：
  - **Claude Code**：`~/.claude/projects` 下最近写入的 transcript（内容里最后一条 user/assistant 时间戳才是真实对话活动；打开了但没对话的进程没有 jsonl，不会误报成任务）
  - **Codex**：rollout 文件 + `~/.codex/state_5.sqlite` 的 `threads` 表（title/cwd/approval_mode）
  - **ZCode**：`~/.zcode/cli/db/db.sqlite` 的 `session` 表 + `message` 存在（只回显真正产生过对话的会话；`turn_usage` 终态修正手动中断/失败）
- **正在跑的会话也能看到**：服务启动前就在进行的任务，启动后由 native-engine 回显（状态与官方一致），后续 hook 事件实时更新
- **会话状态机**（参照 Claude-Code-Agent-Monitor 开源方案）：SessionStart → waiting（等输入）、Prompt/工具 → running、Stop → idle（等下一轮）、PermissionRequest → 等待审批；结束状态完全由 hook 事件（Stop / SessionEnd / StopFailure）与 ZCode 轮次轮询驱动，**不做基于时间的清扫**（Stop 无后台任务时直接置 ended，防幽灵会话）
- **上下文用量**（参照 ccusage 开源方案）：Claude 按 `input + output + cache_creation + cache_read` 累计，进度条显示**当前上下文**（最近一次请求 input）；ZCode rollout 的 usage
- **会话标题**（参照开源优先级）：`/rename`/ai-title > 首条 user prompt > 项目名 > 短 ID
- **首版不做回复注入**（仅监控 + 播报），后续可扩展 ZCode 的 PermissionRequest 注入通道
- **ZCode 手动中断不发任何 hook**（zcode.cjs 源码验证：Stop hook 只派发在回复正常完成路径，取消路径无 hook、rollout 也不补记录）。运行中靠轮询官方 db `turn_usage` 表收敛：`cancelled_by_user=1` → 已结束，`completed` → 已完成，`error` → 错误；启动回显也按它修正，被中断的会话不再误恢复成"执行中"
