const endpointInput = document.getElementById("endpoint");
const codeInput = document.getElementById("code");
const statusNode = document.getElementById("status");
const connPill = document.getElementById("connPill");
const pairButton = document.getElementById("pair");
const connectButton = document.getElementById("connect");
const disconnectButton = document.getElementById("disconnect");
const mcpEnabledInput = document.getElementById("mcpEnabled");
const mcpAutoStartInput = document.getElementById("mcpAutoStart");
const mcpWritesInput = document.getElementById("mcpWrites");
const mcpStatusNode = document.getElementById("mcpStatus");
const mcpRefreshButton = document.getElementById("mcpRefresh");
const mcpResetSessionButton = document.getElementById("mcpResetSession");
const mcpToolListNode = document.getElementById("mcpToolList");
const extVersionNode = document.getElementById("extVersion");

const STORAGE_KEYS = {
  endpoint: "webPlannerEndpoint",
  token: "webPlannerToken",
  mcpEnabled: "webPlannerMcpEnabled",
  mcpAutoStart: "webPlannerMcpAutoStart",
  mcpWrites: "webPlannerMcpWrites",
};

const ERROR_TEXT = {
  code_invalid: "请输入 6 位配对码",
  code_required: "请输入 6 位配对码",
  endpoint_invalid: "请填写本机 LocalMCP 地址（127.0.0.1 或 localhost）",
  fetch_failed: "无法连接 LocalMCP，请确认服务已启动",
  invalid_or_expired_code: "配对码无效或已过期，请在 LocalMCP 设置页重新生成",
  loopback_only: "只能连接本机 LocalMCP",
  redeem_failed: "配对失败，请重试",
  not_paired: "未配对：请先输入 6 位配对码",
  token_revoked: "配对凭证已失效，请重新配对",
  socket_error: "WebSocket 连接失败",
  reconnect_failed: "连接失败，请检查 LocalMCP 是否在运行",
};

function setStatus(text) {
  if (statusNode) statusNode.textContent = text;
}

function renderExtensionVersion() {
  if (!extVersionNode) return;
  try {
    const version = String(chrome.runtime.getManifest().version || "").trim();
    if (version) extVersionNode.textContent = `v${version}`;
  } catch {}
}

function setMcpStatus(text) {
  if (mcpStatusNode) mcpStatusNode.textContent = text;
}

function errorText(code) {
  return ERROR_TEXT[code] || `操作失败：${code || "unknown"}`;
}

function describeState(state) {
  if (!state) return { text: "未连接", pill: "未连接", state: "disconnected" };
  if (state.connected || state.phase === "connected") {
    return { text: "已连接本机 LocalMCP", pill: "已连接", state: "connected" };
  }
  if (state.phase === "connecting") {
    return { text: "正在连接…", pill: "连接中", state: "disconnected" };
  }
  if (state.phase === "error") {
    return { text: errorText(state.lastError || "unknown"), pill: "异常", state: "error" };
  }
  if (state.lastError === "not_paired" || state.lastError === "token_revoked") {
    return { text: errorText(state.lastError), pill: "未配对", state: "disconnected" };
  }
  if (Number(state.reconnectAttempt) > 0) {
    return { text: "连接已断开，正在重连…", pill: "重连中", state: "disconnected" };
  }
  return { text: "未连接", pill: "未连接", state: "disconnected" };
}

function applyState(state) {
  const info = describeState(state);
  setStatus(info.text);
  if (connPill) {
    connPill.textContent = info.pill;
    connPill.setAttribute("data-state", info.state);
  }
}

function renderToolList(tools) {
  if (!mcpToolListNode) return;
  mcpToolListNode.textContent = "";
  const list = Array.isArray(tools) ? tools : [];
  if (!list.length) {
    const empty = document.createElement("span");
    empty.className = "status-line";
    empty.textContent = "暂无已挂载工具";
    mcpToolListNode.appendChild(empty);
    return;
  }
  for (const tool of list) {
    const chip = document.createElement("span");
    chip.className = "tool-chip";
    chip.setAttribute("data-write", tool.readOnly ? "false" : "true");
    chip.textContent = String(tool.name || "");
    if (tool.description) chip.title = String(tool.description);
    mcpToolListNode.appendChild(chip);
  }
}

async function refreshMcpStatus() {
  if (!mcpEnabledInput?.checked) {
    setMcpStatus("桥接已暂停");
    renderToolList([]);
    return;
  }
  try {
    const [statusResult, toolsResult] = await Promise.all([
      chrome.runtime.sendMessage({ type: "web-planner:mcp-status" }),
      chrome.runtime.sendMessage({ type: "web-planner:mcp-tools" }),
    ]);
    if (!statusResult?.ok) {
      setMcpStatus(`未连接 LocalMCP：${errorText(statusResult?.error || "unknown")}`);
      renderToolList([]);
      return;
    }
    const mounted = toolsResult?.ok ? Number(toolsResult.count) || 0 : Number(statusResult.readOnlyToolCount) || 0;
    const total = Number(statusResult.totalToolCount) || 0;
    const sessions = Number(statusResult.activeSessions) || 0;
    const modeLabel = mcpWritesInput?.checked ? "含写操作" : "只读";
    const sessionText = sessions > 0 ? ` · ${sessions} 个活跃会话` : "";
    setMcpStatus(`已挂载 ${mounted}/${total} 个工具（${modeLabel}）${sessionText}`);
    renderToolList(toolsResult?.ok ? toolsResult.tools : []);
  } catch (error) {
    setMcpStatus(`读取状态失败：${error?.message || error}`);
  }
}

async function loadMcpSettings() {
  try {
    const stored = await chrome.storage.local.get({
      [STORAGE_KEYS.mcpEnabled]: true,
      [STORAGE_KEYS.mcpAutoStart]: false,
      [STORAGE_KEYS.mcpWrites]: false,
    });
    if (mcpEnabledInput) mcpEnabledInput.checked = Boolean(stored[STORAGE_KEYS.mcpEnabled]);
    if (mcpAutoStartInput) mcpAutoStartInput.checked = Boolean(stored[STORAGE_KEYS.mcpAutoStart]);
    if (mcpWritesInput) mcpWritesInput.checked = Boolean(stored[STORAGE_KEYS.mcpWrites]);
    await refreshMcpStatus();
  } catch {}
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    [STORAGE_KEYS.endpoint]: "http://127.0.0.1:20549",
    [STORAGE_KEYS.token]: "",
  });
  if (endpointInput) endpointInput.value = stored[STORAGE_KEYS.endpoint];
}

if (mcpEnabledInput) {
  mcpEnabledInput.addEventListener("change", async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.mcpEnabled]: Boolean(mcpEnabledInput.checked) });
    setMcpStatus(mcpEnabledInput.checked ? "已开启，正在读取工具清单…" : "桥接已暂停");
    await refreshMcpStatus();
  });
}

if (mcpAutoStartInput) {
  mcpAutoStartInput.addEventListener("change", async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.mcpAutoStart]: Boolean(mcpAutoStartInput.checked) });
  });
}

if (mcpWritesInput) {
  mcpWritesInput.addEventListener("change", async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.mcpWrites]: Boolean(mcpWritesInput.checked) });
    await refreshMcpStatus();
  });
}

if (mcpRefreshButton) {
  mcpRefreshButton.addEventListener("click", () => void refreshMcpStatus());
}

if (mcpResetSessionButton) {
  mcpResetSessionButton.addEventListener("click", async () => {
    mcpResetSessionButton.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "web-planner:mcp-clear-session" });
      if (!result?.ok) {
        setMcpStatus(`清空失败：${errorText(result?.error || "unknown")}`);
        return;
      }
      await refreshMcpStatus();
    } catch (error) {
      setMcpStatus(`清空失败：${error?.message || error}`);
    } finally {
      mcpResetSessionButton.disabled = false;
    }
  });
}

pairButton?.addEventListener("click", async () => {
  const endpoint = endpointInput.value.trim().replace(/\/+$/, "");
  const code = codeInput.value.trim();
  if (!/^\d{6}$/.test(code)) {
    setStatus("请输入 6 位配对码");
    return;
  }
  setStatus("正在配对…");
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:pair", endpoint, code });
    if (!result?.ok) {
      setStatus(errorText(result?.error));
      return;
    }
    codeInput.value = "";
    applyState(result);
    await refreshMcpStatus();
  } catch (error) {
    setStatus(`配对失败：${error?.message || error}`);
  }
});

connectButton?.addEventListener("click", async () => {
  try {
    await chrome.storage.local.set({
      [STORAGE_KEYS.endpoint]: endpointInput.value.trim().replace(/\/+$/, ""),
    });
    const result = await chrome.runtime.sendMessage({ type: "web-planner:connect" });
    if (result?.ok) applyState(result);
    else setStatus(errorText(result?.error));
    await refreshMcpStatus();
  } catch (error) {
    setStatus(`连接失败：${error?.message || error}`);
  }
});

disconnectButton?.addEventListener("click", async () => {
  try {
    const result = await chrome.runtime.sendMessage({ type: "web-planner:disconnect" });
    applyState(result || { connected: false, phase: "disconnected" });
  } catch (error) {
    setStatus(`断开失败：${error?.message || error}`);
  }
});

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === "web-planner:state") {
    applyState(message);
    if (message.connected) void refreshMcpStatus();
  }
  if (message?.type === "web-planner:tools-changed") {
    void refreshMcpStatus();
  }
});

loadSettings().then(async () => {
  try {
    const state = await chrome.runtime.sendMessage({ type: "web-planner:get-state" });
    if (state) applyState(state);
  } catch {}
});
renderExtensionVersion();
void loadMcpSettings();
