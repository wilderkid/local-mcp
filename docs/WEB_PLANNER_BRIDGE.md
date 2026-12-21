# LocalMCP Google AI 模式扩展桥接

Google 搜索页的 AI 模式（`https://www.google.com/search?udm=50` 及临时对话 `veil.goog` iframe）没有原生 MCP 入口。本扩展作为本机回环跳板，直接复用 LocalMCP 原生工具注册表、服务指令（`registry.getInstructions()`）、权限审计与持久化目录，为 Google 搜索 AI 模式提供持续的多轮 MCP 工具通信能力。

## 1. 模块边界

```text
src/bridge/web-planner/
  pairing.js      # 6 位一次性配对码 + 30 天持久化 bearer token（随 SECRET_KEY 轮换吊销）
  mcp-bridge.js   # 复用 registry.descriptorsFor / getInstructions / callTool；截断落盘 + 服务端会话记忆台账
  http.js         # 回环 HTTP 路由（pair / status / mcp/*）+ 心跳与工具变更推送 WebSocket
extension/
  manifest.json                 # MV3 最小权限（storage, alarms），仅 google search / veil.goog / loopback
  src/background.js             # 配对、token 存储、带心跳与自愈重连的 WS、回环 HTTP MCP 调用
  src/content/google-ai-mode.js # /mcp 持续会话拦截、上下文与会话记忆注入、工具调用循环与状态胶囊
  src/popup.html + src/popup.js # 精简配对与连接卡片、MCP 开关/自动开启/写权限、已挂载工具预览
desktop/renderer-src/App.jsx    # 设置页 [ 05 // WEB PLANNER ]：状态行、本机地址一键复制、6 位配对码
desktop/runtime-manager.cjs     # workbenchApiRequest 放行 /api/web-planner/pair/issue、/status、/mcp/status
```

## 2. 持续会话机制（解决多轮聊后 MCP 失效）

1. **显式触发 + 整段对话保持**：
   - 在 Google AI 模式首条消息发送 `/mcp <问题>`（或先发 `/mcp` / 点击右下角胶囊「开启」），即进入**持续 MCP 会话**（状态写入 `sessionStorage`，4 小时内刷新页面也不丢）。
   - 后续追问直接正常输入即可，无需再写 `/mcp`；发送 `/mcp off`（或点「退出」）退出，发送 `/mcp reset`（或点「重置」）开启全新会话记忆；也可在扩展 popup 勾选「打开页面自动进入 MCP 会话」。
2. **复用 LocalMCP 原生上下文与服务端滚动记忆**：
   - `GET /api/web-planner/mcp/tools?sessionId=...` 同步返回经 `compactServerContext()` 压缩的 `registry.getInstructions()`（主机/OS/根目录，默认 ≤160 字）与服务端滚动工具记忆 `sessionRecap`（最多 5 条、总长 ≤320 字，持久化在 `artifactDir/web-planner-mcp/sessions.json`）。
   - 首轮与每 3 轮或工具集变更时发送经分层筛选的完整紧凑目录，中间轮发送轻量化续聊头 + `sessionRecap`，绕过 Google AI 模式约 3 轮上下文遗忘窗口。
   - 结果预算收紧为 4,000 字（`maxResultChars=4000`）：超长结果全量落盘 `spillPath`（可用 `read_file(startLine, endLine)` 分段读取）；`write_file` / `edit_file` / `apply_patch` 成功回执压缩为 ≤200 字单行确认（保留工具名、路径、字节数等），不再回注含 `sha256` 的原始 JSON。
3. **稳定通信与防中途截断**：
   - 配对 token 落盘至 `artifactDir/web-planner-mcp/pairing-tokens.json`，LocalMCP 重启或原地 reload 不再断配对；轮换 `SECRET_KEY` 自动全量吊销并发送 WS 4001。
   - 扩展 `background.js` 增加 25s WS 心跳与 `alarms` 自愈重连；页面侧 HTTP 工具调用不再因短暂 WS 抖动静默降级为普通搜索，服务不可达时在状态胶囊明确提示。
   - 修复多轮追问时的 `findComposer()`（优先可见追问输入框）与中英文 `findSendButton()`，并增强 `waitForMcpAnswer()` 对未闭合 JSON/代码块的流式等待。
   - 单轮工具上限提升至 `MCP_MAX_TOOL_ROUNDS = 6`，触达上限时的提示语明确不禁止后续用户新消息继续使用工具。
4. **分层工具暴露、提示词预算与拒答恢复**：
   - 分层按需暴露（`selectPromptTools`）：默认仅注入只读核心文件工具 `list_directory` / `read_file` / `search_files`；开启写权限后追加 `write_file` / `edit_file` / `apply_patch`；`transfer_file`、`run_shell` / `run_command` / `run_powershell`、截图/桌面键鼠与 `agent_*` 等扩展工具只在用户问题命中对应意图词时临时挂载，其余时间不出现在提示词中（`toolNames` 全集仍用于解析合法调用）。
   - 提示词预算：首轮 ≤650 字、续聊 ≤380 字（均不含用户问题），内联发送上限 `MCP_MAX_PROMPT_CHARS=4800`，问题摘要 `MCP_MAX_QUESTION_EXCERPT_CHARS=240`（结果提示回带 160 字）。首轮只保留精简工作区路径（剥离 `Connected to ...` 横幅）与最多 4 条 `sessionRecap`，续聊不重复 `serverContext`；写工具指引仅在本次实际选中 `edit_file` / `write_file` 时出现（详见第 5 条）。
   - 大工具结果附件通道：`MCP_MAX_INLINE_RESULT_CHARS=1800`。工具结果超过 1800 字且页面存在上传入口时写入附件 `localmcp-result-r<轮次>.txt`，搜索框只发约 120 字短提示；上传不可用或失败时回退为 ≤1800 字内联截断 + `spillPath` 分段读取提示，不阻塞主流程。
   - 拒答判定与有界恢复：`detectRefusal` 覆盖中英文拒答短语，`detectModelLocalRefusal` 识别模型口头本机访问/工具能力拒答，`waitForMcpAnswer` 用拒答标记增量与最新 `replyText` 双判；`googleTurns` / `contextChars` 每次发送即累计并持久化到 `sessionStorage`，`resetMcpSession` 清零。工具结果轮次拒答最多降级重试 1 次（改走附件或 ≤500 字截断）后置 `refused_result`；首轮/续聊轮次（含重上下文线程）遇首步平台或模型口头拒答同样自动降级重试 1 次（`buildMcpDegradedFirstPrompt`，单轮上限 1 次由 `promptStepRetried` 门控），仍失败再落盘 `refused_context` 并提示「新开对话」。状态胶囊在拒答或线程偏重（`googleTurns >= 6` 或 `contextChars >= 7000`）时显示「新开对话」按钮（`data-lmcp-mcp-newchat="true"`），点击后清零线程计数并优先点击页面内置「新对话」，否则在 `www.google.com` 顶层跳转 `https://www.google.com/search?udm=50`，在 `veil.goog` 内则提示手动点击并清零本地计数；「重置」按钮在 `sessionTurn > 0 || googleTurns > 0 || lastError` 时可见。
5. **首轮提示词「用户问题前置」与去风控化**：
   - `buildMcpFirstPrompt()` / `buildMcpFollowupPrompt()` 统一输出 `<用户问题>\n\n<精简注脚>`，用户自然语言问题永远位于搜索框第 1 行；超过 240 字时第 1 行保留前 240 字摘要、全文走 `localmcp-question.txt` 附件。
   - 首轮不再枚举裸盘符（`C:\`、`D:\`、`E:\`、`F:\`、`G:\`），仅在配置了具体项目工作目录时于注脚附 `工作目录：<roots>`；工具说明改用 `TOOL_SHORT_DESC_ZH` 固定 4–8 字中文短描述（未知工具回退短描述），不再截断英文描述。
   - 仅当本次实际选中 `edit_file` / `write_file` 时才附加写工具指引；`runMcpTurn()` 以 `toolsReply.includeWrites` 同步 `mcp.allowWrites`。首轮开销 ≤650 字（只读约 250–300 字）、续聊 ≤380 字。
6. **空白新对话陈旧会话自动净化 + 「新开对话」轮换 `sessionId`**：
   - `isFreshConversationPage()` 判定当前为空白新对话时，`runMcpTurn()` 在请求工具目录前自动 `resetMcpThreadTracking()` 并轮换 `mcp.sessionId`（诊断事件 `freshPageReset: true`），清掉陈旧 `sessionStorage` 的 `googleTurns` / `contextChars` / `catalogSentHash` 与旧 `sessionId`，避免把 `sessions.json` 旧 `sessionRecap` 带入新对话。
   - `startNewMcpConversation()` 的 `clicked` / `navigate` / `manual` 三条分支同样轮换 `mcp.sessionId`。
7. **首轮拒答的异构降级重试 + 拒答判定去重/回显扣减 + 失效防护**：
   - 首轮被拒时（含发前 `googleTurns >= 4` 或 `contextChars >= 5000` 的重上下文线程）仅重试 1 次 `buildMcpDegradedFirstPrompt()`：有上传控件时把完整工具签名/说明/JSON 格式写入附件 `localmcp-tools.txt`（重线程同附 `serverContext` 与 `sessionRecap`），搜索框只留问题与短注脚；无上传控件或附件失败时回退为极简单行核心工具名提示。仍被拒时按线程轻重落盘 `refused_context` / `refused` 并提示「新开对话」。
   - `MCP_REFUSAL_PHRASES` 扩充为互不嵌套的中英文规范短语；`detectModelLocalRefusal` 命中第一人称本机访问能力拒答时上报 `model_refusal` 且不锁定 `catalogSentHash`，重上下文线程同样自动切换 `buildMcpDegradedFirstPrompt()` 重试 1 次（受 `promptStepRetried` 单轮上限约束）；`sendMcpPrompt` 以 `beforeRefusalCount + countRefusalMarkers(prompt)` 作为 `waitForMcpAnswer` 的基线，避免用户问题或工具文本被页面回显时误报拒答。
   - `mcp.enabled` 初始值改为 `true`（读取 `chrome.storage.local` 后以用户配置覆盖），消除页面刚打开时 `/mcp` 漏拦截竞态；捕获 `Extension context invalidated` 时停止重连并提示「扩展已更新，请刷新当前页面」。
   - `runMcpTurn()` 在 `turn_start` / `prompt_sent` / `turn_retry` / `turn_error` / `turn_done` 节点以 `web-planner:mcp-event` 异步上报脱敏元数据（不阻塞发送、静默失败）；`turn_done` 含 `toolRounds` / `answerChars` / `readyMarkerHit` / `modelRefusal` / `elapsedMs`，`prompt_sent` 含 `writeIntent`，`turn_retry` 含 `threadHeavy` 与 `retryReason`（`platform_refusal` / `model_refusal` / `file_fallback` / `result_refusal`），`turn_error` 含 `retried` 与 `threadHeavy`，缺省自动补 `clientVersion: api.version`。

## 3. 回环 HTTP 与 WebSocket 接口

全部路由仅接受直连回环（`isDirectLoopback` + `isLoopbackHostHeader`），允许 `chrome-extension://` Origin，其他跨站请求返回 403。

| 接口 | 说明 |
| --- | --- |
| `POST /api/web-planner/pair/issue` | 本机 UI 签发 6 位一次性配对码（5 分钟有效，附 `localOrigin`） |
| `POST /api/web-planner/pair/redeem` | 扩展用 `{ code }` 换取 30 天持久化 bearer token |
| `GET /api/web-planner/pair/verify?token=...` | 校验 token 是否有效 |
| `GET /api/web-planner/status` | `{ protocol, connections, pairedCount, localOrigin }` |
| `GET /api/web-planner/mcp/tools?writes=1&sessionId=...&cv=<扩展版本>` | 紧凑工具目录 + `serverContext` + `sessionRecap`；`cv` 透传为 `stats.lastToolsRequest.clientVersion`（清洗后截断至 24 字符，空则省略该键） |
| `POST /api/web-planner/mcp/call` | `{ name, arguments, allowWrites?, sessionId? }` → `registry.callTool`（结果超 4,000 字截断落盘 `spillPath`；写操作成功回执为 ≤200 字单行确认，不回注含 `sha256` 的原始 JSON） |
| `GET /api/web-planner/mcp/status` | 工具计数、调用统计（`stats.calls` / `errors` / `blocked` / `lastCall`，以及 `stats.toolsRequests` 与最近一次 `stats.lastToolsRequest = { at, includeWrites, sessionId, count, sessionCallCount, clientVersion? }`）、`recentEvents`（最近 15 条诊断事件副本）、在线连接数、活跃会话数与 `localOrigin` |
| `POST /api/web-planner/mcp/event` | 页面诊断事件上报（仅回环，JSON ≤4096 字节）：只保留白名单元数据 `at` / `type` / `phase` / `error` / `sessionId` / `promptChars` / `attachmentsCount` / `needFullCatalog` / `includeWrites` / `googleTurns` / `freshPageReset` / `retried` / `sessionTurn` / `toolRounds` / `answerChars` / `elapsedMs` / `readyMarkerHit` / `modelRefusal` / `writeIntent` / `clientVersion` / `refusalKind` / `threadHeavy` / `retryReason`，内存环形 `recentEvents` 最多 15 条，不落盘、不含提问原文与文件路径；返回 `{ ok, count }`，桥接不可用 503 |
| `POST /api/web-planner/mcp/session/clear` | 清空指定或全部服务端会话记忆 |
| `WS /api/web-planner/ws?token=...` | `ping`/`pong` 保活与 `web-planner:tools-changed` 工具目录变更实时推送 |

## 4. 安全边界与测试

- 最小权限：仅 `storage` 与 `alarms`，不申请 `tabs`、`scripting` 或 `<all_urls>`；token 仅保存在 `chrome.storage.local`，不暴露给页面主世界。
- 诊断数据最小化：`POST /api/web-planner/mcp/event` 仅回环可写，`recordEvent()` 只保留白名单元数据字段，内存环形缓冲最多 15 条、不落盘，严禁用户提问原文、文件内容与文件路径。
- 默认只读：未勾选「允许写操作工具」时写/执行类工具统一返回 `403 write_tool_blocked`。
- 单测：`web-planner-extension-contract.test.js`、`web-planner-http.test.js`、`web-planner-settings-ui.test.js`、`web-planner-background.test.js`、`web-planner-mcp-bridge.test.js`、`web-planner-content-mcp.test.js`、`web-planner-mcp-e2e.test.js`。
- 真机 E2E：`npm run e2e:web-planner:mcp`（`scripts/web-planner-mcp-e2e.mjs`，不跑在 CI）。

## 5. 扩展版本核对与两步生效

`localmcp_info(action="reload")` 与 `npm run desktop:sync` 只更新后端文件，不会重载浏览器里的 unpacked 扩展，也不会替换已打开 Google 标签页里已注入的内容脚本。修改扩展代码后须按两步生效：

1. 打开 `chrome://extensions`，确认已加载的扩展目录为仓库的 `extension/`，点击「重新加载」；打开扩展弹窗，顶部只读版本号应显示 `v0.2.2`（与 `extension/manifest.json` 的 `version` 一致）。
2. 刷新 Google AI 模式标签页（或新开 `https://www.google.com/search?udm=50`），让新版内容脚本重新注入。

核对：`GET /api/web-planner/mcp/status` 的 `stats.lastToolsRequest.clientVersion` 应显示新指纹——内容脚本请求为 `0.5.1`，弹窗自动读取的请求回退为扩展版本 `0.2.2`；`recentEvents` 的 `clientVersion` 也应一致。若该字段缺失或仍是旧值，说明扩展未重新加载或标签页未刷新。
