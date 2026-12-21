import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  broadcastWebPlannerToolsChanged,
  getWebPlannerBridgeState,
  handleWebPlannerRequest,
  initWebPlannerPairing,
  resetWebPlannerBridgeForTests,
  revokeAllWebPlannerTokens,
} from "../../src/bridge/web-planner/http.js";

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

test("web planner http: pair issue -> redeem -> verify -> one-time code + status", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();

  const issueRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST" }),
    issueRes,
    new URL("http://localhost/api/web-planner/pair/issue"),
    { auth, localOrigin: "http://127.0.0.1:20549" }
  );
  const issue = JSON.parse(issueRes.out.body);
  assert.equal(issueRes.out.statusCode, 200);
  assert.equal(issue.ok, true);
  assert.match(issue.code, /^\d{6}$/);
  assert.equal(issue.localOrigin, "http://127.0.0.1:20549");

  const redeemRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { code: issue.code } }),
    redeemRes,
    new URL("http://localhost/api/web-planner/pair/redeem"),
    { auth }
  );
  const redeemed = JSON.parse(redeemRes.out.body);
  assert.equal(redeemRes.out.statusCode, 200);
  assert.match(redeemed.token, /^[0-9a-f]{64}$/);

  const verifyRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    verifyRes,
    new URL(`http://localhost/api/web-planner/pair/verify?token=${redeemed.token}`),
    { auth }
  );
  assert.equal(JSON.parse(verifyRes.out.body).valid, true);

  const statusRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    statusRes,
    new URL("http://localhost/api/web-planner/status"),
    { auth, localOrigin: "http://127.0.0.1:20549" }
  );
  const status = JSON.parse(statusRes.out.body);
  assert.equal(statusRes.out.statusCode, 200);
  assert.equal(status.pairedCount, 1);
  assert.equal(status.localOrigin, "http://127.0.0.1:20549");

  const reuseRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { code: issue.code } }),
    reuseRes,
    new URL("http://localhost/api/web-planner/pair/redeem"),
    { auth }
  );
  assert.equal(reuseRes.out.statusCode, 400);
  assert.equal(JSON.parse(reuseRes.out.body).error, "invalid_or_expired_code");
});

test("web planner http: pairing tokens persist across reload and revokeAll clears sockets & tokens", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wp-pair-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "pairing-tokens.json");
  resetWebPlannerBridgeForTests({ storePath });
  const auth = loopbackAuth();

  const issueRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST" }),
    issueRes,
    new URL("http://localhost/api/web-planner/pair/issue"),
    { auth }
  );
  const { code } = JSON.parse(issueRes.out.body);

  const redeemRes = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "POST", body: { code } }),
    redeemRes,
    new URL("http://localhost/api/web-planner/pair/redeem"),
    { auth }
  );
  const { token } = JSON.parse(redeemRes.out.body);

  // Simulate server restart reloading pairing store from disk
  initWebPlannerPairing({ storePath });
  const verifyAfterReload = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    verifyAfterReload,
    new URL(`http://localhost/api/web-planner/pair/verify?token=${token}`),
    { auth }
  );
  assert.equal(JSON.parse(verifyAfterReload.out.body).valid, true);

  const closed = [];
  getWebPlannerBridgeState().sockets.add({
    sendText: () => {},
    close: (closeCode, reason) => closed.push({ closeCode, reason }),
  });
  revokeAllWebPlannerTokens();
  assert.deepEqual(closed, [{ closeCode: 4001, reason: "secret_rotated" }]);

  initWebPlannerPairing({ storePath });
  const verifyAfterRevoke = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    verifyAfterRevoke,
    new URL(`http://localhost/api/web-planner/pair/verify?token=${token}`),
    { auth }
  );
  assert.equal(JSON.parse(verifyAfterRevoke.out.body).valid, false);
});

test("web planner http: rejects non-loopback requests and removed legacy routes", async () => {
  resetWebPlannerBridgeForTests();
  const blocked = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    blocked,
    new URL("http://localhost/api/web-planner/status"),
    { auth: loopbackAuth({ isDirectLoopback: () => false }) }
  );
  assert.equal(blocked.out.statusCode, 403);
  assert.equal(JSON.parse(blocked.out.body).error, "loopback_only");

  for (const removedPath of ["/api/web-planner/nope", "/api/web-planner/runs", "/api/web-planner/file-runs"]) {
    const missing = makeResponse();
    await handleWebPlannerRequest(
      makeRequest({ method: "GET" }),
      missing,
      new URL(`http://localhost${removedPath}`),
      { auth: loopbackAuth() }
    );
    assert.equal(missing.out.statusCode, 404, removedPath);
  }
});

test("web planner http: broadcastWebPlannerToolsChanged notifies connected sockets", () => {
  resetWebPlannerBridgeForTests();
  const sent = [];
  getWebPlannerBridgeState().sockets.add({ sendText: text => sent.push(JSON.parse(text)) });

  broadcastWebPlannerToolsChanged("hash-abc");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "web-planner:tools-changed");
  assert.equal(sent[0].toolsHash, "hash-abc");
});

test("web planner http: mcp/tools route forwards cv as clientVersion", async () => {
  resetWebPlannerBridgeForTests();
  const auth = loopbackAuth();
  const captured = [];
  const mcpBridge = {
    listTools(options) {
      captured.push(options);
      return { ok: true, count: 0, tools: [] };
    },
  };

  const withCv = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    withCv,
    new URL("http://localhost/api/web-planner/mcp/tools?writes=1&sessionId=s-cv&cv=0.5.0"),
    { auth, mcpBridge }
  );
  assert.equal(withCv.out.statusCode, 200);
  assert.deepEqual(captured[0], { includeWrites: true, sessionId: "s-cv", clientVersion: "0.5.0" });

  const noCv = makeResponse();
  await handleWebPlannerRequest(
    makeRequest({ method: "GET" }),
    noCv,
    new URL("http://localhost/api/web-planner/mcp/tools"),
    { auth, mcpBridge }
  );
  assert.equal(noCv.out.statusCode, 200);
  assert.deepEqual(captured[1], { includeWrites: false, sessionId: "", clientVersion: "" });
});
