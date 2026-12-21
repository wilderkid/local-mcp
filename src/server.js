import "./core/require-node24.js";
import { createServer } from "node:http";
import os from "node:os";
import { acceptCutover, releasePreviousListener } from "./core/backend-cutover.js";
import path from "node:path";
import { createAuditLogger } from "./core/audit.js";
import { createAuthService, isTrustedMobileOrigin, verifyUiSessionToken } from "./core/auth.js";
import { detectAuthPageLanguage } from "./core/auth-page.js";
import { createRuntimeConfig } from "./core/config.js";
import { invalidateDiscoveryCache } from "./core/context-discovery.js";
import { warmFastSearchIndex } from "./core/fast-search.js";
import { ASSET_LINKS_PATH, handleAssetLinksRequest } from "./core/assetlinks.js";
import { FAVICON_ROUTE_PATHS, handleFaviconRequest } from "./core/favicon.js";
import { renderNotFoundPageHtml } from "./core/not-found-page.js";
import { createPortProxy } from "./core/port-proxy.js";
import { corsHeaders, extractMcpSessionId, handleClassicStatelessRpc, handleModernRpc, readRpcBody, sendJson } from "./core/protocol.js";
import { consumePendingReloadNotification, flushUiEngagementForMcp } from "./core/updater-client.js";
import { createPeerTransportManager } from "./peers/transport.js";
import { createPeerMcpGateway } from "./peers/mcp-gateway.js";
import { createToolRegistry } from "./tools/registry.js";
import { createLanDiscovery } from "./peers/lan-discovery.js";
import { createPeerStore } from "./peers/store.js";
import {
  broadcastWebPlannerToolsChanged,
  handleWebPlannerRequest,
  handleWebPlannerUpgrade,
  initWebPlannerPairing,
  revokeAllWebPlannerTokens,
} from "./bridge/web-planner/http.js";
import { createWebPlannerMcpBridge, WEB_PLANNER_TOOL_AUTH } from "./bridge/web-planner/mcp-bridge.js";

const config = createRuntimeConfig();
const audit = createAuditLogger({ auditDir: config.state.auditDir });
const peerStore = createPeerStore({ config });
const auth = createAuthService({ config, peerStore });

let agentHubInstance = null;
let agentHubPromise = null;
async function ensureAgentHub() {
  if (agentHubInstance) return agentHubInstance;
  if (!agentHubPromise) {
    agentHubPromise = import("./agents/hub.js")
      .then(({ createAgentHub }) => {
        agentHubInstance = createAgentHub({
          baseDir: config.state.artifactDir,
          defaultCwd: config.state.allowedRoots[0] || config.state.cwd,
          getAllowedRoots: () => config.state.allowedRoots,
          resolveAllowedCwd: async (candidate, opts = {}) =>
            config.resolveAllowedPath(candidate || config.state.allowedRoots[0] || ".", { mustExist: opts.mustExist !== false }),
          config,
        });
        return agentHubInstance;
      })
      .catch((err) => {
        agentHubPromise = null;
        throw err;
      });
  }
  return agentHubPromise;
}

const agentHub = {
  get instance() {
    return agentHubInstance;
  },
  get roomService() {
    return agentHubInstance?.roomService || null;
  },
  ensure: ensureAgentHub,
  close: () => agentHubInstance?.close?.(),
};

let streamableTransportPromise = null;
function loadStreamableHttpTransport() {
  if (!streamableTransportPromise) {
    streamableTransportPromise = import("@modelcontextprotocol/sdk/server/streamableHttp.js").then(
      (mod) => mod.StreamableHTTPServerTransport
    );
  }
  return streamableTransportPromise;
}

function buildTransportPeerConfig(cred) {
  if (!cred?.deviceId) return null;
  if (!cred.outboundToken && !cred.hasInboundAuth) return null;
  const ep = cred.endpoints || {};
  const directLan = Array.isArray(ep.directLanAddresses) && ep.directLanAddresses.length > 0 ? ep.directLanAddresses : [];
  const directV6 = Array.isArray(ep.directIpv6Addresses) && ep.directIpv6Addresses.length > 0 ? ep.directIpv6Addresses : [];
  return {
    deviceId: cred.deviceId,
    peerToken: cred.outboundToken || "",
    outboundToken: cred.outboundToken || "",
    hasInboundAuth: Boolean(cred.hasInboundAuth),
    relayUrl: ep.publicWsUrl || "",
    publicUrl: ep.publicHttpUrl || "",
    directPort: Number(ep.directPort || 0) || 0,
    directIpv6Port: Number(ep.directIpv6Port || 0) || 0,
    lanCandidates: directLan.length > 0 ? directLan : Array.isArray(ep.lanAddresses) ? ep.lanAddresses : [],
    ipv6Candidates: directV6.length > 0 ? directV6 : Array.isArray(ep.ipv6Addresses) ? ep.ipv6Addresses : [],
  };
}

const portProxy = createPortProxy({ config });
const peerTransport = createPeerTransportManager({
  localDeviceId: config.state.deviceId,
  hubId: config.state.deviceId,
  directHost: String(process.env.LOCAL_MCP_PEER_DIRECT_HOST || "0.0.0.0"),
  directPort: Number(process.env.LOCAL_MCP_PEER_DIRECT_PORT || 0) || 0,
  udpPort: Number(process.env.LOCAL_MCP_PEER_UDP_PORT || 0) || 0,
  ...(process.env.LOCAL_MCP_PEER_LAN_DISCOVERY_PORT !== undefined
    ? { lanDiscoveryPort: Number(process.env.LOCAL_MCP_PEER_LAN_DISCOVERY_PORT || 0) || 0 }
    : {}),
  enableUdpPunch: process.env.LOCAL_MCP_PEER_DISABLE_UDP_PUNCH !== "1",
  heartbeatIntervalMs: Number(process.env.LOCAL_MCP_PEER_HEARTBEAT_MS ?? 3000) || 3000,
  resolvePeer: (deviceId) => buildTransportPeerConfig(peerStore.getPeerCredentials(deviceId)),
  listInitialPeers: () =>
    peerStore
      .listPeers({ sanitize: false })
      .map((p) => buildTransportPeerConfig(peerStore.getPeerCredentials(p.deviceId)))
      .filter(Boolean),
  verifyInboundToken: (expectedDeviceId, rawToken) => {
    const verified = peerStore.verifyPeerToken(rawToken);
    if (!verified || !verified.valid) return null;
    if (expectedDeviceId && verified.deviceId !== expectedDeviceId) return null;
    return verified;
  },
  getLocalMetadata: () => {
    const plat = String(config.state.platform || process.platform);
    const arch = String(process.arch || "");
    const osName = plat === "darwin" ? "macOS" : plat === "win32" ? "Windows" : "Linux";
    return {
      version: String(config.state.version || ""),
      hostname: os.hostname(),
      platform: plat,
      arch,
      osLabel: arch ? `${osName} (${arch})` : osName,
      capabilities: config.getCapabilities ? config.getCapabilities() : null,
    };
  },
});
peerStore.setDirectEndpointsProvider(() => peerTransport.getLocalEndpoints());
peerStore.onChange((ev) => {
  if (!ev || !ev.deviceId) return;
  if (ev.action === "remove") {
    lastBroadcastPeerSig.delete(ev.deviceId);
    peerTransport.removePeer(ev.deviceId);
    return;
  }
  if (ev.action === "upsert" || ev.action === "update") {
    const cfg = buildTransportPeerConfig(peerStore.getPeerCredentials(ev.deviceId));
    if (cfg) {
      peerTransport.upsertPeer(cfg, { autoConnect: true });
    }
  }
});
const lastBroadcastPeerSig = new Map();
peerTransport.onStateChange((deviceId, st) => {
  const sig = `${Boolean(st?.connected)}:${st?.status || ""}:${st?.tier || ""}:${st?.routeMode || ""}`;
  if (lastBroadcastPeerSig.get(deviceId) === sig) return;
  lastBroadcastPeerSig.set(deviceId, sig);
  uiRouter?.broadcastEvent?.({
    type: "peer_link_state",
    deviceId,
    connected: Boolean(st?.connected),
    tier: st?.tier || "",
    routeMode: st?.routeMode || "",
    rttMs: st?.rttMs ?? null,
    time: new Date().toISOString(),
  });
});
const peerGateway = createPeerMcpGateway({
  config,
  auth,
  audit,
  peerStore,
  transportAdapter: peerTransport,
});
const mcpSseClients = new Set();

function writeSseNotification(res, method, params = undefined) {
  const msg = {
    jsonrpc: "2.0",
    method,
    ...(params !== undefined ? { params } : {}),
  };
  res.write(`event: message\ndata: ${JSON.stringify(msg)}\n\n`);
}

let webPlannerMcpBridge = null;

function broadcastToolsListChanged() {
  let sent = 0;
  for (const client of mcpSseClients) {
    try {
      if (!client.res.writableEnded) {
        writeSseNotification(client.res, "notifications/tools/list_changed");
        sent += 1;
      }
    } catch {
      mcpSseClients.delete(client);
    }
  }
  if (webPlannerMcpBridge) {
    try {
      const { toolsHash } = webPlannerMcpBridge.listTools({ includeWrites: true });
      broadcastWebPlannerToolsChanged(toolsHash);
    } catch {}
  }
  return sent;
}

let mcpSseKeepAliveTimer = null;
function stopMcpSseKeepAlive() {
  if (mcpSseKeepAliveTimer) {
    clearInterval(mcpSseKeepAliveTimer);
    mcpSseKeepAliveTimer = null;
  }
}
function ensureMcpSseKeepAlive() {
  if (mcpSseKeepAliveTimer || mcpSseClients.size === 0) return;
  mcpSseKeepAliveTimer = setInterval(() => {
    if (mcpSseClients.size === 0) {
      stopMcpSseKeepAlive();
      return;
    }
    for (const client of mcpSseClients) {
      try {
        if (!client.res.writableEnded) {
          client.res.write(": ping\n\n");
        }
      } catch {
        mcpSseClients.delete(client);
      }
    }
    if (mcpSseClients.size === 0) {
      stopMcpSseKeepAlive();
    }
  }, 25000);
  mcpSseKeepAliveTimer.unref?.();
}

const HTTP_KEEP_ALIVE_TIMEOUT_MS = 120000;
const HTTP_HEADERS_TIMEOUT_MS = 125000;

function applyHttpServerTimeouts(server) {
  if (!server) return;
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
}

let uiRouterInstance = null;
let uiRouterPromise = null;
let readonlySessionCtl = null;
let readonlySessionCtlPromise = null;
const lanDiscovery = createLanDiscovery({
  config,
  peerStore,
  onEvent: (ev) => uiRouterInstance?.broadcastEvent?.(ev),
});

async function ensureUiRouter() {
  if (uiRouterInstance) return uiRouterInstance;
  if (!uiRouterPromise) {
    uiRouterPromise = Promise.all([ensureAgentHub(), import("./ui/api.js")])
      .then(([hub, { createUiRouter }]) => {
        const router = createUiRouter({
          config,
          auth,
          audit,
          agentHub: hub,
          peerStore,
          lanDiscovery,
          peerGateway,
          getPeerPresence: () => {
            const map = new Map();
            const states = peerTransport?.listPeerLinkStates?.() || {};
            for (const [id, st] of Object.entries(states)) {
              if (st?.connected) {
                map.set(id, {
                  online: true,
                  directLan: st.tier === "lan" || st.routeMode === "direct",
                  transportMode: st.routeMode || (st.tier === "relay" ? "relay" : "direct"),
                  tier: st.tier || "",
                  rttMs: st.rttMs ?? null,
                  jitterMs: st.jitterMs ?? null,
                  bandwidthBps: st.bandwidthBps ?? 0,
                  rpcCount: st.rpcCount ?? 0,
                  remoteAddress: st.remoteAddress || "",
                  localAddress: st.localAddress || "",
                  connectedAt: st.connectedAt ?? null,
                  packetLossPct: st.packetLossPct ?? null,
                  version: st.version || "",
                  arch: st.arch || "",
                  osLabel: st.osLabel || "",
                });
              }
            }
            return map;
          },
          pingPeer: (deviceId) => peerTransport.pingPeer(deviceId, { timeoutMs: 3000, reconnectIfOffline: true }),
        });
        uiRouterInstance = router;
        if (readonlySessionCtl) {
          try {
            readonlySessionCtl.close?.();
          } catch {}
          readonlySessionCtl = null;
          readonlySessionCtlPromise = null;
        }
        hub.setRoomService?.(router.roomService);
        peerGateway.attach({ uiRouter: router });
        return router;
      })
      .catch((err) => {
        uiRouterPromise = null;
        throw err;
      });
  }
  return uiRouterPromise;
}

async function ensureReadonlySessionController() {
  if (uiRouterInstance?.sessionCtl) return uiRouterInstance.sessionCtl;
  if (readonlySessionCtl) return readonlySessionCtl;
  if (!readonlySessionCtlPromise) {
    readonlySessionCtlPromise = Promise.all([ensureAgentHub(), import("./ui/sessions/controller.js")])
      .then(([hub, { createSessionController }]) => {
        if (uiRouterInstance?.sessionCtl) return uiRouterInstance.sessionCtl;
        const ctl = createSessionController({
          config,
          agentHub: hub,
          enableTurnIndexer: false,
          enableBackgroundSync: false,
        });
        readonlySessionCtl = ctl;
        return ctl;
      })
      .catch((err) => {
        readonlySessionCtlPromise = null;
        throw err;
      });
  }
  return readonlySessionCtlPromise;
}

const uiRouter = {
  handle: async (req, res, url, opts) => (await ensureUiRouter()).handle(req, res, url, opts),
  handleUpgrade: (req, socket, head, url, opts) => {
    void ensureUiRouter()
      .then((router) => router.handleUpgrade(req, socket, head, url, opts))
      .catch(() => {
        try {
          socket.destroy();
        } catch {}
      });
  },
  attachPeerWsStream: (stream, mappedUrl, opts) => {
    void ensureUiRouter()
      .then((router) => router.attachPeerWsStream(stream, mappedUrl, opts))
      .catch(() => {
        try {
          stream.close?.();
        } catch {}
      });
  },
  broadcastEvent: (ev) => uiRouterInstance?.broadcastEvent?.(ev),
  getAssetVersion: () => uiRouterInstance?.getAssetVersion?.() || "",
  close: () => uiRouterInstance?.close?.(),
};

const registry = createToolRegistry({
  config,
  auth,
  audit,
  agentHub,
  getAgentHub: ensureAgentHub,
  getLoadedAgentHub: () => agentHubInstance,
  ensureRoomService: async () => (await ensureUiRouter()).roomService,
  getSessionController: ensureReadonlySessionController,
  portProxy,
  peerGateway,
  onToolsChanged: () => {
    applyHttpServerTimeouts(httpServer);
    return broadcastToolsListChanged();
  },
});
peerGateway.attach({ registry, uiRouter, transportAdapter: peerTransport, lanDiscovery });

const webPlannerSpillDir = path.join(config.state.artifactDir, "web-planner-mcp");
initWebPlannerPairing({ storePath: path.join(webPlannerSpillDir, "pairing-tokens.json") });
config.onSecretRotated?.(() => revokeAllWebPlannerTokens());

webPlannerMcpBridge = createWebPlannerMcpBridge({
  descriptorsFor: () => registry.descriptorsFor(WEB_PLANNER_TOOL_AUTH),
  callTool: (name, args) =>
    registry.callTool({ params: { name, arguments: args } }, WEB_PLANNER_TOOL_AUTH),
  getInstructions: () => registry.getInstructions(),
  spillDir: webPlannerSpillDir,
});

const SERVER_SECURITY_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function hasVerifiedOwnerUiBearer(req) {
  const sk = String(config.state.secretKey || "");
  if (!sk) return false;
  const raw = String(auth.extractBearerToken?.(req) || "").trim();
  if (!raw) return false;
  const verified = verifyUiSessionToken(raw, { secretKey: sk });
  return Boolean(verified && verified.kind !== "peer");
}

function isEmbeddableUiOrAssetPath(pathname) {
  return (
    pathname === "/remote/chat" ||
    pathname.startsWith("/remote/chat/") ||
    pathname === "/assets" ||
    pathname.startsWith("/assets/") ||
    FAVICON_ROUTE_PATHS.has(pathname) ||
    pathname.startsWith("/api/ui/") ||
    pathname.startsWith("/api/mobile/") ||
    pathname === "/api/peers" ||
    pathname.startsWith("/api/peers/")
  );
}

function isBrowserHtmlRequest(req) {
  return (
    (req.method === "GET" || req.method === "HEAD") &&
    /(?:text\/html|application\/xhtml\+xml)/i.test(String(req.headers.accept || ""))
  );
}

function isExcludedProtocolOrApiPath(pathname, mcpPath) {
  if (
    pathname === "/" ||
    pathname === "/health" ||
    pathname === "/join" ||
    pathname.startsWith("/join/") ||
    FAVICON_ROUTE_PATHS.has(pathname) ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/assets/") ||
    pathname === "/oauth" ||
    pathname.startsWith("/oauth/") ||
    pathname === "/.well-known" ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/__local_admin" ||
    pathname.startsWith("/__local_admin/") ||
    pathname === "/p" ||
    pathname.startsWith("/p/") ||
    pathname === "/r" ||
    pathname.startsWith("/r/") ||
    pathname === "/s" ||
    pathname.startsWith("/s/") ||
    pathname === "/f" ||
    pathname.startsWith("/f/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    (mcpPath && (pathname === mcpPath || pathname.startsWith(`${mcpPath}/`)))
  ) {
    return true;
  }
  if (pathname.startsWith("/remote/chat/") && /\.(?:js|css|map|svg|png|ico|json|woff2)$/i.test(pathname)) {
    return true;
  }
  return false;
}

function sendNotFoundJson(res) {
  sendJson(res, 404, { ok: false, error: "Not Found" }, SERVER_SECURITY_HEADERS);
}

function sendNotFoundHtml(req, res, url) {
  const explicitLang = url?.searchParams?.get("lang") || "";
  const { lang, hasExplicit } = detectAuthPageLanguage(
    req,
    explicitLang,
    config.state.uiLanguage || "auto"
  );
  const html = renderNotFoundPageHtml({
    lang,
    langPref: hasExplicit ? lang : config.state.uiLanguage || "auto",
    hasExplicitLang: hasExplicit,
    serverName: config.state.serverName || "LocalMCP",
    requestPath: url?.pathname || "/",
    assetVersion: uiRouter.getAssetVersion?.() || "",
  });
  const buf = Buffer.from(html, "utf8");
  res.writeHead(404, {
    ...SERVER_SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "CDN-Cache-Control": "no-store",
    "Cloudflare-CDN-Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(buf);
}

async function handleLocalAdmin(req, res, url) {
  if (!auth.isDirectLoopback(req)) {
    sendNotFoundJson(res);
    return true;
  }
  if (!auth.hasValidSecretKey(req, url)) {
    config.reload({ force: true });
  }
  if (!auth.hasValidSecretKey(req, url)) {
    sendJson(res, 401, { error: "Local admin requires a valid secret key." });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/__local_admin/reload") {
    applyHttpServerTimeouts(httpServer);
    const prevToolsHash = registry.computeToolsHash({ kind: "secret-key" });
    const prevInstructions = registry.getInstructions();
    const reloaded = config.reload({ force: true });
    invalidateDiscoveryCache();
    const nextToolsHash = registry.computeToolsHash({ kind: "secret-key" });
    const nextInstructions = registry.getInstructions();
    let notifiedToolsChanged = 0;
    if (
      nextToolsHash !== prevToolsHash ||
      nextInstructions !== prevInstructions ||
      url.searchParams.get("notify") === "1"
    ) {
      notifiedToolsChanged = broadcastToolsListChanged();
    }
    sendJson(res, 200, {
      ok: true,
      reloaded,
      notifiedToolsChanged,
      name: config.state.serverName,
      port: config.state.port,
      allowedRoots: config.state.allowedRoots,
      publicMcpUrl: config.state.publicMcpUrl,
      quickTunnel: config.state.quickTunnel,
      capabilities: config.getCapabilities(),
      keepAliveTimeout: httpServer.keepAliveTimeout,
      headersTimeout: httpServer.headersTimeout,
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/__local_admin/notify-tools-changed") {
    const notifiedToolsChanged = broadcastToolsListChanged();
    sendJson(res, 200, { ok: true, notifiedToolsChanged });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/state") {
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      port: config.state.port,
      host: config.state.host,
      mcpPath: config.state.mcpPath,
      startedAt: config.state.startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      allowedRoots: config.state.allowedRoots,
      publicMcpUrl: config.state.publicMcpUrl,
      quickTunnel: config.state.quickTunnel,
      capabilities: config.getCapabilities(),
      keepAliveTimeout: httpServer.keepAliveTimeout,
      headersTimeout: httpServer.headersTimeout,
      recentEvents: audit.recent(100),
    });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/quota") {
    const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    try {
      const hub = await ensureAgentHub();
      const quota = await hub.quotaService.getOverview({ forceRefresh });
      if (!res.headersSent) {
        sendJson(res, 200, { ok: true, ...quota });
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || "Failed to load quota" });
      }
    }
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/shares") {
    const router = await ensureUiRouter();
    const stats = router.shareStore.getStats();
    sendJson(res, 200, {
      ok: true,
      enabled: config.state.allowPublicShare !== false,
      activeCount: stats.activeCount,
      totalBlobBytes: stats.totalBlobBytes,
      maxSnapshotBytes: stats.maxSnapshotBytes,
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/__local_admin/shares/revoke-all") {
    const router = await ensureUiRouter();
    const result = router.shareStore.revokeAllShares();
    audit.record({ tool: "local_admin_share_revoke_all", ...result, ok: true, authKind: "local-admin" });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/__local_admin/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", time: new Date().toISOString() })}\n\n`);
    audit.addSseClient(res);
    req.on("close", () => audit.removeSseClient(res));
    return true;
  }

  sendNotFoundJson(res);
  return true;
}

async function route(req, res) {
  if (!req.url) {
    res.writeHead(400).end("Missing URL");
    return;
  }

  const url = new URL(req.url, "http://localhost");
  const isLightweightStaticOrHealth =
    url.pathname === "/health" ||
    (url.pathname.startsWith("/assets/") && url.searchParams.has("v"));
  if (!isLightweightStaticOrHealth) {
    config.reload();
  }
  const { mcpPath, port, quickTunnel } = config.state;
  const isWebPlannerRoute = url.pathname.startsWith("/api/web-planner/");
  if (config.state.connectionMode === "local") {
    const allowAuthedDesktopEmbed = isEmbeddableUiOrAssetPath(url.pathname) && hasVerifiedOwnerUiBearer(req);
    if (
      !auth.isDirectLoopback(req) ||
      !auth.isLoopbackHostHeader(req) ||
      (!allowAuthedDesktopEmbed && !isWebPlannerRoute && auth.hasCrossSiteWebOrigin(req))
    ) {
      return res.writeHead(403).end();
    }
    if (
      url.pathname.startsWith("/oauth/") ||
      (url.pathname.startsWith("/.well-known/") && url.pathname !== ASSET_LINKS_PATH)
    ) {
      return sendNotFoundJson(res);
    }
  } else {
    const isMobileUiCrossOriginRequest =
      (url.pathname.startsWith("/api/ui/") || url.pathname.startsWith("/api/mobile/")) &&
      (req.method === "OPTIONS" ||
        isTrustedMobileOrigin(req.headers.origin) ||
        Boolean(auth.extractBearerToken?.(req)));
    const isAuthedDesktopEmbedUi = isEmbeddableUiOrAssetPath(url.pathname) && hasVerifiedOwnerUiBearer(req);
    const isWebPlannerLoopbackRequest =
      isWebPlannerRoute && auth.isDirectLoopback(req) && auth.isLoopbackHostHeader(req);
    if (
      auth.isDirectLoopback(req) &&
      String(req.headers["sec-fetch-site"] || "").trim().toLowerCase() === "cross-site" &&
      !isMobileUiCrossOriginRequest &&
      !isAuthedDesktopEmbedUi &&
      !isWebPlannerLoopbackRequest
    ) {
      return sendJson(res, 403, { error: "Invalid origin" });
    }
    if (req.headers.origin !== undefined) {
      const isUiRoute =
        url.pathname === "/" ||
        url.pathname === "/join" ||
        url.pathname.startsWith("/join/") ||
        url.pathname === ASSET_LINKS_PATH ||
        FAVICON_ROUTE_PATHS.has(url.pathname) ||
        url.pathname === "/remote/chat" ||
        url.pathname.startsWith("/remote/chat/") ||
        url.pathname.startsWith("/s/") ||
        url.pathname.startsWith("/f/") ||
        url.pathname === "/assets" ||
        url.pathname.startsWith("/assets/") ||
        url.pathname.startsWith("/api/ui/") ||
        url.pathname.startsWith("/api/mobile/") ||
        url.pathname === "/api/peers" ||
        url.pathname.startsWith("/api/peers/") ||
        url.pathname.startsWith("/api/share/") ||
        url.pathname.startsWith("/api/file-share/");
      const isPreviewRoute = url.pathname.startsWith("/p/") || url.pathname.startsWith("/r/");
      const originVal = String(req.headers.origin).trim().toLowerCase();
      const allowed = ["127.0.0.1", "localhost", "[::1]"].map(
        (h) => `http://${port === 80 ? h : `${h}:${port}`}`
      );
      if (config.state.publicMcpUrl) allowed.push(new URL(config.state.publicMcpUrl).origin.toLowerCase());
      if (!isUiRoute && !isPreviewRoute && /^https?:\/\//i.test(originVal) && !allowed.includes(originVal)) {
        return sendJson(res, 403, { error: "Invalid origin" });
      }
    }
  }

  if (url.pathname.startsWith("/api/web-planner/")) {
    const boundPort = Number(httpServer.address()?.port) || Number(config.state.port) || 0;
    const localOrigin = boundPort > 0 ? `http://127.0.0.1:${boundPort}` : "";
    if (
      await handleWebPlannerRequest(req, res, url, {
        auth,
        mcpBridge: webPlannerMcpBridge,
        localOrigin,
      })
    )
      return;
  }

  if (url.pathname.startsWith("/__local_admin/")) {
    await handleLocalAdmin(req, res, url);
    return;
  }

  if (url.pathname.startsWith("/p/") || url.pathname.startsWith("/r/")) {
    if (portProxy.handleHttp(req, res, url)) return;
  }

  if (handleFaviconRequest(req, res, url, config.state)) return;

  if (handleAssetLinksRequest(req, res, url)) return;

  const isRootPortalBrowserRequest =
    (req.method === "GET" || req.method === "HEAD") &&
    url.pathname === "/" &&
    /(?:text\/html|application\/xhtml\+xml)/i.test(String(req.headers.accept || ""));
  if (url.pathname === "/api/peers/inbound/mcp" || url.pathname.startsWith("/api/peers/inbound/ui")) {
    if (await peerGateway.handleInboundHttpRequest(req, res, url)) return;
  }

  if (
    isRootPortalBrowserRequest ||
    url.pathname === "/join" ||
    url.pathname.startsWith("/join/") ||
    url.pathname === "/remote/chat" ||
    url.pathname.startsWith("/remote/chat/") ||
    url.pathname.startsWith("/s/") ||
    url.pathname.startsWith("/f/") ||
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/api/ui/") ||
    url.pathname.startsWith("/api/mobile/") ||
    url.pathname === "/api/peers" ||
    url.pathname.startsWith("/api/peers/") ||
    url.pathname.startsWith("/api/share/") ||
    url.pathname.startsWith("/api/file-share/")
  ) {
    if (await uiRouter.handle(req, res, url)) return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/assets/")) {
    sendNotFoundJson(res);
    return;
  }

  if (
    req.method === "OPTIONS" &&
    (url.pathname.startsWith(mcpPath) || url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/"))
  ) {
    res.writeHead(204, corsHeaders()).end();
    return;
  }

  if (isBrowserHtmlRequest(req) && !isExcludedProtocolOrApiPath(url.pathname, mcpPath)) {
    sendNotFoundHtml(req, res, url);
    return;
  }

  if (
    quickTunnel &&
    url.pathname !== "/health" &&
    !auth.hasValidSecretKey(req, url) &&
    !auth.hasValidPeerToken(req, url) &&
    (!auth.isTrustedDirectLoopback(req) || Boolean(auth.extractPeerToken(req, url)))
  ) {
    sendJson(res, 401, { error: "A valid secret key is required in quick tunnel mode." });
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    if (auth.authenticateRequest(req, url).kind === "anonymous") return sendJson(res, 401, { error: "Authorization required" });
    sendJson(res, 200, {
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      ok: true,
      mcp: mcpPath,
      allowedRoots: config.state.allowedRoots,
      capabilities: config.getCapabilities(),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      name: config.state.serverName,
      deviceId: config.state.deviceId || "",
      version: config.state.version,
      mcpPath,

      quickTunnelProtected: quickTunnel,
      oauth: config.state.connectionMode !== "local" && !quickTunnel,
    });
    return;
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === `/.well-known/oauth-protected-resource${mcpPath}`)
  ) {
    sendJson(res, 200, auth.protectedResourceMetadata(req));
    return;
  }

  if (
    req.method === "GET" &&
    (url.pathname === "/.well-known/oauth-authorization-server" ||
      url.pathname === "/.well-known/openid-configuration")
  ) {
    sendJson(res, 200, auth.oauthMetadata(req));
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/register") {
    await auth.handleRegister(req, res);
    return;
  }
  if (["GET", "POST"].includes(req.method) && url.pathname === "/oauth/authorize") {
    await auth.handleAuthorize(req, res, url);
    return;
  }
  if (req.method === "POST" && url.pathname === "/oauth/token") {
    await auth.handleToken(req, res);
    return;
  }

  if (url.pathname === mcpPath && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
    const authContext = auth.authenticateRequest(req, url);
    if (authContext.kind === "anonymous") {
      const extraHeaders =
        config.state.connectionMode !== "local" && !quickTunnel
          ? {
              "WWW-Authenticate": `Bearer resource_metadata="${auth.publicOrigin(req)}/.well-known/oauth-protected-resource${mcpPath}"`,
            }
          : {};
      sendJson(
        res,
        401,
        { error: "Authorization required (valid secret-key or OAuth Bearer token)." },
        extraHeaders
      );
      return;
    }

    if (req.method === "GET") {
      const mcpSessionId = String(req.headers["mcp-session-id"] || "").trim();
      const acceptHeader = String(req.headers.accept || "").toLowerCase();
      const sessionEntry = mcpSessionId ? auth.lookupMcpSession(mcpSessionId) : null;
      if (sessionEntry && acceptHeader.includes("text/event-stream")) {
        res.writeHead(200, {
          ...corsHeaders(),
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "Mcp-Session-Id": mcpSessionId,
        });
        res.write(": connected\n\n");
        const clientEntry = { res, sessionId: mcpSessionId, authContext };
        mcpSseClients.add(clientEntry);
        ensureMcpSseKeepAlive();
        if (consumePendingReloadNotification(config.state.artifactDir, mcpSessionId, sessionEntry.createdAt)) {
          try {
            writeSseNotification(res, "notifications/tools/list_changed");
          } catch {}
        }
        const cleanup = () => {
          mcpSseClients.delete(clientEntry);
          if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      sendJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "Method Not Allowed: provide a valid Mcp-Session-Id with Accept: text/event-stream for SSE notifications, or use stateless POST.",
          },
          id: null,
        },
        { Allow: "POST, DELETE, OPTIONS" }
      );
      return;
    }

    if (req.method === "DELETE") {
      const mcpSessionId = String(req.headers["mcp-session-id"] || "").trim();
      if (mcpSessionId) {
        for (const client of mcpSseClients) {
          if (client.sessionId === mcpSessionId) {
            mcpSseClients.delete(client);
            try { client.res.end(); } catch {}
          }
        }
        if (mcpSseClients.size === 0) stopMcpSseKeepAlive();
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    let body;
    if (req.method === "POST") {
      if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return sendJson(res, 415, { error: "Expected JSON" });
      try { body = await readRpcBody(req); } catch (error) {
        return sendJson(res, error instanceof RangeError ? 413 : 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request body" } });
      }
      if (await handleModernRpc(req, res, body, registry, authContext, config.state)) return;
      if (await handleClassicStatelessRpc(req, res, body, registry, authContext, config.state, auth)) return;
    }
    const isInitializeRequest = Array.isArray(body)
      ? body.some((item) => item?.method === "initialize")
      : body?.method === "initialize";
    if (req.method === "POST" && !isInitializeRequest) {
      const reqSessionId = extractMcpSessionId(req);
      if (reqSessionId && !res.hasHeader("mcp-session-id")) {
        res.setHeader("Mcp-Session-Id", reqSessionId);
      }
    }
    const [server, StreamableHTTPServerTransport] = await Promise.all([
      registry.createStatelessMcpServer(authContext, { includeInstructions: isInitializeRequest }),
      loadStreamableHttpTransport(),
    ]);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {

      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    }
    return;
  }

  if (isBrowserHtmlRequest(req) && !isExcludedProtocolOrApiPath(url.pathname, mcpPath)) {
    sendNotFoundHtml(req, res, url);
    return;
  }

  sendNotFoundJson(res);
}

const httpServer = createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error("[local-mcp] Unhandled HTTP route error:", err);
    if (res.headersSent) res.end();
    else sendJson(res, 500, { error: "Internal server error" });
  });
});
httpServer.keepAliveTimeout = 120000;
httpServer.headersTimeout = 125000;

httpServer.on("upgrade", (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    try {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
    } catch {}
    return;
  }
  if (url.pathname === "/api/peers/inbound/ui/ws") {
    config.reload();
    if (config.state.connectionMode === "local") {
      if (!auth.isDirectLoopback(req) || !auth.isLoopbackHostHeader(req) || auth.hasCrossSiteWebOrigin(req)) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return;
      }
    }
    peerGateway.handleInboundUpgrade(req, socket, head, url);
    return;
  }
  if (url.pathname === "/api/web-planner/ws") {
    handleWebPlannerUpgrade(req, socket, head, url, { auth });
    return;
  }
  if (url.pathname === "/api/ui/ws" || /^\/api\/peers\/[^/]+\/ui\/ws$/.test(url.pathname)) {
    config.reload();
    if (config.state.connectionMode === "local") {
      const allowAuthedDesktopWs = hasVerifiedOwnerUiBearer(req);
      if (
        !auth.isDirectLoopback(req) ||
        !auth.isLoopbackHostHeader(req) ||
        (!allowAuthedDesktopWs && auth.hasCrossSiteWebOrigin(req))
      ) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return;
      }
    } else {
      const wsProtoHdr = String(req.headers["sec-websocket-protocol"] || "").toLowerCase();
      const isMobileWsCrossOrigin =
        isTrustedMobileOrigin(req.headers.origin) ||
        Boolean(auth.extractBearerToken?.(req)) ||
        wsProtoHdr.includes("lmcp-bearer.") ||
        Boolean(url.searchParams.get("ticket"));
      if (
        auth.isDirectLoopback(req) &&
        String(req.headers["sec-fetch-site"] || "").trim().toLowerCase() === "cross-site" &&
        !isMobileWsCrossOrigin
      ) {
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          socket.destroy();
        } catch {}
        return;
      }
    }
    uiRouter.handleUpgrade(req, socket, head, url);
    return;
  }
  if (url.pathname === "/api/peers/ws") {
    peerTransport.handleUpgrade(req, socket, head, url);
    return;
  }
  portProxy.handleUpgrade(req, socket, head);
});

httpServer.on("error", (err) => {
  const code = err?.code || "";
  console.error(`[local-mcp] HTTP listen error (${code || "ERR"}): ${err?.message || err}`);
  if (process.env.LOCAL_MCP_CLI_MANAGED === "1") {
    return;
  }
  setImmediate(() => {
    process.exit(code === "EADDRINUSE" ? 98 : 1);
  }).unref?.();
});

await releasePreviousListener();
httpServer.listen(config.state.port, config.state.host, () => {
  if (process.connected && process.env.LOCAL_MCP_CLI_MANAGED !== "1") process.send?.({ type: "listener-ready" }, () => {});
  console.log("LocalMCP ready.");
  void peerTransport.start().catch(() => {});
  const warmTimer = setTimeout(() => {
    warmFastSearchIndex({
      artifactDir: config.state.artifactDir,
      allowedRoots: config.state.allowedRoots,
    });
  }, 50);
  warmTimer.unref?.();
});

const shutdown = () => {
  stopMcpSseKeepAlive();
  for (const client of mcpSseClients) {
    try { client.res.end(); } catch {}
  }
  mcpSseClients.clear();
  flushUiEngagementForMcp({ config });
  portProxy.dispose();
  peerGateway.close();
  void peerTransport.close().catch(() => {});
  lanDiscovery.close();
  uiRouter.close();
  try {
    readonlySessionCtl?.close?.();
  } catch {}
  readonlySessionCtl = null;
  void agentHub.close()?.catch(() => {});
  if (httpServer.listening) httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
acceptCutover(httpServer, shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export {
  httpServer,
  config,
  agentHub,
  peerStore,
  lanDiscovery,
  peerTransport,
  peerGateway,
  applyHttpServerTimeouts,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
};
