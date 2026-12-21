import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  compactMcpTool,
  compactServerContext,
  createWebPlannerMcpBridge,
  mcpToolResultText,
  MCP_BRIDGE_LIMITS,
  truncateMcpResult,
  WEB_PLANNER_MCP_PROTOCOL,
} from "../../src/bridge/web-planner/mcp-bridge.js";
import {
  handleWebPlannerRequest,
  resetWebPlannerBridgeForTests,
} from "../../src/bridge/web-planner/http.js";

const DESCRIPTORS = [
  {
    name: "read_file",
    description: "Read a file by line range.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_file",
    description: "Write a text file.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

const EDIT_DESCRIPTOR = {
  name: "edit_file",
  description: "Edit a file in place.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

const APPLY_PATCH_DESCRIPTOR = {
  name: "apply_patch",
  description: "Apply a structured patch.",
  inputSchema: {
    type: "object",
    properties: { patch: { type: "string" } },
    required: ["patch"],
  },
};

function createBridge(overrides = {}) {
  return createWebPlannerMcpBridge({
    descriptorsFor: () => DESCRIPTORS,
    callTool: async () => ({ content: [{ type: "text", text: "tool result" }] }),
    ...overrides,
  });
}

function makeRequest({ method = "GET", body = null } = {}) {
  const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body), "utf8")]);
  req.method = method;
  req.headers = { host: "127.0.0.1:20549" };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

function makeResponse() {
  const out = { statusCode: 0, headers: {}, body: "" };
  return {
    writableEnded: false,
    destroyed: false,
    out,
    writeHead(statusCode, headers) {
      out.statusCode = statusCode;
      out.headers = headers || {};
      return this;
    },
    end(buffer) {
      out.body = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer || "");
      this.writableEnded = true;
    },
  };
}

function loopbackAuth(overrides = {}) {
  return {
    isDirectLoopback: () => true,
    isLoopbackHostHeader: () => true,
    hasCrossSiteWebOrigin: () => false,
    ...overrides,
  };
}

test("web planner mcp bridge: compact catalog keeps name/description/params/readOnly", () => {
  const compact = compactMcpTool(DESCRIPTORS[0]);
  assert.equal(compact.name, "read_file");
  assert.equal(compact.readOnly, true);
  assert.equal(compact.description, "Read a file by line range.");
  assert.deepEqual(compact.params, [
    { name: "path", type: "string", required: true },
    { name: "startLine", type: "integer", required: false },
  ]);
  assert.equal(compactMcpTool(DESCRIPTORS[1]).readOnly, false);
});

test("web planner mcp bridge: compactServerContext keeps only safe host/roots line and strips CLAUDE.md/skills", () => {
  const raw = [
    "Connected to DEV-PC (win32 x64). Roots: C:\\, F:\\.",
    "Priority global instruction (C:\\Users\\Admin\\.claude\\CLAUDE.md):",
    "未经用户明确同意，不要调用 mouse-* 或 agent-desktop。",
    "Default working practices:",
    "- Prefer read_file before editing.",
    "Local skills (139): localmcp-mesh, officecli",
  ].join("\n");
  const compact = compactServerContext(raw, 240);
  assert.match(compact, /Connected to DEV-PC/);
  assert.match(compact, /Roots:/);
  assert.doesNotMatch(compact, /CLAUDE\.md|Priority global|mouse-\*|Local skills|Prefer read_file/);
  assert.ok(compact.length <= 240);
});

test("web planner mcp bridge: listTools defaults to read-only and returns safe serverContext & lean sessionRecap", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-mcp-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridge = createBridge({
    getInstructions: () => "Connected to HOST-1 (win32). Roots: F:\\repo.",
    spillDir: dir,
    callTool: async () => ({ content: [{ type: "text", text: "package name is local-mcp" }] }),
  });

  const readOnly = bridge.listTools({ sessionId: "sess-1" });
  assert.equal(readOnly.ok, true);
  assert.equal(readOnly.protocol, WEB_PLANNER_MCP_PROTOCOL);
  assert.equal(readOnly.count, 1);
  assert.equal(readOnly.totalCount, 2);
  assert.equal(readOnly.readOnlyCount, 1);
  assert.match(readOnly.serverContext, /Connected to HOST-1/);
  assert.equal(readOnly.sessionRecap, "");
  assert.equal(readOnly.sessionCallCount, 0);

  await bridge.callTool("read_file", { path: "package.json" }, { sessionId: "sess-1" });
  const afterCall = bridge.listTools({ sessionId: "sess-1" });
  assert.equal(afterCall.sessionCallCount, 1);
  assert.match(afterCall.sessionRecap, /read_file\(path="package.json"\)/);
  assert.match(afterCall.sessionRecap, /ok,25字/);
  assert.doesNotMatch(afterCall.sessionRecap, /package name is local-mcp/);
  assert.equal(bridge.status().activeSessions, 1);

  // Reload from disk verifies persistence of sessions.json
  const reloaded = createBridge({ spillDir: dir });
  assert.match(reloaded.formatSessionRecap("sess-1"), /read_file\(path="package.json"\)/);

  const cleared = reloaded.clearSession("sess-1");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, 1);
  assert.equal(reloaded.formatSessionRecap("sess-1"), "");
});

test("web planner mcp bridge: write tools are blocked unless allowWrites is set", async () => {
  let calls = 0;
  const bridge = createBridge({
    callTool: async () => {
      calls += 1;
      return { content: [{ type: "text", text: "written" }] };
    },
  });
  const blocked = await bridge.callTool("write_file", { path: "a.txt", content: "x" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "write_tool_blocked");
  assert.equal(calls, 0);
  assert.equal(bridge.status().stats.blocked, 1);

  const allowed = await bridge.callTool("write_file", { path: "a.txt", content: "x" }, { allowWrites: true });
  assert.equal(allowed.ok, true);
  assert.equal(calls, 1);
});

test("web planner mcp bridge: unknown tool returns unknown_tool without calling", async () => {
  let calls = 0;
  const bridge = createBridge({
    callTool: async () => {
      calls += 1;
      return {};
    },
  });
  const out = await bridge.callTool("nope", {});
  assert.equal(out.ok, false);
  assert.equal(out.error, "unknown_tool");
  assert.equal(calls, 0);
});

test("web planner mcp bridge: long results are truncated and spilled to disk", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-mcp-spill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const full = "abcdefghij".repeat(30);
  const bridge = createBridge({
    callTool: async () => ({ content: [{ type: "text", text: full }] }),
    spillDir: dir,
    maxResultChars: 25,
    now: () => 1234,
  });
  const out = await bridge.callTool("read_file", {}, { sessionId: "s-spill" });
  assert.equal(out.ok, true);
  assert.equal(out.result.truncated, true);
  assert.equal(out.result.chars, full.length);
  assert.ok(out.result.spillPath);
  assert.ok(out.result.text.startsWith("abcdefghij".repeat(2).slice(0, 25)));
  assert.match(out.result.text, /\[LocalMCP\] 工具结果共 300 字/);
  assert.equal(await readFile(out.result.spillPath, "utf8"), full);
  assert.match(bridge.formatSessionRecap("s-spill"), /全文:/);
});

test("web planner mcp bridge: default budgets are tightened for the Google AI Mode window", () => {
  assert.equal(MCP_BRIDGE_LIMITS.maxResultChars, 4000);
  assert.equal(MCP_BRIDGE_LIMITS.maxSessionEntries, 5);
  assert.equal(MCP_BRIDGE_LIMITS.maxSessionRecapChars, 320);
  assert.equal(MCP_BRIDGE_LIMITS.maxServerContextChars, 160);
  assert.equal(createBridge().status().maxResultChars, 4000);
  const longContext = `Connected to DEV-PC (win32 x64). Roots: ${"C:\\, ".repeat(80)}`;
  assert.ok(compactServerContext(longContext).length <= 160);
});

test("web planner mcp bridge: default maxResultChars truncates at 4000 chars and still spills", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-mcp-default-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const full = "a".repeat(4500);
  const bridge = createBridge({
    callTool: async () => ({ content: [{ type: "text", text: full }] }),
    spillDir: dir,
  });
  const out = await bridge.callTool("read_file", { path: "big.txt" });
  assert.equal(out.result.truncated, true);
  assert.equal(out.result.chars, 4500);
  assert.ok(out.result.text.startsWith("a".repeat(4000)));
  assert.ok(out.result.spillPath);
  assert.match(out.result.text, /工具结果共 4500 字/);
});

test("web planner mcp bridge: write tool success returns a compact receipt without sha256 JSON", async () => {
  const writeText = JSON.stringify({
    path: "F:\\my_write\\voice_novel\\灵感.md",
    mode: "overwrite",
    encoding: "utf8",
    bytesWritten: 5559,
    totalSize: 5559,
    sha256: "f".repeat(64),
  });
  const editText = JSON.stringify({
    ok: true,
    path: "F:\\my_write\\notes.md",
    dryRun: false,
    editsApplied: 2,
    replacements: 3,
    totalLinesBefore: 10,
    totalLinesAfter: 12,
    diff: "-old\n+new",
  });
  const patchText = JSON.stringify({
    ok: true,
    dryRun: false,
    format: "apply_patch",
    summary: { added: 1, updated: 2, moved: 0, deleted: 0 },
    files: [
      { action: "update", path: "F:\\my_write\\a.txt" },
      { action: "update", path: "F:\\my_write\\b.txt" },
    ],
  });
  const texts = { write_file: writeText, edit_file: editText, apply_patch: patchText };
  const bridge = createBridge({
    descriptorsFor: () => [...DESCRIPTORS, EDIT_DESCRIPTOR, APPLY_PATCH_DESCRIPTOR],
    callTool: async name => ({ content: [{ type: "text", text: texts[name] }] }),
  });

  const writeOut = await bridge.callTool(
    "write_file",
    { path: "F:\\my_write\\voice_novel\\灵感.md", content: "x" },
    { allowWrites: true }
  );
  assert.equal(writeOut.result.chars, writeText.length);
  assert.equal(writeOut.result.shownChars, writeOut.result.text.length);
  assert.equal(writeOut.result.truncated, false);
  assert.equal(writeOut.result.spillPath, "");
  assert.ok(writeOut.result.text.length <= 200);
  assert.equal(writeOut.result.text.includes("\n"), false);
  assert.equal(writeOut.result.text.includes("sha256"), false);
  assert.equal(writeOut.result.text.includes("f".repeat(64)), false);
  assert.ok(writeOut.result.text.includes("write_file 成功："));
  assert.ok(writeOut.result.text.includes("灵感.md"));
  assert.ok(writeOut.result.text.includes("5559 字节"));
  assert.ok(writeOut.result.text.includes("mode=overwrite"));

  const editOut = await bridge.callTool("edit_file", { path: "F:\\my_write\\notes.md" }, { allowWrites: true });
  assert.ok(editOut.result.text.length <= 200);
  assert.equal(editOut.result.text.includes("\n"), false);
  assert.ok(editOut.result.text.includes("edit_file 成功："));
  assert.ok(editOut.result.text.includes("修改 2 处"));
  assert.ok(editOut.result.text.includes("替换 3 处"));
  assert.ok(editOut.result.text.includes("10→12 行"));
  assert.equal(editOut.result.text.includes("diff"), false);

  const patchOut = await bridge.callTool("apply_patch", { patch: "*** Begin Patch" }, { allowWrites: true });
  assert.ok(patchOut.result.text.length <= 200);
  assert.equal(patchOut.result.text.includes("\n"), false);
  assert.ok(patchOut.result.text.includes("apply_patch 成功："));
  assert.ok(patchOut.result.text.includes("a.txt"));
  assert.ok(patchOut.result.text.includes("2 个文件"));
  assert.ok(patchOut.result.text.includes("新增 1，更新 2，删除 0"));
});

test("web planner mcp bridge: write tool errors keep the raw error text", async () => {
  const bridge = createBridge({
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "Permission denied" }] }),
  });
  const out = await bridge.callTool("write_file", { path: "a.txt", content: "x" }, { allowWrites: true });
  assert.equal(out.result.isError, true);
  assert.equal(out.result.text, "Permission denied");
});

test("web planner mcp bridge: session recap stays within 320 chars and keeps at most 5 entries", async () => {
  const bridge = createBridge({
    callTool: async () => ({ content: [{ type: "text", text: "x".repeat(200) }] }),
  });
  for (let i = 0; i < 7; i += 1) {
    await bridge.callTool("read_file", { path: `file-${i}-${"p".repeat(40)}.txt` }, { sessionId: "s-recap-budget" });
  }
  const info = bridge.listTools({ sessionId: "s-recap-budget" });
  assert.equal(info.sessionCallCount, 5);
  assert.ok(info.sessionRecap.length <= 320);
  assert.match(info.sessionRecap, /file-6-/);
  assert.doesNotMatch(info.sessionRecap, /file-0-/);
  assert.ok(info.sessionRecap.split("\n").filter(Boolean).length <= 5);
});

test("web planner mcp bridge: error results and argument validation stay explicit", async () => {
  const bridge = createBridge({
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "boom" }] }),
  });
  const out = await bridge.callTool("read_file", {});
  assert.equal(out.ok, true);
  assert.equal(out.result.isError, true);
  assert.equal(out.result.text, "boom");

  assert.equal((await bridge.callTool("", {})).error, "tool_name_required");
  assert.equal((await bridge.callTool("read_file", [])).error, "arguments_must_be_object");
});

test("web planner mcp bridge: trims text and falls back to structuredContent", () => {
  assert.equal(mcpToolResultText({ content: [{ type: "text", text: " a " }, { type: "text", text: "b " }] }), "a \nb");
  assert.equal(mcpToolResultText({ structuredContent: { ok: true } }), '{"ok":true}');
  assert.deepEqual(truncateMcpResult("short", 100), { text: "short", truncated: false, originalChars: 5 });
  assert.equal(MCP_BRIDGE_LIMITS.maxResultChars, 4000);
});

test("web planner mcp bridge http: tools / call / status / session-clear routes are loopback-only", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();
  const calls = [];
  const mcpBridge = createBridge({
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: "text", text: "hello from read_file" }] };
    },
  });

  const callRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({
      method: "POST",
      body: { name: "read_file", arguments: { path: "a.txt" }, sessionId: "s1" },
    }),
    callRes,
    new URL("http://localhost/api/web-planner/mcp/call"),
    { auth, mcpBridge }
  );
  assert.equal(callRes.out.statusCode, 200);
  const callBody = JSON.parse(callRes.out.body);
  assert.equal(callBody.ok, true);
  assert.equal(callBody.result.text, "hello from read_file");
  assert.equal(callBody.result.sessionCallCount, 1);
  assert.deepEqual(calls, [{ name: "read_file", args: { path: "a.txt" } }]);

  const toolsRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    toolsRes,
    new URL("http://localhost/api/web-planner/mcp/tools?sessionId=s1&cv=0.5.0"),
    { auth, mcpBridge }
  );
  assert.equal(toolsRes.out.statusCode, 200);
  const toolsBody = JSON.parse(toolsRes.out.body);
  assert.equal(toolsBody.ok, true);
  assert.equal(toolsBody.count, 1);
  assert.match(toolsBody.sessionRecap, /read_file\(path="a.txt"\)/);

  const statusRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    statusRes,
    new URL("http://localhost/api/web-planner/mcp/status"),
    { auth, mcpBridge, localOrigin: "http://127.0.0.1:20549" }
  );
  assert.equal(statusRes.out.statusCode, 200);
  const statusBody = JSON.parse(statusRes.out.body);
  assert.equal(statusBody.readOnlyToolCount, 1);
  assert.equal(statusBody.activeSessions, 1);
  assert.equal(statusBody.localOrigin, "http://127.0.0.1:20549");
  assert.equal(statusBody.stats.toolsRequests, 1);
  assert.equal(statusBody.stats.lastToolsRequest.sessionId, "s1");
  assert.equal(statusBody.stats.lastToolsRequest.count, toolsBody.count);
  assert.equal(statusBody.stats.lastToolsRequest.clientVersion, "0.5.0");
  assert.ok(Array.isArray(statusBody.recentEvents));

  const clearRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { sessionId: "s1" } }),
    clearRes,
    new URL("http://localhost/api/web-planner/mcp/session/clear"),
    { auth, mcpBridge }
  );
  assert.equal(clearRes.out.statusCode, 200);
  assert.equal(JSON.parse(clearRes.out.body).cleared, 1);

  const blockedRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { name: "write_file", arguments: { path: "a", content: "b" } } }),
    blockedRes,
    new URL("http://localhost/api/web-planner/mcp/call"),
    { auth, mcpBridge }
  );
  assert.equal(blockedRes.out.statusCode, 403);
  assert.equal(JSON.parse(blockedRes.out.body).error, "write_tool_blocked");

  const unavailableRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    unavailableRes,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth }
  );
  assert.equal(unavailableRes.out.statusCode, 503);

  const forbiddenRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    forbiddenRes,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth: loopbackAuth({ isDirectLoopback: () => false }), mcpBridge }
  );
  assert.equal(forbiddenRes.out.statusCode, 403);
});

test("web planner mcp bridge: listTools increments toolsRequests and records lastToolsRequest", () => {
  const bridge = createBridge({ now: () => 1700000000123 });
  const initial = bridge.status();
  assert.equal(initial.stats.toolsRequests, 0);
  assert.equal(initial.stats.lastToolsRequest, null);
  assert.deepEqual(initial.recentEvents, []);

  const listed = bridge.listTools({ includeWrites: true, sessionId: "sess-stats", clientVersion: "0.5.0" });
  const afterFirst = bridge.status();
  assert.equal(afterFirst.stats.toolsRequests, 1);
  assert.deepEqual(afterFirst.stats.lastToolsRequest, {
    at: 1700000000123,
    includeWrites: true,
    sessionId: "sess-stats",
    count: listed.count,
    sessionCallCount: 0,
    clientVersion: "0.5.0",
  });
  assert.equal(afterFirst.stats.calls, 0);

  const readOnly = bridge.listTools({});
  const afterSecond = bridge.status();
  assert.equal(afterSecond.stats.toolsRequests, 2);
  assert.equal(afterSecond.stats.lastToolsRequest.includeWrites, false);
  assert.equal(afterSecond.stats.lastToolsRequest.sessionId, "");
  assert.equal(afterSecond.stats.lastToolsRequest.count, readOnly.count);
  assert.equal(afterSecond.stats.lastToolsRequest.sessionCallCount, readOnly.sessionCallCount);
  assert.equal("clientVersion" in afterSecond.stats.lastToolsRequest, false);
});

test("web planner mcp bridge: listTools cleans and truncates clientVersion to 24 chars", () => {
  const bridge = createBridge({ now: () => 1700000000999 });

  bridge.listTools({ clientVersion: "  0.5.0\n " });
  assert.equal(bridge.status().stats.lastToolsRequest.clientVersion, "0.5.0");

  bridge.listTools({ clientVersion: "v".repeat(64) });
  assert.equal(bridge.status().stats.lastToolsRequest.clientVersion.length, 24);
  assert.equal(bridge.status().stats.lastToolsRequest.clientVersion, "v".repeat(24));

  bridge.listTools({ clientVersion: "   " });
  assert.equal("clientVersion" in bridge.status().stats.lastToolsRequest, false);
});

test("web planner mcp bridge: recordEvent keeps a 15-item ring of whitelisted metadata only", () => {
  const bridge = createBridge({ now: () => 999 });
  assert.deepEqual(bridge.status().recentEvents, []);

  for (let i = 0; i < 20; i += 1) {
    const result = bridge.recordEvent({
      at: 1000 + i,
      type: "turn_start",
      phase: `p${i}`,
      error: "none",
      sessionId: `session-${i}`,
      promptChars: 100 + i,
      attachmentsCount: i % 3,
      needFullCatalog: true,
      includeWrites: false,
      googleTurns: i,
      freshPageReset: i % 2 === 0,
      retried: false,
      sessionTurn: i,
      toolRounds: i % 4,
      answerChars: 200 + i,
      elapsedMs: 30 + i,
      readyMarkerHit: i % 2 === 1,
      modelRefusal: i % 5 === 0,
      writeIntent: i % 3 === 0,
      clientVersion: "0.5.0",
      refusalKind: "model_local_access",
      threadHeavy: i % 2 === 1,
      retryReason: "platform_refusal",
      question: "绝密用户提问原文",
      text: "绝密文件内容",
      path: "F:\\secret\\file.txt",
      nested: { anything: true },
    });
    assert.equal(result.ok, true);
    assert.equal(result.count, Math.min(i + 1, 15));
  }

  const events = bridge.status().recentEvents;
  assert.equal(events.length, 15);
  assert.equal(events[0].phase, "p5");
  assert.equal(events[14].phase, "p19");
  assert.equal(events[14].at, 1019);
  const allowed = new Set([
    "at",
    "type",
    "phase",
    "error",
    "sessionId",
    "promptChars",
    "attachmentsCount",
    "needFullCatalog",
    "includeWrites",
    "googleTurns",
    "freshPageReset",
    "retried",
    "sessionTurn",
    "toolRounds",
    "answerChars",
    "elapsedMs",
    "readyMarkerHit",
    "modelRefusal",
    "writeIntent",
    "clientVersion",
    "refusalKind",
    "threadHeavy",
    "retryReason",
  ]);
  for (const event of events) {
    for (const key of Object.keys(event)) assert.ok(allowed.has(key), `unexpected field: ${key}`);
  }
  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /绝密|secret|question|nested/);
  assert.equal(events[0].promptChars, 105);
  assert.equal(events[0].sessionTurn, 5);
  assert.equal(events[0].toolRounds, 1);
  assert.equal(events[0].answerChars, 205);
  assert.equal(events[0].elapsedMs, 35);
  assert.equal(events[0].readyMarkerHit, true);
  assert.equal(events[0].modelRefusal, true);
  assert.equal(events[0].writeIntent, false);
  assert.equal(events[0].clientVersion, "0.5.0");
  assert.equal(events[0].refusalKind, "model_local_access");
  assert.equal(events[0].threadHeavy, true);
  assert.equal(events[0].retryReason, "platform_refusal");

  // status() returns copies, not the live ring entries.
  events[0].phase = "mutated";
  assert.equal(bridge.status().recentEvents[0].phase, "p5");
});

test("web planner mcp bridge: recentEvent text fields are truncated and unknown payloads stripped", () => {
  const bridge = createBridge({ now: () => 321 });
  bridge.recordEvent({
    type: "turn_done",
    phase: "answering",
    error: "none",
    clientVersion: "v".repeat(60),
    refusalKind: "r".repeat(60),
    retryReason: "platform_refusal".repeat(4),
    threadHeavy: true,
    answerText: "绝密回答正文",
    path: "F:\\secret\\file.txt",
  });
  const [event] = bridge.status().recentEvents;
  assert.equal(event.clientVersion.length, 24);
  assert.equal(event.refusalKind.length, 24);
  assert.equal(event.retryReason.length, 24);
  assert.equal(event.threadHeavy, true);
  assert.equal("answerText" in event, false);
  assert.equal("path" in event, false);
  assert.doesNotMatch(JSON.stringify(event), /绝密|secret/);

  // threadHeavy only accepts booleans; retryReason only accepts strings.
  bridge.recordEvent({ type: "turn_retry", threadHeavy: "yes", retryReason: 7 });
  const last = bridge.status().recentEvents.slice(-1)[0];
  assert.equal("threadHeavy" in last, false);
  assert.equal("retryReason" in last, false);
});

test("web planner mcp bridge http: mcp/event route is loopback-only and records whitelisted events", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();
  const bridge = createBridge({ now: () => 4444 });

  const okRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({
      method: "POST",
      body: { type: "prompt_sent", phase: "first", promptChars: 321, sessionId: "s-evt", question: "不要记录原文" },
    }),
    okRes,
    new URL("http://localhost/api/web-planner/mcp/event"),
    { auth, mcpBridge: bridge }
  );
  assert.equal(okRes.out.statusCode, 200);
  const okBody = JSON.parse(okRes.out.body);
  assert.equal(okBody.ok, true);
  assert.equal(okBody.count, 1);
  const events = bridge.status().recentEvents;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "prompt_sent");
  assert.equal(events[0].phase, "first");
  assert.equal(events[0].promptChars, 321);
  assert.equal(events[0].sessionId, "s-evt");
  assert.equal(events[0].at, 4444);
  assert.equal("question" in events[0], false);

  const forbiddenRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { type: "x" } }),
    forbiddenRes,
    new URL("http://localhost/api/web-planner/mcp/event"),
    { auth: loopbackAuth({ isDirectLoopback: () => false }), mcpBridge: bridge }
  );
  assert.equal(forbiddenRes.out.statusCode, 403);

  const unavailableRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { type: "x" } }),
    unavailableRes,
    new URL("http://localhost/api/web-planner/mcp/event"),
    { auth }
  );
  assert.equal(unavailableRes.out.statusCode, 503);
  assert.equal(JSON.parse(unavailableRes.out.body).error, "mcp_bridge_unavailable");

  const tooBigRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { type: "x", pad: "a".repeat(5000) } }),
    tooBigRes,
    new URL("http://localhost/api/web-planner/mcp/event"),
    { auth, mcpBridge: bridge }
  );
  assert.equal(tooBigRes.out.statusCode, 400);
  assert.equal(JSON.parse(tooBigRes.out.body).error, "invalid_json");
});
