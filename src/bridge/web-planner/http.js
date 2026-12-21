/**
 * Loopback HTTP + WebSocket surface for the LocalMCP Google AI Mode extension.
 *
 * Routes (all local-only):
 *   POST /api/web-planner/pair/issue       -> { ok, code, expiresInMs }
 *   POST /api/web-planner/pair/redeem      -> { ok, token, expiresInMs }   body: { code }
 *   GET  /api/web-planner/pair/verify      -> { ok, valid }                query: ?token=...
 *   GET  /api/web-planner/status           -> { ok, protocol, connections, pairedCount, localOrigin? }
 *   GET  /api/web-planner/mcp/tools        -> compact tool catalog + serverContext + sessionRecap
 *   POST /api/web-planner/mcp/call         -> { name, arguments, allowWrites?, sessionId? } -> registry.callTool
 *   GET  /api/web-planner/mcp/status       -> tool counts + stats + connections + localOrigin?
 *   POST /api/web-planner/mcp/event        -> content-script diagnostic metadata (whitelist only, ring 15)
 *   POST /api/web-planner/mcp/session/clear -> clear rolling server-side session recap
 *   WS   /api/web-planner/ws?token=...     -> keepalive + live tools-changed notifications
 */

import { acceptWebSocketUpgrade } from "../../core/ws-server.js";
import { sendJson } from "../../core/protocol.js";
import { WEB_PLANNER_MCP_PROTOCOL } from "./mcp-bridge.js";
import { createPairingStore, PAIR_CODE_TTL_MS, PAIR_TOKEN_TTL_MS } from "./pairing.js";

const WEB_PLANNER_PREFIX = "/api/web-planner/";
const MAX_JSON_BODY_BYTES = 8 * 1024;
const MAX_MCP_CALL_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MCP_EVENT_BODY_BYTES = 4096;

let bridgeState = createBridgeState();

function createBridgeState({ storePath = "" } = {}) {
  return { pairing: createPairingStore({ storePath }), sockets: new Set() };
}

export function initWebPlannerPairing({ storePath = "" } = {}) {
  bridgeState.pairing = createPairingStore({ storePath });
  return bridgeState.pairing;
}

export function revokeAllWebPlannerTokens() {
  bridgeState.pairing.revokeAll();
  for (const connection of [...bridgeState.sockets]) {
    try {
      connection.close?.(4001, "secret_rotated");
    } catch {}
  }
  bridgeState.sockets.clear();
}

export function getWebPlannerBridgeState() {
  return bridgeState;
}

export function resetWebPlannerBridgeForTests({ storePath = "" } = {}) {
  bridgeState = createBridgeState({ storePath });
}

function isLoopbackOnly(req, auth) {
  if (!auth?.isDirectLoopback?.(req) || !auth?.isLoopbackHostHeader?.(req)) return false;
  const origin = String(req.headers?.origin || "").trim().toLowerCase();
  if (origin.startsWith("chrome-extension://")) return true;
  return !auth?.hasCrossSiteWebOrigin?.(req);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let finished = false;

    req.on("data", chunk => {
      if (finished) return;
      size += chunk.length;
      if (size > maxBytes) {
        finished = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (finished) return;
      finished = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => {
      if (!finished) {
        finished = true;
        resolve(null);
      }
    });
  });
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  } catch {}
}

/**
 * Handle /api/web-planner/* HTTP requests. Returns true when handled.
 */
export async function handleWebPlannerRequest(req, res, url, { auth, mcpBridge, localOrigin = "" } = {}) {
  if (!url.pathname.startsWith(WEB_PLANNER_PREFIX)) return false;

  if (!isLoopbackOnly(req, auth)) {
    sendJson(res, 403, { ok: false, error: "loopback_only" });
    return true;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": String(req.headers?.origin || "*"),
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/pair/issue") {
    const code = bridgeState.pairing.issueCode();
    sendJson(res, 200, {
      ok: true,
      code,
      expiresInMs: PAIR_CODE_TTL_MS,
      ...(localOrigin ? { localOrigin } : {}),
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/pair/redeem") {
    const body = await readJsonBody(req);
    const code = body && typeof body.code === "string" ? body.code.trim() : "";
    if (!code) {
      sendJson(res, 400, { ok: false, error: "code_required" });
      return true;
    }
    const token = bridgeState.pairing.redeem(code);
    if (!token) {
      sendJson(res, 400, { ok: false, error: "invalid_or_expired_code" });
      return true;
    }
    sendJson(res, 200, { ok: true, token, expiresInMs: PAIR_TOKEN_TTL_MS });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/pair/verify") {
    const token = url.searchParams.get("token") || "";
    sendJson(res, 200, { ok: true, valid: bridgeState.pairing.verify(token) });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/status") {
    sendJson(res, 200, {
      ok: true,
      protocol: WEB_PLANNER_MCP_PROTOCOL,
      connections: bridgeState.sockets.size,
      pairedCount: bridgeState.pairing.tokenCount(),
      ...(localOrigin ? { localOrigin } : {}),
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/mcp/tools") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const includeWrites = url.searchParams.get("writes") === "1";
    const sessionId = url.searchParams.get("sessionId") || "";
    const clientVersion = url.searchParams.get("cv") || "";
    sendJson(res, 200, mcpBridge.listTools({ includeWrites, sessionId, clientVersion }));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/web-planner/mcp/status") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    sendJson(res, 200, {
      ...mcpBridge.status(),
      connections: bridgeState.sockets.size,
      pairedCount: bridgeState.pairing.tokenCount(),
      ...(localOrigin ? { localOrigin } : {}),
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/mcp/call") {
    if (!mcpBridge) {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const body = await readJsonBody(req, MAX_MCP_CALL_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return true;
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      sendJson(res, 400, { ok: false, error: "tool_name_required" });
      return true;
    }
    const args = body.arguments !== undefined ? body.arguments : body.args !== undefined ? body.args : {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      sendJson(res, 400, { ok: false, error: "arguments_must_be_object" });
      return true;
    }
    const allowWrites = body.allowWrites === true || url.searchParams.get("writes") === "1";
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : url.searchParams.get("sessionId") || "";
    const result = await mcpBridge.callTool(name, args, { allowWrites, sessionId });
    if (result?.error === "write_tool_blocked") {
      sendJson(res, 403, result);
    } else if (result?.error === "unknown_tool") {
      sendJson(res, 404, result);
    } else {
      sendJson(res, result?.ok ? 200 : 400, result);
    }
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/mcp/session/clear") {
    if (!mcpBridge || typeof mcpBridge.clearSession !== "function") {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const body = await readJsonBody(req);
    const sessionId = body && typeof body.sessionId === "string" ? body.sessionId : "";
    sendJson(res, 200, mcpBridge.clearSession(sessionId));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/web-planner/mcp/event") {
    if (!mcpBridge || typeof mcpBridge.recordEvent !== "function") {
      sendJson(res, 503, { ok: false, error: "mcp_bridge_unavailable" });
      return true;
    }
    const body = await readJsonBody(req, MAX_MCP_EVENT_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return true;
    }
    const recorded = mcpBridge.recordEvent(body);
    sendJson(res, 200, { ok: true, count: Number(recorded?.count) || 0 });
    return true;
  }

  sendJson(res, 404, { ok: false, error: "not_found" });
  return true;
}

/**
 * Handle the /api/web-planner/ws upgrade. Returns true when the path matched.
 */
export function handleWebPlannerUpgrade(req, socket, head, url, { auth } = {}) {
  if (url.pathname !== "/api/web-planner/ws") return false;

  if (!isLoopbackOnly(req, auth)) {
    rejectUpgrade(socket, "403 Forbidden");
    return true;
  }

  const token = url.searchParams.get("token") || "";
  if (!bridgeState.pairing.verify(token)) {
    rejectUpgrade(socket, "401 Unauthorized");
    return true;
  }

  const connection = acceptWebSocketUpgrade(req, socket, head, {
    onText(text, api) {
      let message = null;
      try {
        message = JSON.parse(String(text || ""));
      } catch {
        api.sendJson({ type: "error", error: "invalid_json" });
        return;
      }
      if (message?.type === "ping") {
        api.sendJson({ type: "pong", now: Date.now() });
        return;
      }
      if (message?.type === "hello") {
        api.sendJson({ type: "hello-ack", protocol: WEB_PLANNER_MCP_PROTOCOL });
        return;
      }
      api.sendJson({ type: "ack", echoType: String(message?.type || "") });
    },
    onClose() {
      bridgeState.sockets.delete(connection);
    },
  });

  if (!connection) return true;
  bridgeState.sockets.add(connection);
  connection.sendJson({ type: "hello", protocol: WEB_PLANNER_MCP_PROTOCOL });
  return true;
}

export function broadcastWebPlannerMessage(message) {
  const text = JSON.stringify(message);
  for (const connection of bridgeState.sockets) connection.sendText(text);
}

export function broadcastWebPlannerToolsChanged(toolsHash = "") {
  if (bridgeState.sockets.size === 0) return;
  broadcastWebPlannerMessage({
    type: "web-planner:tools-changed",
    toolsHash: String(toolsHash || ""),
    at: Date.now(),
  });
}
