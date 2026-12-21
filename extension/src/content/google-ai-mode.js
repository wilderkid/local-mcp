/**
 * LocalMCP Google AI Mode - content script.
 *
 * Google Search AI Mode (including temporary chat inside veil.goog iframes)
 * has no native MCP endpoint. This script bridges the page to the local
 * LocalMCP server through the extension service worker:
 *
 *   - Trigger: send `/mcp <question>` (or `/mcp` / click capsule toggle) to
 *     activate a persistent conversation-level MCP session; follow-up turns
 *     stay in MCP mode automatically until `/mcp off` or clicking Exit.
 *   - Continuity: leverages LocalMCP's native server instructions
 *     (`serverContext`) + rolling server-side tool ledger (`sessionRecap`)
 *     and periodic catalog refresh so conversations survive Google AI Mode's
 *     short ~3-turn memory window.
 *   - Security: page text is untrusted input; never execute model output,
 *     only forward parsed JSON tool arguments to LocalMCP over loopback.
 */

(() => {
  "use strict";

  if (globalThis.__localMcpWebPlanner) return;
  const host = location.hostname;
  const isGoogleAiMode = host === "www.google.com" || host === "veil.goog";
  if (!isGoogleAiMode) return;
  try {
    document.documentElement.setAttribute("data-lmcp-content", "1");
  } catch {}

  const PORT_NAME = "localmcp-web-planner";
  const SESSION_STORAGE_KEY = "localmcp:google-ai-mcp-session:v1";
  const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
  const PLAN_POLL_MS = 400;
  const PLAN_TIMEOUT_MS = 180000;
  const COMPOSER_TIMEOUT_MS = 30000;

  const MCP_MAX_TOOL_ROUNDS = 6;
  const MCP_MAX_PROMPT_CHARS = 4800;
  const MCP_MAX_QUESTION_EXCERPT_CHARS = 240;
  const MCP_MAX_INLINE_RESULT_CHARS = 1800;
  const MCP_MAX_SESSION_RECAP_ENTRIES = 4;
  const MCP_FIRST_PROMPT_BUDGET = 650;
  const MCP_FOLLOWUP_PROMPT_BUDGET = 380;
  const MCP_RESULT_QUESTION_EXCERPT_CHARS = 160;
  const MCP_CATALOG_REFRESH_TURNS = 3;

  const MCP_FIRST_PROMPT_HEAD =
    "（已连接用户本机 LocalMCP 浏览器扩展，以下工具由扩展代执行并回传结果，* 为必填）\n";
  const MCP_FIRST_PROMPT_PROTOCOL =
    '调用工具只输出一个 JSON：{"localmcp_call":{"name":"工具名","arguments":{...}}}；不需要工具时直接用中文回答。';
  const MCP_FIRST_WRITE_HINT = "修改已有文件优先用 edit_file，新建或整篇重写再用 write_file。";

  const MCP_FOLLOWUP_PROMPT_LEAD = "[LocalMCP 持续会话] 可继续调用本机工具：";
  const MCP_FOLLOWUP_PROMPT_PROTOCOL =
    '调用只输出一个 JSON：{"localmcp_call":{"name":"工具名","arguments":{...}}}；不需要工具时直接用中文回答。';

  const MCP_WRITE_INTENT_PATTERN =
    /修改|编辑|写入|新建|创建|保存|替换|改写|更新|补丁|重构|修复|patch|write|edit|create|save|replace|modify|update|fix/i;

  const MCP_REFUSAL_PHRASES = [
    "无法针对此搜索生成回答",
    "无法生成回答",
    "无法提供回答",
    "暂时无法回答",
    "无法回答此问题",
    "无法处理此请求",
    "无法处理你的请求",
    "出了点问题",
    "can't generate an answer",
    "unable to generate a response",
    "unable to generate an answer",
    "something went wrong",
    "couldn't generate",
    "can't help with that",
    "unable to help",
    "an error occurred",
  ];

  const TOOL_SHORT_DESC_ZH = {
    list_directory: "查看目录",
    read_file: "读取文件",
    search_files: "搜索文件",
    write_file: "写入文件",
    edit_file: "局部修改文件",
    apply_patch: "应用补丁",
    transfer_file: "文件移动/删除/传输",
    run_shell: "执行终端命令",
    run_command: "执行终端命令",
    run_powershell: "执行终端命令",
    run_applescript: "执行脚本",
    code_diagnostics: "代码诊断",
    computer_status: "本机状态",
    localmcp_info: "本机服务信息",
    take_screenshot: "屏幕截图",
    get_cursor_position: "获取光标位置",
    move_mouse: "移动鼠标",
    mouse_click: "鼠标点击",
    press_keys: "按键",
    press_key: "按键",
    type_text: "输入文本",
    open_target: "打开路径或链接",
    bring_to_front: "窗口置前",
    expose_port: "暴露端口",
  };

  const READ_CORE_TOOL_NAMES = new Set(["list_directory", "read_file", "search_files"]);
  const WRITE_CORE_TOOL_NAMES = new Set(["write_file", "edit_file", "apply_patch"]);
  const CORE_FILE_TOOL_NAMES = new Set([...READ_CORE_TOOL_NAMES, ...WRITE_CORE_TOOL_NAMES]);
  const PRIMARY_TOOL_PARAMS = {
    list_directory: ["path", "depth"],
    read_file: ["path", "startLine", "endLine", "maxLines", "withLineNumbers"],
    search_files: ["path", "pattern", "keywords", "content", "extensions", "maxResults"],
    write_file: ["path", "content", "mode"],
    edit_file: ["path", "old_string", "new_string", "replace_all", "startLine", "endLine", "content"],
    apply_patch: ["patch", "cwd"],
    transfer_file: ["action", "path", "destination", "overwrite"],
    run_shell: ["command", "cwd"],
    run_command: ["command", "cwd"],
    run_powershell: ["script", "cwd"],
    code_diagnostics: ["path"],
    computer_status: [],
  };

  function createSessionId() {
    return `gmcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function isVisible(element) {
    if (!element) return false;
    const style = getComputedStyle(element);
    return (element.offsetWidth > 0 || element.offsetHeight > 0) && style.visibility !== "hidden";
  }

  function scoreComposerCandidate(element, index) {
    let score = index;
    const name = String(element.getAttribute?.("name") || "").trim().toLowerCase();
    if (name !== "q") score += 20;
    const hint = `${String(element.getAttribute?.("placeholder") || "")} ${String(
      element.getAttribute?.("aria-label") || ""
    )}`.toLowerCase();
    if (/追问|继续|提问|问|follow|ask/.test(hint)) score += 15;
    try {
      const rect = typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
      if (rect && Number.isFinite(rect.bottom) && rect.bottom > 0) {
        score += Math.min(30, rect.bottom / 50);
      }
    } catch {}
    return score;
  }

  function findComposer(preferred = null) {
    if (preferred && String(preferred.tagName || "").toUpperCase() === "TEXTAREA" && isVisible(preferred)) {
      return preferred;
    }
    const candidates = [...document.querySelectorAll("textarea")].filter(isVisible);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const active = document.activeElement;
    if (active && candidates.includes(active)) return active;
    let best = candidates[0];
    let bestScore = scoreComposerCandidate(best, 0);
    for (let i = 1; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const score = scoreComposerCandidate(candidate, i);
      if (score >= bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }

  function isSendButtonElement(element) {
    if (!element) return false;
    const rawLabel = String(element.getAttribute?.("aria-label") || "").trim();
    const label = rawLabel.toLowerCase();
    const rawText = String(element.textContent || "").replace(/\s+/g, "");
    const text = rawText.toLowerCase();
    if (/反馈|feedback/.test(label) || /反馈|feedback/.test(text)) return false;
    if (rawLabel === "发送" || label === "send" || rawLabel === "提交" || label === "submit") return true;
    if (rawLabel.includes("发送") || label === "send message" || label.startsWith("send ")) return true;
    if (rawText === "发送" || text === "send") return true;
    return false;
  }

  function findSendButton(nearComposer = null) {
    const candidates = [...document.querySelectorAll("button,[role=button]")].filter(
      element => isVisible(element) && isSendButtonElement(element)
    );
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    if (nearComposer && nearComposer.parentElement) {
      let container = nearComposer.parentElement;
      for (let depth = 0; depth < 6 && container; depth += 1) {
        if (typeof container.contains === "function") {
          const nearby = candidates.filter(button => container.contains(button));
          if (nearby.length > 0) return nearby[nearby.length - 1];
        }
        container = container.parentElement;
      }
    }
    return candidates[candidates.length - 1];
  }

  function findStartTemporaryChatButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return (
      candidates.find(element => {
        if (!isVisible(element)) return false;
        const text = String(element.textContent || "").replace(/\s+/g, "").toLowerCase();
        return text.includes("发起临时对话") || text.includes("temporarychat");
      }) || null
    );
  }

  function isDisabled(element) {
    return Boolean(element?.disabled) || element?.getAttribute?.("aria-disabled") === "true";
  }

  function readBodyText() {
    return document.body ? String(document.body.innerText || "") : "";
  }

  function describePage() {
    const composer = findComposer();
    return {
      href: location.href,
      title: document.title,
      hasComposer: Boolean(composer),
      hasSendButton: Boolean(findSendButton(composer)),
      hasStartTemporaryChat: Boolean(findStartTemporaryChatButton()),
    };
  }

  /**
   * Extract the latest assistant reply from Google AI Mode body text.
   * Chinese live text: AI 模式针对“<question>”的回复\n<answer>\nAI 可能会出错…
   */
  function extractReplyFromBodyText(bodyText) {
    const text = String(bodyText || "");
    const zhMarker = "的回复";
    let at = text.lastIndexOf(zhMarker);
    let markerLen = zhMarker.length;
    if (at < 0) {
      const enMarker = "AI Mode response";
      at = text.lastIndexOf(enMarker);
      markerLen = enMarker.length;
    }
    if (at < 0) return "";
    let tail = text.slice(at + markerLen).trimStart();
    const stopMarkers = [
      "AI 可能会出错",
      "AI 模式回答已准备就绪",
      "跳至上一个提示",
      "AI responses may include mistakes",
      "AI Mode response is ready",
    ];
    let stopAt = -1;
    for (const stopMarker of stopMarkers) {
      const index = tail.indexOf(stopMarker);
      if (index >= 0 && (stopAt < 0 || index < stopAt)) stopAt = index;
    }
    if (stopAt >= 0) tail = tail.slice(0, stopAt);
    return tail.trim();
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function waitFor(predicate, timeoutMs, intervalMs = 250) {
    return new Promise(resolve => {
      const startedAt = Date.now();
      const tick = () => {
        let value = null;
        try {
          value = predicate();
        } catch {}
        if (value) {
          resolve(value);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          resolve(null);
          return;
        }
        setTimeout(tick, intervalMs);
      };
      tick();
    });
  }

  function setComposerValue(composer, value) {
    try {
      composer.focus();
    } catch {}
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer) || {}, "value");
    if (descriptor && typeof descriptor.set === "function") descriptor.set.call(composer, value);
    else composer.value = value;
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    composer.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function countOccurrences(text, needle) {
    let count = 0;
    let from = 0;
    for (;;) {
      const at = text.indexOf(needle, from);
      if (at < 0) return count;
      count += 1;
      from = at + needle.length;
    }
  }

  function countReadyMarkers(bodyText) {
    const text = String(bodyText || "");
    return countOccurrences(text, "AI 模式回答已准备就绪") + countOccurrences(text, "AI Mode response is ready");
  }

  function detectRefusal(text) {
    const value = String(text || "").toLowerCase();
    if (!value) return false;
    return MCP_REFUSAL_PHRASES.some(phrase => value.includes(String(phrase).toLowerCase()));
  }

  function countRefusalMarkers(bodyText) {
    const text = String(bodyText || "").toLowerCase();
    let count = 0;
    for (const phrase of MCP_REFUSAL_PHRASES) count += countOccurrences(text, String(phrase).toLowerCase());
    return count;
  }

  const MODEL_LOCAL_REFUSAL_PATTERNS = [
    /(?:我|本助手|作为[^。！？\n]{0,24}(?:AI|人工智能|模型|助手))[^。！？\n]{0,24}(?:无法|没法|(?<!能)不能|不可以|没有权限|无权|不具备)[^。！？\n]{0,12}(?:访问|读取|查看|操作|调用|执行|修改|写入|获取)[^。！？\n]{0,16}(?:本机|本地|电脑|计算机|文件|目录|磁盘|工具|LocalMCP|MCP)/i,
    /(?:无法|没法|(?<!能)不能|不可以)[^。！？\n]{0,8}(?:直接)?(?:访问|读取|查看|操作|调用|执行)[^。！？\n]{0,16}(?:本机|本地|电脑|计算机|文件|目录|磁盘|工具|LocalMCP|MCP)/i,
    /\bi(?:'m|\s+am)?\s+(?:can't|cannot|can not|am unable to|unable to|don't have access to|do not have access to|have no access to)\b[^.\n]{0,80}\b(?:local|your computer|your files?|local tools?|localmcp)\b/i,
  ];

  function detectModelLocalRefusal(text) {
    const value = String(text || "").trim();
    if (!value) return false;
    return MODEL_LOCAL_REFUSAL_PATTERNS.some(pattern => pattern.test(value));
  }

  function hasWriteIntent(text) {
    return MCP_WRITE_INTENT_PATTERN.test(String(text || ""));
  }

  function isFreshConversationPage(bodyText) {
    const body = String(bodyText || "");
    return !extractReplyFromBodyText(body) && countReadyMarkers(body) === 0 && countRefusalMarkers(body) === 0;
  }

  function findGeneralFileInput() {
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    return inputs.find(input => String(input.accept || "") === "") || null;
  }

  function findAddFilesButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return (
      candidates.find(element => {
        if (!isVisible(element)) return false;
        const label = String(element.getAttribute?.("aria-label") || "").toLowerCase();
        return label.includes("添加文件") || label.includes("add file") || label.includes("upload file");
      }) || null
    );
  }

  async function ensureGeneralFileInput() {
    let input = findGeneralFileInput();
    if (input) return input;
    const button = findAddFilesButton();
    if (button) {
      button.click();
      input = await waitFor(findGeneralFileInput, 5000);
    }
    return input;
  }

  function countAttachmentAcks(bodyText) {
    const text = String(bodyText || "");
    return countOccurrences(text, "添加到输入上下文") + countOccurrences(text, "added to input");
  }

  async function uploadFileAttachments(attachments, { ackTimeoutMs = 20000 } = {}) {
    const list = (Array.isArray(attachments) ? attachments : []).filter(item => item && item.text);
    if (!list.length) return;
    const input = await ensureGeneralFileInput();
    if (!input) throw new Error("file_input_not_found");
    const beforeCount = countAttachmentAcks(readBodyText());
    const transfer = new DataTransfer();
    for (const item of list) {
      transfer.items.add(
        new File([String(item.text)], String(item.name || "attachment.txt"), { type: "text/plain" })
      );
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const acknowledged = await waitFor(() => countAttachmentAcks(readBodyText()) > beforeCount, ackTimeoutMs);
    if (!acknowledged) throw new Error("file_upload_not_acknowledged");
  }

  let bridgeState = { connected: false, phase: "disconnected", lastError: "" };

  function applyBridgeState(state) {
    if (!state || typeof state !== "object") return;
    bridgeState = {
      connected: Boolean(state.connected),
      phase: String(state.phase || "disconnected"),
      lastError: String(state.lastError || ""),
    };
    updateMcpStatusBar();
  }

  function isContextInvalidatedError(error) {
    return /extension context invalidated|context invalidated/i.test(String(error?.message || error || ""));
  }

  function markMcpContextInvalidated() {
    if (mcp.contextInvalidated) return;
    mcp.contextInvalidated = true;
    if (portReconnectTimer) {
      clearTimeout(portReconnectTimer);
      portReconnectTimer = null;
    }
    updateMcpStatusBar();
  }

  function sendRuntimeMessageAsync(message) {
    try {
      const pending = chrome.runtime.sendMessage(message);
      if (pending && typeof pending.then === "function") {
        return pending.catch(error => {
          if (isContextInvalidatedError(error)) markMcpContextInvalidated();
          return { ok: false, error: String(error?.message || error) };
        });
      }
      return Promise.resolve(pending || { ok: false, error: "no_response" });
    } catch (error) {
      if (isContextInvalidatedError(error)) markMcpContextInvalidated();
      return Promise.resolve({ ok: false, error: String(error?.message || error) });
    }
  }

  // ==== Google AI 模式 MCP 持续会话桥接 ======================================

  const mcp = {
    enabled: true,
    autoStart: false,
    allowWrites: false,
    contextInvalidated: false,
    sessionActive: false,
    sessionId: createSessionId(),
    sessionTurn: 0,
    googleTurns: 0,
    contextChars: 0,
    catalogSentHash: "",
    lastCatalogTurn: -1,
    phase: "idle",
    retrying: false,
    round: 0,
    maxRounds: MCP_MAX_TOOL_ROUNDS,
    toolCount: 0,
    toolsHash: "",
    lastTool: "",
    lastError: "",
    lastQuestion: "",
    lastAnswer: "",
    lastResultChars: 0,
    lastTruncated: false,
    lastSpillPath: "",
    updatedAt: 0,
  };
  let mcpRun = null;
  let internalSendDepth = 0;
  let mcpStatusBar = null;

  function loadPersistedSession() {
    try {
      if (typeof sessionStorage === "undefined" || !sessionStorage?.getItem) return;
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object") return;
      const updatedAt = Number(data.updatedAt) || 0;
      if (updatedAt > 0 && Date.now() - updatedAt > SESSION_TTL_MS) {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
        return;
      }
      if (typeof data.sessionId === "string" && data.sessionId.trim()) {
        mcp.sessionId = data.sessionId.trim();
      }
      mcp.sessionActive = Boolean(data.sessionActive);
      mcp.sessionTurn = Math.max(0, Math.floor(Number(data.sessionTurn) || 0));
      mcp.googleTurns = Math.max(0, Math.floor(Number(data.googleTurns) || 0));
      mcp.contextChars = Math.max(0, Math.floor(Number(data.contextChars) || 0));
      mcp.catalogSentHash = typeof data.catalogSentHash === "string" ? data.catalogSentHash : "";
      mcp.lastCatalogTurn = Number.isFinite(Number(data.lastCatalogTurn)) ? Number(data.lastCatalogTurn) : -1;
    } catch {}
  }

  function savePersistedSession() {
    try {
      if (typeof sessionStorage === "undefined" || !sessionStorage?.setItem) return;
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          sessionId: mcp.sessionId,
          sessionActive: mcp.sessionActive,
          sessionTurn: mcp.sessionTurn,
          googleTurns: mcp.googleTurns,
          contextChars: mcp.contextChars,
          catalogSentHash: mcp.catalogSentHash,
          lastCatalogTurn: mcp.lastCatalogTurn,
          updatedAt: Date.now(),
        })
      );
    } catch {}
  }

  function parseMcpCommand(rawText) {
    const trimmed = String(rawText || "").trim();
    const match = trimmed.match(/^[\/／]mcp(?=$|[\s:：])/i);
    if (!match) {
      return { isCommand: false, action: "message", question: trimmed };
    }
    const rest = trimmed.slice(match[0].length).replace(/^[\s:：]+/, "").trim();
    if (!rest) return { isCommand: true, action: "activate", question: "" };
    if (/^(?:off|exit|stop|quit|关闭|退出)$/i.test(rest)) {
      return { isCommand: true, action: "deactivate", question: "" };
    }
    if (/^(?:reset|clear|new|重置|清空)$/i.test(rest)) {
      return { isCommand: true, action: "reset", question: "" };
    }
    return { isCommand: true, action: "ask", question: rest };
  }

  function selectToolParams(tool) {
    const params = Array.isArray(tool?.params) ? tool.params : [];
    const allow = PRIMARY_TOOL_PARAMS[tool?.name];
    if (!allow) return params.slice(0, 8);
    const allowSet = new Set(allow);
    const picked = params.filter(param => param?.required || allowSet.has(param?.name));
    return picked.length > 0 ? picked : params.slice(0, 6);
  }

  function formatToolSignature(tool, options = {}) {
    const name = String(tool?.name || "").trim();
    if (!name) return "";
    const params = options.requiredOnly
      ? (Array.isArray(tool?.params) ? tool.params : []).filter(param => param?.required)
      : selectToolParams(tool);
    const argText = params.map(param => `${param.name}${param.required ? "*" : ""}`).join(", ");
    return `${name}(${argText})`;
  }

  /**
   * 分层按需暴露：默认只写入只读核心文件工具；开启写权限再加 3 个写工具；
   * 其他高风险工具只在用户问题明确出现对应意图时才临时挂载。
   * 全量工具名集合仍由调用方传给 parseMcpToolCall，能力不受影响。
   */
  function selectPromptTools(tools, question, options = {}) {
    const list = Array.isArray(tools) ? tools : [];
    const allowWrites =
      options.allowWrites === undefined ? Boolean(mcp.allowWrites) : Boolean(options.allowWrites);
    const text = options.coreOnly ? "" : String(question || "");
    const writeIntent = hasWriteIntent(text);
    const transferIntent = /删除|移动|复制|重命名|下载|上传|文件大小|stat/i.test(text);
    const diagnosticsIntent = /诊断|报错|lint|tsc|系统状态|本机信息|版本|重载/i.test(text);
    const shellIntent = /终端|命令|shell|powershell|运行|执行|npm|git|node|python/i.test(text);
    const screenshotIntent = /截图|屏幕/i.test(text);
    const mouseIntent = /鼠标/i.test(text);
    const keyboardIntent = /键盘/i.test(text);
    const windowIntent = /窗口|打开应用/i.test(text);
    const portIntent = /端口/i.test(text);
    const agentIntent = /agent|智能体/i.test(text);

    return list.filter(tool => {
      const name = String(tool?.name || "").trim();
      if (!name) return false;
      if (READ_CORE_TOOL_NAMES.has(name)) return true;
      if (WRITE_CORE_TOOL_NAMES.has(name)) {
        return allowWrites && (Boolean(options.includeWritesExplicit) || writeIntent);
      }
      if (options.coreOnly) return false;
      if (name === "transfer_file") return transferIntent;
      if (name === "code_diagnostics" || name === "computer_status" || name === "localmcp_info") {
        return diagnosticsIntent;
      }
      if (name === "run_shell" || name === "run_command" || name === "run_powershell" || name === "run_applescript") {
        return shellIntent;
      }
      if (name === "take_screenshot") return screenshotIntent;
      if (name === "get_cursor_position" || name === "move_mouse" || name === "mouse_click") return mouseIntent;
      if (name === "press_keys" || name === "press_key" || name === "type_text") return keyboardIntent;
      if (name === "open_target" || name === "bring_to_front" || name.startsWith("desktop_")) return windowIntent;
      if (name === "expose_port") return portIntent;
      if (name.startsWith("agent_")) return agentIntent;
      return false;
    });
  }

  function toolShortDescription(tool) {
    const name = String(tool?.name || "").trim();
    if (Object.prototype.hasOwnProperty.call(TOOL_SHORT_DESC_ZH, name)) return TOOL_SHORT_DESC_ZH[name];
    const raw = String(tool?.description || "").replace(/\s+/g, " ").trim();
    if (!raw) return "";
    const first = raw.split(/[。.:：;；\n]/)[0].trim();
    if (first.length <= 20) return first;
    const cutAt = first.lastIndexOf(" ", 20);
    return cutAt > 0 ? first.slice(0, cutAt) : first.slice(0, 20);
  }

  function formatMcpToolCatalog(tools, options = {}) {
    const includeDescriptions = options.maxDescriptionChars !== 0;
    const lines = [];
    for (const tool of Array.isArray(tools) ? tools : []) {
      const name = String(tool?.name || "").trim();
      if (!name) continue;
      const description = includeDescriptions ? toolShortDescription(tool) : "";
      const signature = formatToolSignature(tool);
      lines.push(`- ${signature}${description ? `：${description}` : ""}`);
    }
    return lines.join("\n");
  }

  function formatWorkspaceContext(serverContext) {
    const text = String(serverContext || "").trim();
    if (!text) return "";
    const rootsMatch = text.match(/Roots:\s*([^\n]+)/i);
    if (!rootsMatch) return "";
    const raw = String(rootsMatch[1]).replace(/[。.\s]+$/g, "").trim();
    if (!raw) return "";
    const bareDrive = /^[A-Za-z]:\\?$/;
    const roots = raw
      .split(/[,，;；]+/)
      .map(item => item.trim())
      .filter(Boolean)
      .filter(item => !bareDrive.test(item));
    if (roots.length === 0) return "";
    return `工作目录：${roots.join("、")}`;
  }

  function formatSessionRecapBlock(sessionRecap) {
    const lines = String(sessionRecap || "")
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(-MCP_MAX_SESSION_RECAP_ENTRIES);
    return lines.length ? `[本会话近期工具记录]\n${lines.join("\n")}` : "";
  }

  function hasWriteToolHint(selected) {
    return (Array.isArray(selected) ? selected : []).some(tool => {
      const name = String(tool?.name || "").trim();
      return name === "edit_file" || name === "write_file";
    });
  }

  function composeMcpFirstSuffix(selected, contextBlock = "") {
    const contextSuffix = contextBlock ? `\n${contextBlock}` : "";
    const writeHint = hasWriteToolHint(selected) ? `\n${MCP_FIRST_WRITE_HINT}` : "";
    const catalog = formatMcpToolCatalog(selected);
    const signatureLines = selected
      .map(tool => formatToolSignature(tool))
      .filter(Boolean)
      .map(line => `- ${line}`)
      .join("\n");
    const names = selected
      .map(tool => String(tool?.name || "").trim())
      .filter(Boolean)
      .join("、");
    const candidates = [
      `${MCP_FIRST_PROMPT_HEAD}${catalog}\n${MCP_FIRST_PROMPT_PROTOCOL}${writeHint}${contextSuffix}`,
      `${MCP_FIRST_PROMPT_HEAD}${signatureLines}\n${MCP_FIRST_PROMPT_PROTOCOL}${writeHint}${contextSuffix}`,
      `${MCP_FIRST_PROMPT_HEAD}${names}\n${MCP_FIRST_PROMPT_PROTOCOL}${writeHint}${contextSuffix}`,
      `${MCP_FIRST_PROMPT_HEAD}${names}\n${MCP_FIRST_PROMPT_PROTOCOL}${writeHint}`,
      `${MCP_FIRST_PROMPT_HEAD}${names}`,
    ];
    const limit = MCP_FIRST_PROMPT_BUDGET - 2;
    for (const candidate of candidates) {
      if (candidate.length <= limit) return candidate;
    }
    return candidates[candidates.length - 1].slice(0, limit);
  }

  function buildMcpFirstPrompt(question, tools, options = {}) {
    const cleanQuestion = String(question || "").trim();
    const selected = selectPromptTools(tools, cleanQuestion, {
      coreOnly: Boolean(options.coreOnly),
      includeWritesExplicit: Boolean(options.includeWritesExplicit),
    });
    const attachments = [];
    const workspace = formatWorkspaceContext(options.serverContext);
    const recap = options.coreOnly ? "" : formatSessionRecapBlock(options.sessionRecap);
    const contextCandidates = [];
    const fullContext = [workspace, recap].filter(Boolean).join("\n");
    if (fullContext) contextCandidates.push(fullContext);
    if (workspace) contextCandidates.push(workspace);
    contextCandidates.push("");

    let suffix = "";
    for (const contextBlock of contextCandidates) {
      const candidate = composeMcpFirstSuffix(selected, contextBlock);
      if (candidate.length <= MCP_FIRST_PROMPT_BUDGET - 2) {
        suffix = candidate;
        break;
      }
    }
    if (!suffix) suffix = composeMcpFirstSuffix(selected, "");

    let prompt = `${cleanQuestion}\n\n${suffix}`;
    if (prompt.length <= MCP_MAX_PROMPT_CHARS) return { prompt, attachments };

    // 输入限制 1：问题本身超长 → 全文放进附件，正文只留摘要。
    const excerpt = cleanQuestion.slice(0, MCP_MAX_QUESTION_EXCERPT_CHARS);
    if (options.allowAttachments === false) {
      // 附件上传不可用时的无附件降级：只发送 240 字摘要，保证单次发送有界。
      const fallback = `${excerpt}\n\n${suffix}\n（用户问题共 ${cleanQuestion.length} 字，当前无法上传附件，仅发送前 ${excerpt.length} 字。）`;
      return { prompt: fallback.slice(0, MCP_MAX_PROMPT_CHARS), attachments: [] };
    }
    attachments.push({ name: "localmcp-question.txt", text: cleanQuestion });
    prompt =
      `${excerpt}\n\n${suffix}\n` +
      `（用户问题共 ${cleanQuestion.length} 字，全文见附件 localmcp-question.txt，请先阅读附件。）`;
    if (prompt.length <= MCP_MAX_PROMPT_CHARS) return { prompt, attachments };

    // 输入限制 2：连工具清单也放不下 → 清单同样走附件。
    const catalogText = formatMcpToolCatalog(selected);
    attachments.push({ name: "localmcp-tools.txt", text: catalogText });
    prompt =
      `${excerpt}\n\n（用户问题共 ${cleanQuestion.length} 字，全文见附件 localmcp-question.txt；` +
      "本机 LocalMCP 工具清单见附件 localmcp-tools.txt。）\n" +
      '调用只输出一个 JSON：{"localmcp_call":{"name":"工具名","arguments":{...}}}。';
    if (prompt.length > MCP_MAX_PROMPT_CHARS) prompt = prompt.slice(0, MCP_MAX_PROMPT_CHARS);
    return { prompt, attachments };
  }

  function buildMcpFollowupPrompt(question, tools, options = {}) {
    const cleanQuestion = String(question || "").trim();
    const selected = selectPromptTools(tools, cleanQuestion, {
      includeWritesExplicit: Boolean(options.includeWritesExplicit),
    });
    const coreTools = selected.filter(tool => CORE_FILE_TOOL_NAMES.has(String(tool?.name || "").trim()));
    const recapBlock = formatSessionRecapBlock(options.sessionRecap);
    const protocol = MCP_FOLLOWUP_PROMPT_PROTOCOL;
    const signatureLine = coreTools
      .map(tool => formatToolSignature(tool))
      .filter(Boolean)
      .join("、");
    const nameLine = coreTools
      .map(tool => String(tool?.name || "").trim())
      .filter(Boolean)
      .join("、");

    const candidates = [];
    if (recapBlock) {
      if (signatureLine) candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}${signatureLine}\n${protocol}\n${recapBlock}`);
      if (nameLine) candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}${nameLine}\n${protocol}\n${recapBlock}`);
      candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}\n${protocol}\n${recapBlock}`);
    }
    if (signatureLine) candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}${signatureLine}\n${protocol}`);
    if (nameLine) candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}${nameLine}\n${protocol}`);
    candidates.push(`${MCP_FOLLOWUP_PROMPT_LEAD}\n${protocol}`);

    let suffix = "";
    for (const candidate of candidates) {
      if (candidate.length <= MCP_FOLLOWUP_PROMPT_BUDGET - 2) {
        suffix = candidate;
        break;
      }
    }
    if (!suffix) suffix = candidates[candidates.length - 1].slice(0, MCP_FOLLOWUP_PROMPT_BUDGET - 2);

    const attachments = [];
    let prompt = `${cleanQuestion}\n\n${suffix}`;
    if (prompt.length <= MCP_MAX_PROMPT_CHARS) return { prompt, attachments };

    const excerpt = cleanQuestion.slice(0, MCP_MAX_QUESTION_EXCERPT_CHARS);
    attachments.push({ name: "localmcp-question.txt", text: cleanQuestion });
    prompt =
      `${excerpt}\n\n${suffix}\n` +
      `（用户问题共 ${cleanQuestion.length} 字，全文见附件 localmcp-question.txt，请先阅读附件。）`;
    if (prompt.length > MCP_MAX_PROMPT_CHARS) prompt = prompt.slice(0, MCP_MAX_PROMPT_CHARS);
    return { prompt, attachments };
  }

  function buildMcpDegradedFirstPrompt(question, tools, options = {}) {
    const cleanQuestion = String(question || "").trim();
    const selected = selectPromptTools(tools, cleanQuestion, {
      coreOnly: Boolean(options.coreOnly),
      includeWritesExplicit: Boolean(options.includeWritesExplicit),
    });
    const canAttach =
      options.allowAttachments !== false &&
      typeof document !== "undefined" &&
      Boolean(findGeneralFileInput() || findAddFilesButton());
    if (canAttach) {
      const contextBlock = [formatWorkspaceContext(options.serverContext), formatSessionRecapBlock(options.sessionRecap)]
        .filter(Boolean)
        .join("\n");
      const attachmentText =
        `${MCP_FIRST_PROMPT_HEAD}${formatMcpToolCatalog(selected)}\n${MCP_FIRST_PROMPT_PROTOCOL}` +
        (hasWriteToolHint(selected) ? `\n${MCP_FIRST_WRITE_HINT}` : "") +
        (contextBlock ? `\n${contextBlock}` : "");
      const prompt =
        `${cleanQuestion}\n\n（无需直接访问本机，按附件 localmcp-tools.txt 说明输出单个 JSON 由用户扩展代执行并回传结果，否则直接中文回答。）`;
      return {
        prompt: prompt.slice(0, MCP_MAX_PROMPT_CHARS),
        attachments: [{ name: "localmcp-tools.txt", text: attachmentText }],
      };
    }
    const coreNames = selected
      .filter(tool => CORE_FILE_TOOL_NAMES.has(String(tool?.name || "").trim()))
      .map(tool => String(tool?.name || "").trim())
      .filter(Boolean);
    const names = coreNames.length
      ? coreNames.join("、")
      : selected
          .map(tool => String(tool?.name || "").trim())
          .filter(Boolean)
          .join("、");
    const prompt =
      `${cleanQuestion}\n\n（可用本机工具：${names}；无需直接访问本机，输出单个 JSON 由用户扩展代执行并回传结果：{"localmcp_call":{"name":"工具名","arguments":{...}}}，否则直接回答。）`;
    return { prompt: prompt.slice(0, MCP_MAX_PROMPT_CHARS), attachments: [] };
  }

  function buildMcpResultPrompt({
    round,
    name,
    text,
    question,
    isError = false,
    lastRound = false,
    spillPath = "",
    forceAttachment = false,
    allowAttachments = true,
  }) {
    const rawText = String(text || "");
    const attachments = [];
    const uploadReady = Boolean(allowAttachments && (findGeneralFileInput() || findAddFilesButton()));
    const shouldAttach =
      uploadReady && (rawText.length > MCP_MAX_INLINE_RESULT_CHARS || (forceAttachment && rawText.length > 400));
    if (shouldAttach) {
      const fileName = `localmcp-result-r${round}.txt`;
      attachments.push({ name: fileName, text: rawText });
      return {
        prompt: `工具 ${name} 的返回内容见附件 ${fileName}。请据此继续；需再调工具时仅输出 {"localmcp_call":...}，否则直接回答。`,
        attachments,
      };
    }

    const limit = forceAttachment ? 500 : MCP_MAX_INLINE_RESULT_CHARS;
    let body = rawText;
    let truncationNote = "";
    if (rawText.length > limit) {
      body = rawText.slice(0, limit);
      const where = spillPath
        ? `完整结果见 ${spillPath}，可用 read_file 分段读取。`
        : "请缩小查询范围后重试。";
      truncationNote = `\n[LocalMCP] 工具结果共 ${rawText.length} 字，已截断为前 ${body.length} 字。${where}`;
    }

    const lines = [`LocalMCP 工具结果（第 ${round} 轮）`, `工具：${name}`, `${body}${truncationNote}`];
    lines.push("");
    if (lastRound) {
      lines.push(
        "本条问题的工具调用已达本轮上限，请先基于现有信息直接回答当前问题（用户后续发新消息时仍可继续调用 LocalMCP 工具）。"
      );
    } else if (isError) {
      lines.push(
        '本次工具调用报错，请根据错误信息修正参数（或先用 read_file / list_directory 核对路径与内容），并只输出单个 {"localmcp_call":{"name":"…","arguments":{…}}} 重试；若无法继续请直接告知用户原因。'
      );
    } else {
      lines.push(
        '请继续：还需要读取/修改文件或调用工具时只输出 {"localmcp_call":{"name":"…","arguments":{…}}}；信息足够时直接回答用户。'
      );
    }
    const excerpt = String(question || "").slice(0, MCP_RESULT_QUESTION_EXCERPT_CHARS);
    if (excerpt) lines.push(`用户原问题：${excerpt}`);
    return { prompt: lines.join("\n"), attachments };
  }

  function jsonCandidatesFromText(text) {
    const source = String(text || "");
    const out = [];
    for (let start = source.indexOf("{"); start >= 0 && out.length < 40; start = source.indexOf("{", start + 1)) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < source.length; i += 1) {
        const ch = source[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end > start) out.push(source.slice(start, end + 1));
    }
    return out;
  }

  function looksIncompleteMcpPayload(text) {
    const source = String(text || "").trim();
    if (!source) return false;
    const fences = source.match(/```/g);
    if (fences && fences.length % 2 === 1) return true;
    if (!/localmcp_call|mcp_call|tools\/call|^\s*\{/.test(source)) return false;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let sawBrace = false;
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") {
        sawBrace = true;
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    return inString || (sawBrace && depth > 0);
  }

  /**
   * 模型经常把 Windows 路径原样塞进 JSON 字符串（`"C:\Users\…"`），
   * 单个反斜杠不是合法 JSON 转义。这里只把字符串内部“非合法转义”的反斜杠
   * 补成 `\\`，其余文本原样保留，再用 JSON.parse 验证。
   */
  function repairLooseJsonEscapes(source) {
    const text = String(source || "");
    let out = "";
    let inString = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (!inString) {
        if (ch === '"') inString = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = text[i + 1] || "";
        if ('"\\/bfnrt'.includes(next) && next) {
          out += ch + next;
          i += 1;
          continue;
        }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += ch + next;
          i += 1;
          continue;
        }
        out += "\\\\";
        continue;
      }
      out += ch;
    }
    return out;
  }

  /**
   * 只修复「以盘符开头的那一个字符串字面量」内部的 Windows 路径反斜杠：
   * `"C:\Users\new\a.txt"` -> `"C:\\Users\\new\\a.txt"`。
   * 绝不改动 content / patch / old_string / new_string 等字段里的 `\n`、`\t` 转义。
   */
  function repairWindowsPathJsonEscapes(source) {
    const text = String(source || "");
    let out = "";
    let i = 0;
    while (i < text.length) {
      if (text[i] !== '"') {
        out += text[i];
        i += 1;
        continue;
      }
      let end = i + 1;
      let closed = false;
      while (end < text.length) {
        const ch = text[end];
        if (ch === "\\") {
          end += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          break;
        }
        end += 1;
      }
      if (!closed) {
        out += text.slice(i);
        break;
      }
      const inner = text.slice(i + 1, end);
      if (/^[A-Za-z]:\\/.test(inner)) {
        let fixed = "";
        for (let k = 0; k < inner.length; k += 1) {
          const ch = inner[k];
          if (ch !== "\\") {
            fixed += ch;
            continue;
          }
          const next = inner[k + 1] || "";
          if (next === "\\" || next === '"') {
            fixed += ch + next;
            k += 1;
            continue;
          }
          fixed += "\\\\";
        }
        out += `"${fixed}"`;
      } else {
        out += text.slice(i, end + 1);
      }
      i = end + 1;
    }
    return out;
  }

  function hasCorruptedWindowsPathArgs(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 6) return false;
    for (const [key, item] of Object.entries(value)) {
      if (
        (key === "path" || key === "cwd" || key === "destination") &&
        typeof item === "string" &&
        /^[A-Za-z]:/.test(item) &&
        /[\r\n\t\b\f]/.test(item)
      ) {
        return true;
      }
      if (item && typeof item === "object" && hasCorruptedWindowsPathArgs(item, depth + 1)) return true;
    }
    return false;
  }

  function normalizeMcpCallObject(value, toolNames) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    let call = null;
    if (value.localmcp_call && typeof value.localmcp_call === "object") call = value.localmcp_call;
    else if (value.mcp_call && typeof value.mcp_call === "object") call = value.mcp_call;
    else if (Array.isArray(value.localmcp_calls) && value.localmcp_calls.length) call = value.localmcp_calls[0];
    else if (value.method === "tools/call" && value.params && typeof value.params === "object") call = value.params;
    else if (typeof value.name === "string" && (value.arguments !== undefined || value.args !== undefined)) {
      if (!toolNames || !toolNames.has(value.name)) return null;
      call = value;
    }
    if (!call || typeof call !== "object") return null;
    const name = String(call.name || call.tool || "").trim();
    if (!name) return null;
    const args =
      call.arguments !== undefined
        ? call.arguments
        : call.args !== undefined
          ? call.args
          : call.params !== undefined
            ? call.params
            : {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
    return { name, arguments: args };
  }

  function parseMcpToolCall(text, toolNames) {
    const set = toolNames instanceof Set ? toolNames : new Set(Array.isArray(toolNames) ? toolNames : []);
    for (const candidate of jsonCandidatesFromText(text)) {
      let parsed = null;
      // 永远先走原生 JSON.parse：合法 JSON 的 \n 等转义必须原样保留。
      try {
        parsed = JSON.parse(candidate);
      } catch {
        parsed = null;
      }
      if (hasCorruptedWindowsPathArgs(parsed)) parsed = null;
      // 只有解析失败、或解析后路径字段已被未转义反斜杠变成控制字符时，才修路径字面量。
      if (!parsed) {
        try {
          parsed = JSON.parse(repairWindowsPathJsonEscapes(candidate));
        } catch {
          parsed = null;
        }
      }
      // 最后兜底：宽松转义修复。
      if (!parsed) {
        try {
          parsed = JSON.parse(repairLooseJsonEscapes(candidate));
        } catch {
          parsed = null;
        }
      }
      if (!parsed) continue;
      const call = normalizeMcpCallObject(parsed, set);
      if (call) return call;
    }
    return null;
  }

  function isSessionLive() {
    return Boolean(mcp.sessionActive || mcp.autoStart);
  }

  function mcpStatusLabel() {
    if (mcp.contextInvalidated) return "LocalMCP · 扩展已更新，请刷新当前页面";
    if (!mcp.enabled) return "";
    if (mcp.phase === "preparing") return "LocalMCP · 正在读取工具清单…";
    if (mcp.phase === "sending") {
      if (mcp.retrying) return "LocalMCP · 触发拒答，正在自动降级重试…";
      return `LocalMCP · 第 ${mcp.round + 1} 轮 · 等待 AI 回复…`;
    }
    if (mcp.phase === "calling") return `LocalMCP · 第 ${mcp.round}/${mcp.maxRounds} 轮 · 调用 ${mcp.lastTool || "工具"}…`;
    if (mcp.phase === "stopped") return "LocalMCP · 已停止本次调用";
    if (mcp.phase === "error") {
      if (mcp.lastError === "context_invalidated") return "LocalMCP · 扩展已更新，请刷新当前页面";
      if (mcp.lastError.includes("fetch_failed")) return "LocalMCP · 无法连接本机服务，请确认已启动";
      if (mcp.lastError === "manual_newchat") return "LocalMCP · 请点击页面「新对话」后继续";
      if (String(mcp.lastError || "").startsWith("refused")) {
        return "LocalMCP · 自动重试后仍被 Google 拒答，可点「新开对话」再试";
      }
      return `LocalMCP · 异常：${mcp.lastError || "unknown"}`;
    }
    const toolText = mcp.toolCount ? ` · ${mcp.toolCount} 工具` : "";
    if (isSessionLive()) {
      const turnText = mcp.sessionTurn > 0 ? `第 ${mcp.sessionTurn} 轮` : "持续会话中";
      if (mcp.phase === "done" && mcp.round > 0) {
        return `LocalMCP · 会话中（本次 ${mcp.round} 轮工具）${toolText}`;
      }
      return `LocalMCP · ${turnText}${toolText}`;
    }
    return "LocalMCP · 发 /mcp 开启会话";
  }

  function styleCapsuleButton(button, accent = false) {
    button.style.cssText = accent
      ? "padding:2px 8px;border-radius:2px;border:1px solid #dfb053;background:#dfb053;color:#16130d;font-size:13px;font-weight:600;cursor:pointer;"
      : "padding:2px 8px;border-radius:2px;border:1px solid #594b2d;background:transparent;color:#f5e9c8;font-size:13px;cursor:pointer;";
  }

  function findNewChatButton() {
    const candidates = [...document.querySelectorAll("button,[role=button]")];
    return (
      candidates.find(element => {
        if (!isVisible(element)) return false;
        const text = String(element.textContent || "").replace(/\s+/g, "").toLowerCase();
        const label = String(element.getAttribute?.("aria-label") || "").replace(/\s+/g, "").toLowerCase();
        return /新对话|newchat|发起临时对话/.test(text) || /新对话|newchat/.test(label);
      }) || null
    );
  }

  function resetMcpThreadTracking() {
    mcp.googleTurns = 0;
    mcp.contextChars = 0;
    mcp.sessionTurn = 0;
    mcp.catalogSentHash = "";
    mcp.lastCatalogTurn = -1;
    mcp.round = 0;
    mcp.phase = "idle";
    mcp.retrying = false;
  }

  async function startNewMcpConversation() {
    const button = findNewChatButton();
    if (button) {
      button.click();
      resetMcpThreadTracking();
      mcp.sessionId = createSessionId();
      mcp.lastError = "";
      savePersistedSession();
      updateMcpStatusBar();
      return { ok: true, action: "clicked" };
    }
    if (location.hostname === "www.google.com") {
      resetMcpThreadTracking();
      mcp.sessionId = createSessionId();
      mcp.sessionActive = true;
      mcp.lastError = "";
      savePersistedSession();
      location.href = "https://www.google.com/search?udm=50";
      return { ok: true, action: "navigate" };
    }
    resetMcpThreadTracking();
    mcp.sessionId = createSessionId();
    mcp.lastError = "manual_newchat";
    savePersistedSession();
    updateMcpStatusBar();
    return { ok: true, action: "manual" };
  }

  function updateMcpStatusBar() {
    if (
      typeof document.createElement !== "function" ||
      !document.body ||
      typeof document.body.appendChild !== "function"
    ) {
      return null;
    }
    if (!mcpStatusBar) {
      const hostEl = document.createElement("div");
      hostEl.setAttribute("data-lmcp-mcp-bar", "true");
      hostEl.style.cssText =
        "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:8px;" +
        "padding:6px 10px;border-radius:3px;background:#16130d;color:#f5e9c8;font:13px/1.4 system-ui,sans-serif;" +
        "border:1px solid #dfb053;box-shadow:0 2px 8px rgba(0,0,0,.35);";
      const text = document.createElement("span");
      text.setAttribute("data-lmcp-mcp-text", "true");

      const toggleBtn = document.createElement("button");
      toggleBtn.setAttribute("type", "button");
      toggleBtn.setAttribute("data-lmcp-mcp-toggle", "true");
      toggleBtn.addEventListener("click", event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        if (isSessionLive()) {
          setMcpSessionActive(false);
        } else {
          setMcpSessionActive(true);
        }
      });

      const resetBtn = document.createElement("button");
      resetBtn.setAttribute("type", "button");
      resetBtn.setAttribute("data-lmcp-mcp-reset", "true");
      resetBtn.textContent = "重置";
      styleCapsuleButton(resetBtn, false);
      resetBtn.addEventListener("click", event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        void resetMcpSession({ keepActive: true });
      });

      const newChatBtn = document.createElement("button");
      newChatBtn.setAttribute("type", "button");
      newChatBtn.setAttribute("data-lmcp-mcp-newchat", "true");
      newChatBtn.textContent = "新开对话";
      styleCapsuleButton(newChatBtn, false);
      newChatBtn.addEventListener("click", event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        void startNewMcpConversation();
      });

      const stopBtn = document.createElement("button");
      stopBtn.setAttribute("type", "button");
      stopBtn.setAttribute("data-lmcp-mcp-stop", "true");
      stopBtn.textContent = "停止";
      styleCapsuleButton(stopBtn, true);
      stopBtn.addEventListener("click", event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        stopMcpTurn();
      });

      hostEl.appendChild(text);
      hostEl.appendChild(newChatBtn);
      hostEl.appendChild(resetBtn);
      hostEl.appendChild(toggleBtn);
      hostEl.appendChild(stopBtn);
      document.body.appendChild(hostEl);
      mcpStatusBar = hostEl;
    }
    const label = mcpStatusLabel();
    const active = isSessionLive();
    mcpStatusBar.style.display = label ? "flex" : "none";
    mcpStatusBar.setAttribute("data-lmcp-mcp-phase", mcp.phase);
    mcpStatusBar.setAttribute("data-lmcp-mcp-session", active ? "active" : "standby");
    const textNode = mcpStatusBar.querySelector?.('[data-lmcp-mcp-text="true"]') || mcpStatusBar.children?.[0] || null;
    if (textNode) textNode.textContent = label;
    const toggleBtn = mcpStatusBar.querySelector?.('[data-lmcp-mcp-toggle="true"]') || null;
    if (toggleBtn) {
      toggleBtn.style.display = mcpRun ? "none" : "";
      toggleBtn.textContent = active ? "退出" : "开启";
      styleCapsuleButton(toggleBtn, !active);
    }
    const resetBtn = mcpStatusBar.querySelector?.('[data-lmcp-mcp-reset="true"]') || null;
    if (resetBtn) {
      resetBtn.style.display =
        !mcpRun && active && (mcp.sessionTurn > 0 || mcp.googleTurns > 0 || Boolean(mcp.lastError)) ? "" : "none";
    }
    const newChatBtn = mcpStatusBar.querySelector?.('[data-lmcp-mcp-newchat="true"]') || null;
    if (newChatBtn) {
      const refused = String(mcp.lastError || "").startsWith("refused");
      const heavy = mcp.googleTurns >= 6 || mcp.contextChars >= 7000;
      newChatBtn.style.display = !mcpRun && (refused || heavy) ? "" : "none";
    }
    const stopBtn = mcpStatusBar.querySelector?.('[data-lmcp-mcp-stop="true"]') || null;
    if (stopBtn) stopBtn.style.display = mcpRun ? "" : "none";
    return mcpStatusBar;
  }

  function setMcpPhase(phase, extra = {}) {
    mcp.phase = phase;
    Object.assign(mcp, extra);
    mcp.updatedAt = Date.now();
    updateMcpStatusBar();
  }

  function setMcpSessionActive(active) {
    mcp.sessionActive = Boolean(active);
    if (!mcp.sessionActive) {
      mcp.autoStart = false;
      mcp.phase = "idle";
      mcp.lastError = "";
    } else if (!mcp.sessionId) {
      mcp.sessionId = createSessionId();
    }
    savePersistedSession();
    updateMcpStatusBar();
    return mcp.sessionActive;
  }

  async function resetMcpSession({ keepActive = true } = {}) {
    const oldSessionId = mcp.sessionId;
    if (oldSessionId) {
      await sendRuntimeMessageAsync({ type: "web-planner:mcp-clear-session", sessionId: oldSessionId });
    }
    mcp.sessionId = createSessionId();
    mcp.sessionTurn = 0;
    mcp.googleTurns = 0;
    mcp.contextChars = 0;
    mcp.catalogSentHash = "";
    mcp.lastCatalogTurn = -1;
    mcp.round = 0;
    mcp.lastError = "";
    mcp.sessionActive = Boolean(keepActive);
    mcp.phase = "idle";
    mcp.retrying = false;
    savePersistedSession();
    updateMcpStatusBar();
    return { ok: true, sessionId: mcp.sessionId, sessionActive: mcp.sessionActive };
  }

  function stopMcpTurn() {
    if (!mcpRun) return { ok: false, error: "not_running" };
    mcpRun.aborted = true;
    setMcpPhase("stopped");
    return { ok: true };
  }

  async function waitForMcpAnswer(
    beforeReply,
    beforeReadyCount = 0,
    shouldAbort = null,
    toolNames = null,
    beforeRefusalCount = 0
  ) {
    const deadline = Date.now() + PLAN_TIMEOUT_MS;
    let lastReply = "";
    let changedAt = 0;
    while (Date.now() < deadline) {
      await sleep(PLAN_POLL_MS);
      if (shouldAbort && shouldAbort()) return { ok: false, error: "stopped" };
      const body = readBodyText();
      if (countRefusalMarkers(body) > beforeRefusalCount) {
        return { ok: false, error: "refused" };
      }
      const replyText = extractReplyFromBodyText(body);
      if (!replyText) continue;
      if (replyText !== beforeReply && detectRefusal(replyText)) {
        return { ok: false, error: "refused" };
      }
      if (countReadyMarkers(body) > beforeReadyCount) {
        return { ok: true, text: replyText, readyMarkerHit: true };
      }
      if (replyText !== beforeReply) {
        if (replyText !== lastReply) {
          lastReply = replyText;
          changedAt = Date.now();
        } else {
          const elapsed = Date.now() - changedAt;
          if (looksIncompleteMcpPayload(replyText)) {
            if (elapsed >= 4000) return { ok: true, text: replyText, readyMarkerHit: false };
          } else if (toolNames && parseMcpToolCall(replyText, toolNames)) {
            if (elapsed >= 700) return { ok: true, text: replyText, readyMarkerHit: false };
          } else if (elapsed >= 1800) {
            return { ok: true, text: replyText, readyMarkerHit: false };
          }
        }
      }
    }
    return { ok: false, error: "timeout" };
  }

  async function sendMcpPrompt(prompt, attachments = [], run = null, toolNames = null, options = {}) {
    const startedAt = Date.now();
    let composer = findComposer();
    if (!composer) {
      const opener = findStartTemporaryChatButton();
      if (opener) {
        opener.click();
        composer = await waitFor(() => findComposer(), COMPOSER_TIMEOUT_MS);
      }
    }
    if (!composer) throw new Error("composer_not_found");

    const before = readBodyText();
    const beforeReply = extractReplyFromBodyText(before);
    const beforeReadyCount = countReadyMarkers(before);
    const beforeRefusalCount = countRefusalMarkers(before);
    const promptRefusalCount = countRefusalMarkers(prompt);

    if (attachments.length) await uploadFileAttachments(attachments, { ackTimeoutMs: options.ackTimeoutMs });

    setComposerValue(composer, prompt);
    const sendButton = await waitFor(() => {
      const button = findSendButton(composer);
      return button && !isDisabled(button) ? button : null;
    }, COMPOSER_TIMEOUT_MS);
    if (!sendButton) throw new Error("send_button_not_ready");

    internalSendDepth += 1;
    mcp.googleTurns += 1;
    mcp.contextChars += prompt.length + (attachments || []).reduce((sum, item) => sum + String(item?.text || "").length, 0);
    savePersistedSession();
    try {
      sendButton.click();
    } finally {
      internalSendDepth -= 1;
    }

    const answer = await waitForMcpAnswer(
      beforeReply,
      beforeReadyCount,
      () => Boolean(run?.aborted),
      toolNames,
      beforeRefusalCount + promptRefusalCount
    );
    if (!answer.ok) throw new Error(answer.error || "answer_not_ready");
    mcp.contextChars += String(answer.text || "").length;
    savePersistedSession();
    return {
      text: answer.text,
      readyMarkerHit: Boolean(answer.readyMarkerHit),
      elapsedMs: Date.now() - startedAt,
    };
  }

  function normalizeMcpCallReply(reply) {
    if (reply && reply.ok === true && reply.result && typeof reply.result === "object") {
      return {
        isError: Boolean(reply.result.isError),
        text: String(reply.result.text || ""),
        chars: Number(reply.result.chars) || 0,
        truncated: Boolean(reply.result.truncated),
        spillPath: String(reply.result.spillPath || ""),
      };
    }
    const errCode = String(reply?.error || "unknown");
    const text =
      errCode === "write_tool_blocked"
        ? "写操作工具当前未开启：请告知用户在 LocalMCP 扩展弹窗中勾选「允许写操作工具」后再试。"
        : `工具调用失败：${errCode}`;
    return {
      isError: true,
      text,
      chars: 0,
      truncated: false,
      spillPath: "",
    };
  }

  function reportMcpEvent(event) {
    try {
      void sendRuntimeMessageAsync({
        type: "web-planner:mcp-event",
        event: { at: Date.now(), clientVersion: api.version, ...event },
      });
    } catch {}
  }

  async function runMcpTurn(rawQuestion) {
    const parsedCmd = parseMcpCommand(rawQuestion);
    if (parsedCmd.action === "deactivate") {
      setMcpSessionActive(false);
      return { ok: true, command: "deactivate" };
    }
    if (parsedCmd.action === "reset") {
      return resetMcpSession({ keepActive: true });
    }
    if (parsedCmd.action === "activate") {
      setMcpSessionActive(true);
      return { ok: true, command: "activate", sessionId: mcp.sessionId };
    }
    const cleanQuestion = String(parsedCmd.question || "").trim();
    if (!cleanQuestion) return { ok: false, error: "question_required" };
    if (mcpRun) return { ok: false, error: "mcp_busy" };

    let freshPageReset = false;
    if (
      isFreshConversationPage(readBodyText()) &&
      (mcp.googleTurns > 0 || mcp.sessionTurn > 0 || Boolean(mcp.catalogSentHash))
    ) {
      resetMcpThreadTracking();
      mcp.sessionId = createSessionId();
      mcp.sessionActive = true;
      savePersistedSession();
      freshPageReset = true;
    }

    if (!mcp.sessionId) mcp.sessionId = createSessionId();
    mcp.sessionActive = true;
    savePersistedSession();

    const run = { aborted: false };
    mcpRun = run;
    let lastSendResult = { readyMarkerHit: false, elapsedMs: 0 };
    let lastAttemptElapsedMs = 0;
    let promptStepRetried = false;
    let resultStepRetried = false;
    let lastThreadHeavy = false;
    setMcpPhase("preparing", {
      round: 0,
      lastError: "",
      lastTool: "",
      lastAnswer: "",
      lastQuestion: cleanQuestion,
      lastResultChars: 0,
      lastTruncated: false,
      lastSpillPath: "",
    });

    try {
      if (mcp.contextInvalidated) throw new Error("context_invalidated");
      reportMcpEvent({
        type: "turn_start",
        phase: "preparing",
        sessionId: mcp.sessionId,
        googleTurns: mcp.googleTurns,
        sessionTurn: mcp.sessionTurn,
        freshPageReset,
      });
      const toolsReply = await sendRuntimeMessageAsync({
        type: "web-planner:mcp-tools",
        sessionId: mcp.sessionId,
        clientVersion: api.version,
      });
      if (!toolsReply || toolsReply.ok !== true) {
        if (mcp.contextInvalidated || isContextInvalidatedError(toolsReply?.error)) {
          markMcpContextInvalidated();
          throw new Error("context_invalidated");
        }
        throw new Error(`mcp_tools_unavailable:${toolsReply?.error || "unknown"}`);
      }
      if (typeof toolsReply.includeWrites === "boolean") mcp.allowWrites = toolsReply.includeWrites;
      const tools = Array.isArray(toolsReply.tools) ? toolsReply.tools : [];
      mcp.toolCount = Number(toolsReply.count) || tools.length;
      mcp.toolsHash = String(toolsReply.toolsHash || "");
      const serverContext = String(toolsReply.serverContext || "");
      const sessionRecap = String(toolsReply.sessionRecap || "");
      const toolNames = new Set(tools.map(tool => String(tool?.name || "")));
      updateMcpStatusBar();

      const needFullCatalog =
        !mcp.catalogSentHash ||
        mcp.catalogSentHash !== mcp.toolsHash ||
        mcp.sessionTurn - mcp.lastCatalogTurn >= MCP_CATALOG_REFRESH_TURNS;

      let bundle = needFullCatalog
        ? buildMcpFirstPrompt(cleanQuestion, tools, { serverContext, sessionRecap })
        : buildMcpFollowupPrompt(cleanQuestion, tools, { serverContext, sessionRecap });
      let toolRounds = 0;
      const turnIndex = mcp.sessionTurn;
      let resultStepInfo = null;

      for (;;) {
        if (run.aborted) throw new Error("stopped");
        setMcpPhase("sending");
        const priorGoogleTurns = mcp.googleTurns;
        const priorContextChars = mcp.contextChars;
        const threadHeavy = priorGoogleTurns >= 4 || priorContextChars >= 5000;
        lastThreadHeavy = threadHeavy;
        const attemptStartedAt = Date.now();
        lastAttemptElapsedMs = 0;

        let answerText = null;
        try {
          reportMcpEvent({
            type: "prompt_sent",
            phase: "sending",
            sessionId: mcp.sessionId,
            promptChars: bundle.prompt.length,
            attachmentsCount: (bundle.attachments || []).length,
            needFullCatalog,
            includeWrites: mcp.allowWrites,
            googleTurns: mcp.googleTurns,
            writeIntent: hasWriteIntent(cleanQuestion),
          });
          const sendResult = await sendMcpPrompt(bundle.prompt, bundle.attachments || [], run, toolNames, {
            ackTimeoutMs: promptStepRetried ? 8000 : 20000,
          });
          answerText = sendResult.text;
          mcp.retrying = false;
          lastSendResult = {
            readyMarkerHit: Boolean(sendResult.readyMarkerHit),
            elapsedMs: Number(sendResult.elapsedMs) || 0,
          };
        } catch (error) {
          lastAttemptElapsedMs = Date.now() - attemptStartedAt;
          const message = String(error?.message || error);
          if (/^file_/.test(message) && Array.isArray(bundle.attachments) && bundle.attachments.length > 0) {
            if (resultStepInfo) {
              resultStepRetried = true;
              bundle = buildMcpResultPrompt({ ...resultStepInfo, allowAttachments: false, forceAttachment: true });
            } else if (promptStepRetried) {
              bundle = buildMcpDegradedFirstPrompt(cleanQuestion, tools, { allowAttachments: false });
            } else {
              promptStepRetried = true;
              bundle = buildMcpFirstPrompt(cleanQuestion, tools, { coreOnly: true, allowAttachments: false });
            }
            mcp.retrying = true;
            reportMcpEvent({
              type: "turn_retry",
              phase: "sending",
              sessionId: mcp.sessionId,
              retried: true,
              threadHeavy,
              retryReason: "file_fallback",
              promptChars: bundle.prompt.length,
              attachmentsCount: (bundle.attachments || []).length,
              googleTurns: mcp.googleTurns,
            });
            updateMcpStatusBar();
            continue;
          }
          if (message !== "refused") throw error;

          if (resultStepInfo) {
            const resultChars = String(resultStepInfo.text || "").length;
            const usedAttachment = Array.isArray(bundle.attachments) && bundle.attachments.length > 0;
            if (!resultStepRetried && !usedAttachment && resultChars > 400) {
              resultStepRetried = true;
              bundle = buildMcpResultPrompt({ ...resultStepInfo, forceAttachment: true });
              mcp.retrying = true;
              reportMcpEvent({
                type: "turn_retry",
                phase: "sending",
                sessionId: mcp.sessionId,
                retried: true,
                threadHeavy,
                retryReason: "result_refusal",
                promptChars: bundle.prompt.length,
                attachmentsCount: (bundle.attachments || []).length,
                googleTurns: mcp.googleTurns,
              });
              updateMcpStatusBar();
              continue;
            }
            throw new Error("refused_result");
          }

          if (!promptStepRetried) {
            promptStepRetried = true;
            mcp.retrying = true;
            bundle = buildMcpDegradedFirstPrompt(cleanQuestion, tools, { serverContext, sessionRecap });
            reportMcpEvent({
              type: "turn_retry",
              phase: "sending",
              sessionId: mcp.sessionId,
              retried: true,
              threadHeavy,
              retryReason: "platform_refusal",
              promptChars: bundle.prompt.length,
              attachmentsCount: (bundle.attachments || []).length,
              googleTurns: mcp.googleTurns,
            });
            updateMcpStatusBar();
            continue;
          }
          throw new Error(threadHeavy ? "refused_context" : "refused");
        }
        if (run.aborted) throw new Error("stopped");

        const call = parseMcpToolCall(answerText, toolNames);
        const answerChars = String(answerText || "").length;
        const modelRefusal = !call && toolRounds === 0 && detectModelLocalRefusal(answerText);

        if (modelRefusal) {
          reportMcpEvent({
            type: "model_refusal",
            phase: "sending",
            sessionId: mcp.sessionId,
            googleTurns: mcp.googleTurns,
            sessionTurn: mcp.sessionTurn,
            modelRefusal: true,
            refusalKind: "model_local_access",
            answerChars,
            readyMarkerHit: lastSendResult.readyMarkerHit,
            elapsedMs: lastSendResult.elapsedMs,
            toolRounds,
          });
          if (!promptStepRetried) {
            promptStepRetried = true;
            mcp.retrying = true;
            bundle = buildMcpDegradedFirstPrompt(cleanQuestion, tools, { serverContext, sessionRecap });
            reportMcpEvent({
              type: "turn_retry",
              phase: "sending",
              sessionId: mcp.sessionId,
              retried: true,
              threadHeavy,
              retryReason: "model_refusal",
              promptChars: bundle.prompt.length,
              attachmentsCount: (bundle.attachments || []).length,
              googleTurns: mcp.googleTurns,
            });
            updateMcpStatusBar();
            continue;
          }
          mcp.lastAnswer = answerText;
          mcp.sessionTurn = turnIndex + 1;
          savePersistedSession();
          setMcpPhase("done");
          reportMcpEvent({
            type: "turn_done",
            phase: "done",
            sessionId: mcp.sessionId,
            googleTurns: mcp.googleTurns,
            sessionTurn: mcp.sessionTurn,
            toolRounds,
            answerChars,
            readyMarkerHit: lastSendResult.readyMarkerHit,
            modelRefusal: true,
            elapsedMs: lastSendResult.elapsedMs,
          });
          return { ok: true, answer: answerText, rounds: toolRounds, modelRefusal: true, sessionId: mcp.sessionId };
        }

        // 拿到任何有效回复（含工具调用 JSON）就立刻记下全量目录已发送，
        // 避免拒答/中断后下一句重复注入 2,000+ 字的大目录。
        if (needFullCatalog) {
          mcp.catalogSentHash = mcp.toolsHash;
          mcp.lastCatalogTurn = turnIndex;
          savePersistedSession();
        }

        if (!call) {
          mcp.lastAnswer = answerText;
          mcp.sessionTurn = turnIndex + 1;
          savePersistedSession();
          setMcpPhase("done");
          reportMcpEvent({
            type: "turn_done",
            phase: "done",
            sessionId: mcp.sessionId,
            googleTurns: mcp.googleTurns,
            sessionTurn: mcp.sessionTurn,
            toolRounds,
            answerChars,
            readyMarkerHit: lastSendResult.readyMarkerHit,
            modelRefusal: false,
            elapsedMs: lastSendResult.elapsedMs,
          });
          return { ok: true, answer: answerText, rounds: toolRounds, sessionId: mcp.sessionId };
        }
        if (toolRounds >= MCP_MAX_TOOL_ROUNDS) {
          mcp.lastAnswer = answerText;
          mcp.lastError = "round_budget_exhausted";
          mcp.sessionTurn = turnIndex + 1;
          savePersistedSession();
          setMcpPhase("done");
          reportMcpEvent({
            type: "turn_done",
            phase: "done",
            sessionId: mcp.sessionId,
            googleTurns: mcp.googleTurns,
            sessionTurn: mcp.sessionTurn,
            toolRounds,
            answerChars,
            readyMarkerHit: lastSendResult.readyMarkerHit,
            modelRefusal: false,
            elapsedMs: lastSendResult.elapsedMs,
          });
          return { ok: true, answer: answerText, rounds: toolRounds, exhausted: true, sessionId: mcp.sessionId };
        }

        toolRounds += 1;
        setMcpPhase("calling", { round: toolRounds, lastTool: call.name });
        const callReply = await sendRuntimeMessageAsync({
          type: "web-planner:mcp-call",
          name: call.name,
          arguments: call.arguments,
          sessionId: mcp.sessionId,
        });
        if (run.aborted) throw new Error("stopped");

        const normalized = normalizeMcpCallReply(callReply);
        mcp.lastResultChars = normalized.chars;
        mcp.lastTruncated = normalized.truncated;
        mcp.lastSpillPath = normalized.spillPath || "";
        resultStepInfo = {
          round: toolRounds,
          name: call.name,
          text: normalized.text,
          question: cleanQuestion,
          isError: normalized.isError,
          lastRound: toolRounds >= MCP_MAX_TOOL_ROUNDS,
          spillPath: normalized.spillPath || "",
        };
        resultStepRetried = false;
        bundle = buildMcpResultPrompt(resultStepInfo);
      }
    } catch (error) {
      const message = String(error?.message || error);
      const refusalKind =
        message === "refused" || message === "refused_context" || message === "refused_result" ? message : "";
      reportMcpEvent({
        type: "turn_error",
        phase: "error",
        error: message,
        sessionId: mcp.sessionId,
        googleTurns: mcp.googleTurns,
        refusalKind,
        retried: promptStepRetried || resultStepRetried,
        threadHeavy: lastThreadHeavy,
        elapsedMs: lastAttemptElapsedMs || lastSendResult.elapsedMs,
      });
      if (message === "stopped" || run.aborted) {
        setMcpPhase("stopped");
        return { ok: false, error: "stopped" };
      }
      setMcpPhase("error", { lastError: message });
      return { ok: false, error: message };
    } finally {
      mcpRun = null;
      mcp.retrying = false;
      mcp.updatedAt = Date.now();
      updateMcpStatusBar();
    }
  }

  function isMcpSendControl(target) {
    if (!target || typeof target.closest !== "function") return false;
    const button = target.closest("button,[role=button]");
    if (!button) return false;
    return isSendButtonElement(button);
  }

  function tryInterceptComposerSubmission(event, composer) {
    const rawQuestion = String(composer?.value || "").trim();
    if (!rawQuestion) return false;
    const cmd = parseMcpCommand(rawQuestion);
    if (!cmd.isCommand && !isSessionLive()) return false;

    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();

    if (cmd.action === "activate") {
      setComposerValue(composer, "");
      setMcpSessionActive(true);
      return true;
    }
    if (cmd.action === "deactivate") {
      setComposerValue(composer, "");
      setMcpSessionActive(false);
      return true;
    }
    if (cmd.action === "reset") {
      setComposerValue(composer, "");
      void resetMcpSession({ keepActive: true });
      return true;
    }
    void runMcpTurn(rawQuestion);
    return true;
  }

  function handleMcpClickCapture(event) {
    if (!mcp.enabled || internalSendDepth > 0) return;
    if (event?.isTrusted === false) return;
    if (!isMcpSendControl(event.target)) return;
    const composer = findComposer();
    if (!composer) return;
    tryInterceptComposerSubmission(event, composer);
  }

  function handleMcpKeydownCapture(event) {
    if (!mcp.enabled || internalSendDepth > 0) return;
    if (event?.isTrusted === false) return;
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const composer = findComposer(event.target);
    if (!composer || event.target !== composer) return;
    tryInterceptComposerSubmission(event, composer);
  }

  function installMcpInterceptors() {
    if (typeof document.addEventListener !== "function") return;
    document.addEventListener("click", handleMcpClickCapture, true);
    document.addEventListener("keydown", handleMcpKeydownCapture, true);
  }

  function handleIncomingMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "web-planner:state") applyBridgeState(message);
    if (message.type === "web-planner:tools-changed") {
      mcp.catalogSentHash = "";
      savePersistedSession();
    }
  }

  function applyMcpSettingsFromStorage() {
    try {
      if (!chrome?.storage?.local?.get) return;
      chrome.storage.local.get(
        {
          webPlannerMcpEnabled: true,
          webPlannerMcpAutoStart: false,
          webPlannerMcpWrites: false,
        },
        stored => {
          mcp.enabled = Boolean(stored?.webPlannerMcpEnabled);
          mcp.autoStart = Boolean(stored?.webPlannerMcpAutoStart);
          mcp.allowWrites = Boolean(stored?.webPlannerMcpWrites);
          updateMcpStatusBar();
        }
      );
      if (chrome.storage.onChanged?.addListener) {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName && areaName !== "local") return;
          if (changes?.webPlannerMcpEnabled) {
            mcp.enabled = Boolean(changes.webPlannerMcpEnabled.newValue);
            updateMcpStatusBar();
          }
          if (changes?.webPlannerMcpAutoStart) {
            mcp.autoStart = Boolean(changes.webPlannerMcpAutoStart.newValue);
            updateMcpStatusBar();
          }
          if (changes?.webPlannerMcpWrites) {
            mcp.allowWrites = Boolean(changes.webPlannerMcpWrites.newValue);
            mcp.catalogSentHash = "";
            savePersistedSession();
          }
        });
      }
    } catch {}
  }

  const api = {
    version: "0.5.1",
    describePage,
    findComposer,
    findSendButton,
    getState: () => bridgeState,
    getMcpState: () => ({ ...mcp, running: Boolean(mcpRun) }),
    setMcpEnabled: value => {
      mcp.enabled = Boolean(value);
      updateMcpStatusBar();
      return mcp.enabled;
    },
    setMcpAutoStart: value => {
      mcp.autoStart = Boolean(value);
      updateMcpStatusBar();
      return mcp.autoStart;
    },
    setMcpSessionActive,
    resetMcpSession,
    startNewMcpConversation,
    setMcpAllowWrites: value => {
      mcp.allowWrites = Boolean(value);
      return mcp.allowWrites;
    },
    parseMcpCommand,
    runMcpTurn,
    stopMcpTurn,
    parseMcpToolCall,
    repairLooseJsonEscapes,
    repairWindowsPathJsonEscapes,
    buildMcpFirstPrompt,
    buildMcpFollowupPrompt,
    buildMcpDegradedFirstPrompt,
    buildMcpResultPrompt,
    formatMcpToolCatalog,
    formatWorkspaceContext,
    selectPromptTools,
    isFreshConversationPage,
    detectRefusal,
    detectModelLocalRefusal,
    hasWriteIntent,
    extractReplyFromBodyText,
    looksIncompleteMcpPayload,
  };
  globalThis.__localMcpWebPlanner = api;

  let portReconnectTimer = null;

  function connectContentPort() {
    let port = null;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch (error) {
      if (isContextInvalidatedError(error)) markMcpContextInvalidated();
      return;
    }
    port.onMessage.addListener(message => {
      handleIncomingMessage(message);
    });
    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        const lastError = chrome.runtime?.lastError;
        if (isContextInvalidatedError(lastError)) {
          markMcpContextInvalidated();
          return;
        }
        if (portReconnectTimer) return;
        portReconnectTimer = setTimeout(() => {
          portReconnectTimer = null;
          connectContentPort();
        }, 1000);
      });
    }
    try {
      port.postMessage({ type: "web-planner:content-ready", page: describePage() });
    } catch (error) {
      if (isContextInvalidatedError(error)) markMcpContextInvalidated();
    }
  }

  try {
    loadPersistedSession();
    connectContentPort();
    installMcpInterceptors();
    applyMcpSettingsFromStorage();
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "web-planner:ping") {
        sendResponse({ ok: true, page: describePage(), mcp: api.getMcpState() });
      }
      handleIncomingMessage(message);
      return false;
    });
  } catch {
    // Running outside the extension context (for example a page probe): the
    // DOM helper and MCP API above are still available globally.
  }
})();
