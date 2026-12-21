/**
 * LocalMCP Google AI Mode - MV3 service worker.
 *
 * Owns pairing-code redemption, persistent token storage, the loopback
 * WebSocket (with keepalive heartbeat and self-healing reconnects), and
 * loopback HTTP calls to LocalMCP's /api/web-planner/mcp/* endpoints.
 * The popup and content scripts talk only through extension messaging;
 * pairing tokens never leave chrome.storage.local.
 */

const DEFAULT_ENDPOINT = "http://127.0.0.1:20549";
const PORT_NAME = "localmcp-web-planner";
const ALARM_NAME = "web-planner-reconnect";
const STORAGE_KEYS = {
  endpoint: "webPlannerEndpoint",
  token: "webPlannerToken",
  mcpEnabled: "webPlannerMcpEnabled",
  mcpAutoStart: "webPlannerMcpAutoStart",
  mcpWrites: "webPlannerMcpWrites",
};
const MAX_RECONNECT_ATTEMPTS = 8;
const HEARTBEAT_INTERVAL_MS = 25000;
const EXTENSION_VERSION = chrome.runtime?.getManifest?.()?.version || "0.0.0";

let socket = null;
let phase = "disconnected"; // disconnected | connecting | connected | error
let lastError = "";
let reconnectAttempt = 0;
let reconnectTimer = null;
let heartbeatTimer = null;
let lastPongAt = 0;
let manualDisconnect = false;
const ports = new Set();

function getStateSnapshot() {
  return { connected: phase === "connected", phase, lastError, reconnectAttempt };
}

function stateMessage() {
  return { type: "web-planner:state", ...getStateSnapshot() };
}

function sendRuntimeMessage(message) {
  try {
    const pending = chrome.runtime.sendMessage(message);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch {}
}

function broadcast(message) {
  for (const port of ports) {
    try {
      port.postMessage(message);
    } catch {}
  }
  sendRuntimeMessage(message);
}

function broadcastState() {
  broadcast(stateMessage());
}

function sendWsMessage(payload) {
  if (!socket || socket.readyState !== 1) return { ok: false, error: "not_connected" };
  try {
    socket.send(JSON.stringify(payload));
    return { ok: true };
  } catch {
    return { ok: false, error: "send_failed" };
  }
}

function normalizeEndpoint(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (url.protocol !== "http:") return "";
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return "";
    return url.origin;
  } catch {
    return "";
  }
}

function buildWebSocketUrl(endpoint, token) {
  const url = new URL(endpoint);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/web-planner/ws";
  url.search = `?token=${encodeURIComponent(token)}`;
  return url.toString();
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({
    [STORAGE_KEYS.endpoint]: DEFAULT_ENDPOINT,
    [STORAGE_KEYS.token]: "",
  });
  return {
    endpoint: String(stored[STORAGE_KEYS.endpoint] || DEFAULT_ENDPOINT),
    token: String(stored[STORAGE_KEYS.token] || ""),
  };
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearHeartbeatTimer() {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function scheduleHeartbeat() {
  clearHeartbeatTimer();
  if (!socket || socket.readyState !== 1) return;
  heartbeatTimer = setTimeout(() => {
    heartbeatTimer = null;
    if (!socket || socket.readyState !== 1) return;
    sendWsMessage({ type: "ping", at: Date.now() });
    scheduleHeartbeat();
  }, HEARTBEAT_INTERVAL_MS);
}

function scheduleReconnect() {
  if (manualDisconnect || reconnectTimer) return;
  if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
    phase = "error";
    lastError = "reconnect_failed";
    broadcastState();
    return;
  }
  const delayMs = Math.min(30000, 1000 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delayMs);
}

async function connect() {
  const { endpoint, token } = await loadSettings();
  if (!token) {
    phase = "disconnected";
    lastError = "not_paired";
    broadcastState();
    return { ok: false, error: "not_paired", ...getStateSnapshot() };
  }

  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) {
    phase = "error";
    lastError = "endpoint_invalid";
    broadcastState();
    return { ok: false, error: "endpoint_invalid", ...getStateSnapshot() };
  }

  if (socket && socket.readyState <= 1) {
    return { ok: true, ...getStateSnapshot() };
  }

  clearReconnectTimer();
  clearHeartbeatTimer();
  manualDisconnect = false;
  phase = "connecting";
  lastError = "";
  broadcastState();

  let ws = null;
  try {
    ws = new WebSocket(buildWebSocketUrl(cleanEndpoint, token));
  } catch (error) {
    phase = "error";
    lastError = String(error?.message || error);
    broadcastState();
    return { ok: false, error: lastError, ...getStateSnapshot() };
  }
  socket = ws;

  ws.addEventListener("open", () => {
    if (socket !== ws) return;
    phase = "connected";
    lastError = "";
    reconnectAttempt = 0;
    lastPongAt = Date.now();
    broadcastState();
    scheduleHeartbeat();
  });
  ws.addEventListener("message", event => {
    if (socket !== ws) return;
    let message = null;
    try {
      message = JSON.parse(String(event.data || ""));
    } catch {
      return;
    }
    if (message?.type === "pong") {
      lastPongAt = Date.now();
      return;
    }
    if (message?.type === "web-planner:tools-changed") {
      broadcast({
        type: "web-planner:tools-changed",
        toolsHash: String(message.toolsHash || ""),
        at: Number(message.at) || Date.now(),
      });
    }
    broadcast({ type: "web-planner:server-message", message });
  });
  ws.addEventListener("close", event => {
    if (socket !== ws) return;
    clearHeartbeatTimer();
    socket = null;
    phase = "disconnected";
    if (Number(event?.code) === 4001) {
      lastError = "token_revoked";
      broadcastState();
      return;
    }
    broadcastState();
    scheduleReconnect();
  });
  ws.addEventListener("error", () => {
    if (socket !== ws) return;
    lastError = "socket_error";
  });

  return { ok: true, ...getStateSnapshot() };
}

function disconnect() {
  manualDisconnect = true;
  clearReconnectTimer();
  clearHeartbeatTimer();
  const ws = socket;
  socket = null;
  if (ws) {
    try {
      ws.close();
    } catch {}
  }
  phase = "disconnected";
  lastError = "";
  reconnectAttempt = 0;
  broadcastState();
  return { ok: true, ...getStateSnapshot() };
}

async function pairWithCode(endpoint, code) {
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };
  const cleanCode = String(code || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) return { ok: false, error: "code_invalid" };

  let response = null;
  try {
    response = await fetch(`${cleanEndpoint}/api/web-planner/pair/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: cleanCode }),
      cache: "no-store",
    });
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok || !result?.token) {
    return { ok: false, error: String(result?.error || "redeem_failed") };
  }

  await chrome.storage.local.set({
    [STORAGE_KEYS.endpoint]: cleanEndpoint,
    [STORAGE_KEYS.token]: String(result.token),
  });

  if (socket) {
    try {
      socket.close();
    } catch {}
    socket = null;
  }
  clearReconnectTimer();
  clearHeartbeatTimer();
  reconnectAttempt = 0;
  await connect();
  return {
    ok: true,
    ...getStateSnapshot(),
    expiresInMs: Number(result.expiresInMs) || 0,
  };
}

function maybeHealSocketAfterHttpSuccess() {
  if (manualDisconnect || phase === "connected" || phase === "connecting") return;
  loadSettings()
    .then(({ token }) => {
      if (!token || manualDisconnect || phase === "connected" || phase === "connecting") return;
      reconnectAttempt = 0;
      void connect();
    })
    .catch(() => {});
}

async function requestWebPlannerJson(pathname, init = {}) {
  const { endpoint } = await loadSettings();
  const cleanEndpoint = normalizeEndpoint(endpoint);
  if (!cleanEndpoint) return { ok: false, error: "endpoint_invalid" };

  let response = null;
  try {
    response = await fetch(`${cleanEndpoint}${pathname}`, { cache: "no-store", ...init });
  } catch {
    return { ok: false, error: "fetch_failed" };
  }

  let result = null;
  try {
    result = await response.json();
  } catch {}
  if (!response.ok || !result?.ok) {
    return { ok: false, error: String(result?.error || "mcp_request_failed"), status: response.status };
  }
  maybeHealSocketAfterHttpSuccess();
  return result;
}

async function readMcpWritePolicy() {
  try {
    const stored = await chrome.storage.local.get({ [STORAGE_KEYS.mcpWrites]: false });
    return Boolean(stored[STORAGE_KEYS.mcpWrites]);
  } catch {
    return false;
  }
}

async function getMcpTools(sessionId = "", clientVersion = "") {
  const allowWrites = await readMcpWritePolicy();
  const params = new URLSearchParams();
  if (allowWrites) params.set("writes", "1");
  const cleanSessionId = String(sessionId || "").trim();
  if (cleanSessionId) params.set("sessionId", cleanSessionId);
  const cleanClientVersion = String(clientVersion || "").trim() || EXTENSION_VERSION;
  if (cleanClientVersion) params.set("cv", cleanClientVersion);
  const query = params.toString();
  return requestWebPlannerJson(`/api/web-planner/mcp/tools${query ? `?${query}` : ""}`);
}

async function callMcpTool(name, args, sessionId = "") {
  const cleanName = String(name || "").trim();
  if (!cleanName) return { ok: false, error: "tool_name_required" };
  const cleanArgs = args === undefined || args === null ? {} : args;
  if (typeof cleanArgs !== "object" || Array.isArray(cleanArgs)) {
    return { ok: false, error: "arguments_must_be_object" };
  }
  const allowWrites = await readMcpWritePolicy();
  const cleanSessionId = String(sessionId || "").trim();
  return requestWebPlannerJson("/api/web-planner/mcp/call", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: cleanName,
      arguments: cleanArgs,
      allowWrites,
      ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
    }),
  });
}

async function clearMcpSession(sessionId = "") {
  const cleanSessionId = String(sessionId || "").trim();
  return requestWebPlannerJson("/api/web-planner/mcp/session/clear", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cleanSessionId ? { sessionId: cleanSessionId } : {}),
  });
}

async function getMcpStatus() {
  return requestWebPlannerJson("/api/web-planner/mcp/status");
}

async function reportMcpEvent(event) {
  const source = event && typeof event === "object" && !Array.isArray(event) ? event : {};
  const payload = { ...source };
  if (!String(payload.clientVersion || "").trim()) payload.clientVersion = EXTENSION_VERSION;
  try {
    return await requestWebPlannerJson("/api/web-planner/mcp/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, error: "report_failed" };
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== PORT_NAME) return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener(message => {
    if (message?.type === "web-planner:content-ready") {
      try {
        port.postMessage(stateMessage());
      } catch {}
    }
  });
  try {
    port.postMessage(stateMessage());
  } catch {}
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "web-planner:pair") {
    pairWithCode(message.endpoint, message.code).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:connect") {
    reconnectAttempt = 0;
    connect().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:disconnect") {
    sendResponse(disconnect());
    return false;
  }
  if (message?.type === "web-planner:get-state") {
    sendResponse({ ok: true, ...getStateSnapshot(), lastPongAt });
    return false;
  }
  if (message?.type === "web-planner:mcp-tools") {
    getMcpTools(message.sessionId, message.clientVersion).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-call") {
    callMcpTool(message.name, message.arguments, message.sessionId).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-clear-session") {
    clearMcpSession(message.sessionId).then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-status") {
    getMcpStatus().then(sendResponse);
    return true;
  }
  if (message?.type === "web-planner:mcp-event") {
    reportMcpEvent(message.event).then(sendResponse);
    return true;
  }
  return false;
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm?.name !== ALARM_NAME) return;
  if (manualDisconnect) return;
  if (phase === "connected" && socket && socket.readyState === 1) {
    sendWsMessage({ type: "ping", at: Date.now() });
    return;
  }
  if (phase === "connecting") return;
  reconnectAttempt = 0;
  void connect();
});

async function bootstrap() {
  try {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  } catch {}
  const { token } = await loadSettings();
  if (token) void connect();
}

if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => void bootstrap());
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => void bootstrap());
void bootstrap();
