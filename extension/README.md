# LocalMCP Google AI Mode Extension

MV3 浏览器扩展：把本机 LocalMCP 工具能力挂载到 Google 搜索 AI 模式（含临时对话 `veil.goog` iframe）——页面本身不支持原生 MCP，扩展经本机回环桥接并维持持续对话会话。

## 开发加载

1. 打开 `chrome://extensions`（或 Edge 对应页面）
2. 开启「开发者模式」
3. 点击「加载已解压的扩展程序」→ 选择本目录

## 核心模块

- `manifest.json`：MV3 最小权限（`storage`、`alarms`），仅授权 `www.google.com/search*`、`veil.goog/*` 与本机回环地址
- `src/background.js`：配对码兑换（`web-planner:pair`）、持久化 token 存储、带心跳与自愈重连的回环 WebSocket、工具变更实时推送及 `/api/web-planner/mcp/*` 回环调用
- `src/content/google-ai-mode.js`：Google AI 模式持续 MCP 会话桥接（首条 `/mcp` 触发后整段对话保持通信；复用 LocalMCP 原生服务指令与服务端滚动会话记忆 `sessionRecap` 防止多轮遗忘；单轮最多 6 次工具调用；超长输入自动走附件上传；右下角状态胶囊支持一键开启/重置/退出/停止）
- `src/popup.html` + `src/popup.js`：本机连接与 6 位配对码、MCP 桥接开关、自动开启开关、写操作权限开关、工具清单预览与会话记忆清空

## 使用方式

1. 在 LocalMCP 设置页 `[ 05 // WEB PLANNER ]` 复制本机地址并点击「生成配对码」；
2. 在扩展 popup 填入地址与 6 位配对码，点击「配对」；
3. 打开 `https://www.google.com/search?udm=50`，首条消息以 `/mcp` 开头（例如 `/mcp 帮我检查当前目录的 package.json`），或点击右下角胶囊的「开启」按钮；
4. 首次触发后，本对话将**持续保持 MCP 通信状态**，后续追问直接输入即可，无需再写 `/mcp`；
5. 可随时发送 `/mcp off` 退出当前对话的 MCP 状态，或 `/mcp reset` 重置服务端会话记忆；也可在 popup 开启「打开页面自动进入 MCP 会话」。

协议与接口说明见 `../docs/WEB_PLANNER_BRIDGE.md`。
