import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BACKGROUND_SOURCE = readFileSync(
  path.join(REPO_ROOT, "extension", "src", "background.js"),
  "utf8"
);

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(String(data));
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  emit(type, event = {}) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const fn of this.listeners.get(type) || []) fn(event);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const fn of this.listeners.get("close") || []) fn({});
  }
}
FakeWebSocket.instances = [];

async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

function createHarness({
  storage = {},
  fetchImpl = async () => {
    throw new Error("unexpected fetch");
  },
  manifestVersion = "0.2.2",
} = {}) {
  FakeWebSocket.instances = [];
  const store = { ...storage };
  const runtimeMessages = [];
  const timers = [];
  let timerId = 0;
  const listeners = { message: [], connect: [], alarm: [], installed: [], startup: [] };

  const chrome = {
    storage: {
      local: {
        async get(defaults) {
          return { ...defaults, ...store };
        },
        async set(patch) {
          Object.assign(store, patch);
        },
      },
    },
    runtime: {
      ...(manifestVersion === null ? {} : { getManifest: () => ({ version: manifestVersion }) }),
      onMessage: { addListener: fn => listeners.message.push(fn) },
      onConnect: { addListener: fn => listeners.connect.push(fn) },
      onInstalled: { addListener: fn => listeners.installed.push(fn) },
      onStartup: { addListener: fn => listeners.startup.push(fn) },
      sendMessage: message => {
        runtimeMessages.push(message);
        return Promise.resolve();
      },
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: fn => listeners.alarm.push(fn) },
    },
  };

  const fakeSetTimeout = (fn, ms) => {
    timerId += 1;
    timers.push({ id: timerId, fn, ms });
    return timerId;
  };
  const fakeClearTimeout = id => {
    const index = timers.findIndex(item => item.id === id);
    if (index >= 0) timers.splice(index, 1);
  };

  const factory = new Function(
    "chrome",
    "WebSocket",
    "fetch",
    "setTimeout",
    "clearTimeout",
    `${BACKGROUND_SOURCE}\nreturn { connect, disconnect, pairWithCode, normalizeEndpoint, getStateSnapshot, reportMcpEvent, getMcpTools, EXTENSION_VERSION };`
  );

  return {
    api: factory(chrome, FakeWebSocket, fetchImpl, fakeSetTimeout, fakeClearTimeout),
    store,
    runtimeMessages,
    timers,
    listeners,
  };
}

test("web planner background accepts only loopback endpoints and 6-digit codes", async () => {
  let fetchCount = 0;
  const h = createHarness({
    fetchImpl: async () => {
      fetchCount += 1;
      return { ok: false, status: 400, json: async () => ({ ok: false, error: "invalid_or_expired_code" }) };
    },
  });

  assert.equal(h.api.normalizeEndpoint("http://127.0.0.1:20549/"), "http://127.0.0.1:20549");
  assert.equal(h.api.normalizeEndpoint("http://localhost:20549"), "http://localhost:20549");
  assert.equal(h.api.normalizeEndpoint("https://example.com"), "");
  assert.equal(h.api.normalizeEndpoint("http://10.0.0.2:20549"), "");
  assert.equal(h.api.normalizeEndpoint("not a url"), "");

  assert.equal((await h.api.pairWithCode("http://127.0.0.1:20549", "12345")).error, "code_invalid");
  assert.equal((await h.api.pairWithCode("http://10.0.0.2:20549", "123456")).error, "endpoint_invalid");
  assert.equal(fetchCount, 0);

  const failed = await h.api.pairWithCode("http://localhost:20549", "123456");
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "invalid_or_expired_code");
  assert.equal(fetchCount, 1);
  assert.equal(h.store.webPlannerToken, undefined);
});

test("web planner background redeems pairing code, stores token, connects, heartbeats, and forwards tools-changed", async () => {
  const calls = [];
  const token = "a".repeat(64);
  const h = createHarness({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, token, expiresInMs: 300000 }),
      };
    },
  });

  const result = await h.api.pairWithCode("http://127.0.0.1:20549/", "123456");
  assert.equal(result.ok, true);
  assert.equal(result.phase, "connecting");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/pair/redeem");
  assert.equal(h.store.webPlannerEndpoint, "http://127.0.0.1:20549");
  assert.equal(h.store.webPlannerToken, token);

  const ws = FakeWebSocket.instances[0];
  assert.ok(ws);
  assert.equal(ws.url, `ws://127.0.0.1:20549/api/web-planner/ws?token=${token}`);
  ws.emit("open");
  assert.equal(h.api.getStateSnapshot().connected, true);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 25000);

  // Trigger heartbeat timer -> sends ping
  h.timers[0].fn();
  assert.equal(ws.sent.length, 1);
  assert.equal(JSON.parse(ws.sent[0]).type, "ping");

  ws.emit("message", { data: JSON.stringify({ type: "pong", now: 123 }) });
  ws.emit("message", { data: JSON.stringify({ type: "web-planner:tools-changed", toolsHash: "h2" }) });
  assert.ok(
    h.runtimeMessages.some(message => message.type === "web-planner:tools-changed" && message.toolsHash === "h2")
  );
});

test("web planner background broadcasts state to ports, schedules reconnects, and stops on 4001 token_revoked", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
  });
  await flush();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];

  const posted = [];
  const port = {
    name: "localmcp-web-planner",
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: () => {} },
    postMessage: message => posted.push(message),
  };
  h.listeners.connect[0](port);
  assert.ok(posted.some(message => message.type === "web-planner:state"));

  ws.emit("open");
  assert.equal(h.api.getStateSnapshot().phase, "connected");
  ws.emit("close", { code: 1006 });
  assert.equal(h.api.getStateSnapshot().connected, false);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 1000);

  const reconnectTask = h.timers.shift();
  reconnectTask.fn();
  await flush();
  assert.equal(FakeWebSocket.instances.length, 2);

  const ws2 = FakeWebSocket.instances[1];
  ws2.emit("open");
  ws2.emit("close", { code: 4001 });
  assert.equal(h.api.getStateSnapshot().lastError, "token_revoked");
  assert.equal(h.timers.length, 0);
});

test("web planner background exposes mcp-tools, mcp-call, mcp-clear-session with sessionId and writes policy", async () => {
  const calls = [];
  const h = createHarness({
    storage: {
      webPlannerEndpoint: "http://127.0.0.1:20549",
      webPlannerToken: "tok-123",
      webPlannerMcpWrites: true,
    },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return { ok: true, status: 200, json: async () => ({ ok: true, count: 2, tools: [] }) };
    },
  });
  await flush();
  FakeWebSocket.instances[0].emit("open");

  h.listeners.message[0]({ type: "web-planner:mcp-tools", sessionId: "sess-1" }, {}, () => {});
  await flush();
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/mcp/tools?writes=1&sessionId=sess-1&cv=0.2.2");

  let callReply = null;
  h.listeners.message[0](
    { type: "web-planner:mcp-call", name: "read_file", arguments: { path: "a.txt" }, sessionId: "sess-1" },
    {},
    value => {
      callReply = value;
    }
  );
  await flush();
  assert.equal(calls[1].url, "http://127.0.0.1:20549/api/web-planner/mcp/call");
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    name: "read_file",
    arguments: { path: "a.txt" },
    allowWrites: true,
    sessionId: "sess-1",
  });
  assert.equal(callReply.ok, true);

  let clearReply = null;
  h.listeners.message[0](
    { type: "web-planner:mcp-clear-session", sessionId: "sess-1" },
    {},
    value => {
      clearReply = value;
    }
  );
  await flush();
  assert.equal(calls[2].url, "http://127.0.0.1:20549/api/web-planner/mcp/session/clear");
  assert.deepEqual(JSON.parse(calls[2].init.body), { sessionId: "sess-1" });
  assert.equal(clearReply.ok, true);
});

test("web planner background mcp-tools forwards clientVersion via cv and falls back to the manifest version", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async url => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ok: true, count: 1, tools: [] }) };
    },
  });
  await flush();
  FakeWebSocket.instances[0].emit("open");

  let reply = null;
  h.listeners.message[0](
    { type: "web-planner:mcp-tools", sessionId: "sess-cv", clientVersion: "0.5.0" },
    {},
    value => {
      reply = value;
    }
  );
  await flush();
  assert.equal(calls[0], "http://127.0.0.1:20549/api/web-planner/mcp/tools?sessionId=sess-cv&cv=0.5.0");
  assert.equal(reply.ok, true);

  h.listeners.message[0]({ type: "web-planner:mcp-tools", sessionId: "sess-cv" }, {}, () => {});
  await flush();
  assert.equal(calls[1], "http://127.0.0.1:20549/api/web-planner/mcp/tools?sessionId=sess-cv&cv=0.2.2");

  assert.equal(h.api.EXTENSION_VERSION, "0.2.2");
});

test("web planner background extension version falls back to 0.0.0 without a manifest", async () => {
  const h = createHarness({ manifestVersion: null });
  await flush();
  assert.equal(h.api.EXTENSION_VERSION, "0.0.0");
});

test("web planner background mcp-call validates input and reports HTTP errors", async () => {
  let calls = 0;
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 403, json: async () => ({ ok: false, error: "write_tool_blocked" }) };
    },
  });
  await flush();

  let missing = null;
  h.listeners.message[0]({ type: "web-planner:mcp-call", name: " ", arguments: {} }, {}, value => {
    missing = value;
  });
  await flush();
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "tool_name_required");
  assert.equal(calls, 0);

  let blocked = null;
  h.listeners.message[0]({ type: "web-planner:mcp-call", name: "write_file", arguments: {} }, {}, value => {
    blocked = value;
  });
  await flush();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "write_tool_blocked");
  assert.equal(calls, 1);
});

test("web planner background mcp-status fetches the status endpoint and alarm pings live socket", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async url => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ ok: true, readOnlyToolCount: 9, totalToolCount: 29 }) };
    },
  });
  await flush();
  const ws = FakeWebSocket.instances[0];
  ws.emit("open");

  h.listeners.alarm[0]({ name: "web-planner-reconnect" });
  assert.equal(ws.sent.length, 1);
  assert.equal(JSON.parse(ws.sent[0]).type, "ping");

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:mcp-status" }, {}, value => {
    reply = value;
  });
  await flush();
  assert.equal(calls[0], "http://127.0.0.1:20549/api/web-planner/mcp/status");
  assert.equal(reply.readOnlyToolCount, 9);
});

test("web planner background forwards web-planner:mcp-event diagnostics to the mcp event route", async () => {
  const calls = [];
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return { ok: true, status: 200, json: async () => ({ ok: true, count: 3 }) };
    },
  });
  await flush();
  FakeWebSocket.instances[0].emit("open");

  const event = {
    type: "turn_start",
    phase: "prompt_sent",
    promptChars: 123,
    sessionId: "sess-event",
    freshPageReset: true,
  };
  let reply = null;
  h.listeners.message[0]({ type: "web-planner:mcp-event", event }, {}, value => {
    reply = value;
  });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://127.0.0.1:20549/api/web-planner/mcp/event");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { ...event, clientVersion: "0.2.2" });
  assert.equal(reply.ok, true);
  assert.equal(reply.count, 3);

  let replyWithVersion = null;
  h.listeners.message[0](
    { type: "web-planner:mcp-event", event: { ...event, clientVersion: "0.7.0" } },
    {},
    value => {
      replyWithVersion = value;
    }
  );
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[1].init.body).clientVersion, "0.7.0");
  assert.equal(replyWithVersion.ok, true);
});

test("web planner background mcp-event report fails silently when the endpoint is unreachable", async () => {
  const h = createHarness({
    storage: { webPlannerEndpoint: "http://127.0.0.1:20549", webPlannerToken: "tok-123" },
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  await flush();
  FakeWebSocket.instances[0].emit("open");

  let reply = null;
  h.listeners.message[0]({ type: "web-planner:mcp-event", event: { type: "turn_error" } }, {}, value => {
    reply = value;
  });
  await flush();
  assert.equal(reply.ok, false);
  assert.equal(reply.error, "fetch_failed");
  assert.equal((await h.api.reportMcpEvent({ type: "turn_done" })).ok, false);
});
