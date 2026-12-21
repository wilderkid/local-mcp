#!/usr/bin/env node
/**
 * LocalMCP Google AI Mode Extension - real E2E.
 *
 * Loads the unpacked extension into a fresh Tabbit Browser profile, pairs it
 * with an isolated local server, opens Google AI 模式 and sends a `/mcp ...`
 * question with a REAL trusted click on the page's send button. The content
 * script activates a persistent MCP session, injects the LocalMCP tool
 * catalog, routes the localmcp_call JSON through the loopback MCP bridge, and
 * produces a final answer containing the needle from a local file.
 *
 * Not part of CI. Run on Windows with Tabbit Browser + the unpacked extension.
 */

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MCP_NEEDLE = "MCP-NEEDLE-7788";

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function requestJson(origin, method, pathname, body) {
  const init = { method, signal: AbortSignal.timeout(30000) };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(origin + pathname, init);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { status: response.status, data, text };
}

export function startLocalServer({ port, runtimeDir, secretKey }) {
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    CONNECTION_MODE: "local",
    SECRET_KEY: secretKey,
    ALLOW_AGENTS: "1",
    ALLOW_WRITES: "0",
    ALLOW_SHELL: "0",
    LOCALMCP_RUNTIME_DIR: runtimeDir,
    LOCAL_CONTROL_ROOTS: runtimeDir,
  };
  const child = spawn(process.execPath, [path.join(ROOT, "src", "server.js")], {
    cwd: runtimeDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const log = { stdout: "", stderr: "" };
  child.stdout.on("data", chunk => {
    log.stdout = (log.stdout + chunk).slice(-8000);
  });
  child.stderr.on("data", chunk => {
    log.stderr = (log.stderr + chunk).slice(-8000);
  });
  return { child, log };
}

export async function waitForHealth(origin, server, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error(`server exited early (${server.child.exitCode}): ${server.log.stderr.slice(-1000)}`);
    }
    try {
      const response = await fetch(origin + "/health", { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {}
    await delay(200);
  }
  throw new Error(`server did not become healthy: ${server.log.stderr.slice(-1000)}`);
}

export function resolveBrowserPath(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.TABBIT_BROWSER_PATH) candidates.push(process.env.TABBIT_BROWSER_PATH);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const instancesDir = path.join(process.env.LOCALAPPDATA, "Tabbit", "LocalAgent", "instances");
    try {
      for (const name of readdirSync(instancesDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const info = JSON.parse(readFileSync(path.join(instancesDir, name), "utf8"));
          if (info?.browserPath) candidates.push(String(info.browserPath));
        } catch {}
      }
    } catch {}
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Tabbit Browser not found. Pass --browser <path> or set TABBIT_BROWSER_PATH.");
}

export function launchBrowser({ browserPath, profileDir, cdpPort, extensionDir }) {
  return spawn(
    browserPath,
    [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore", detached: false, windowsHide: false }
  );
}

export async function waitForCdp(cdpPort, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`browser exited early (${child.exitCode})`);
    try {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {}
    await delay(200);
  }
  throw new Error("browser CDP endpoint did not become ready");
}

async function listTargets(cdpPort) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(3000) });
  return response.json();
}

export async function waitForExtensionId(cdpPort, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(cdpPort);
      const worker = targets.find(
        item => item.type === "service_worker" && /^chrome-extension:\/\/[^/]+\/src\/background\.js/.test(item.url)
      );
      if (worker) return new URL(worker.url).hostname;
    } catch {}
    await delay(300);
  }
  throw new Error("extension service worker target not found");
}

export async function newPageTarget(cdpPort, url) {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
    signal: AbortSignal.timeout(10000),
  });
  ensure(response.ok, `could not create page target: ${response.status}`);
  return response.json();
}

export async function openCdpSession(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP websocket failed to open")), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener("message", event => {
    let message = null;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!message.id) {
      for (const listener of listeners) {
        try {
          listener(message);
        } catch {}
      }
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(String(message.error.message || "CDP error")));
    else entry.resolve(message.result);
  });
  return {
    ws,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export async function cdpEval(session, expression) {
  const result = await session.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(`CDP eval failed: ${result.exceptionDetails.text || JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result ? result.result.value : undefined;
}

export async function waitForCondition(check, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = String(error?.message || error);
    }
    await delay(intervalMs);
  }
  return null;
}

export function parseCliArgs(argv = []) {
  const options = {
    timeoutMs: 300000,
    reportPath: "",
    extensionDir: path.join(ROOT, "extension"),
    browserPath: "",
    keepProfile: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : "";
    const takeValue = () => (eq >= 0 ? inline : String(argv[++i] ?? ""));
    switch (name) {
      case "--timeout-ms":
        options.timeoutMs = Number(takeValue());
        break;
      case "--report":
        options.reportPath = takeValue();
        break;
      case "--extension-dir":
        options.extensionDir = path.resolve(takeValue());
        break;
      case "--browser":
        options.browserPath = takeValue();
        break;
      case "--keep-profile":
        options.keepProfile = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${raw}`);
    }
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 30000) {
    throw new Error("--timeout-ms must be at least 30000");
  }
  return options;
}

function helpText() {
  return [
    "Usage: node scripts/web-planner-mcp-e2e.mjs [options]",
    "  --timeout-ms <ms>       overall wait budget (default 300000)",
    "  --report <path>         write a JSON report",
    "  --extension-dir <dir>   unpacked extension directory",
    "  --browser <path>        Tabbit Browser executable",
    "  --keep-profile          keep the temporary browser profile",
  ].join("\n");
}

function writeNeedleFile(filePath) {
  const text = ["LocalMCP MCP plug-in E2E fixture", `暗号：${MCP_NEEDLE}`, "请只回答这个暗号。"].join("\n");
  writeFileSync(filePath, text, "utf8");
  return text.length;
}

async function setComposerAndSend(google, question) {
  const value = JSON.stringify(question);
  const setResult = await cdpEval(
    google,
    `(() => {
      const composer = document.querySelector("textarea");
      if (!composer) return "no-composer";
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")
        || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(composer), "value");
      desc.set.call(composer, ${value});
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      composer.dispatchEvent(new Event("change", { bubbles: true }));
      composer.focus();
      return composer.value.length;
    })()`
  );
  if (setResult === "no-composer") throw new Error("no composer while setting the question");

  const rect = await waitForCondition(async () => {
    const info = await cdpEval(
      google,
      `(() => {
        const b = Array.from(document.querySelectorAll("button,[role=button]"))
          .find(el => (el.getAttribute("aria-label") === "发送" || String(el.getAttribute("aria-label") || "").toLowerCase() === "send") && el.offsetWidth > 0 && el.offsetHeight > 0);
        if (!b) return null;
        if (b.disabled || b.getAttribute("aria-disabled") === "true") return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`
    );
    return info;
  }, 30000);
  if (!rect) throw new Error("send button did not become enabled");

  await google.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await google.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: rect.x,
    y: rect.y,
    button: "left",
    clickCount: 1,
  });
  await google.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: rect.x,
    y: rect.y,
    button: "left",
    clickCount: 1,
  });
  return true;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    console.error(String(error?.message || error));
    return 2;
  }
  if (options.help) {
    console.log(helpText());
    return 0;
  }

  const startedAt = Date.now();
  const report = { ok: false, steps: [] };
  const step = (name, details = {}) => {
    report.steps.push({ name, at: new Date().toISOString(), ...details });
    console.error(`[web-planner-mcp-e2e] ${name} ${JSON.stringify(details)}`);
  };

  const runtimeDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-mcp-e2e-"));
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "localmcp-web-planner-mcp-profile-"));
  let server = null;
  let browser = null;
  const sessions = [];
  let origin = "";
  let keepVisibleTimer = null;

  try {
    const notePath = path.join(runtimeDir, "mcp-note.txt");
    report.noteChars = writeNeedleFile(notePath);
    report.notePath = notePath;
    const question = `/mcp 请用本机工具读取文件 ${notePath}，然后告诉我文件里的暗号是什么。`;
    report.question = question;

    const port = await findFreePort();
    origin = `http://127.0.0.1:${port}`;
    const secretKey = randomBytes(16).toString("hex");
    server = startLocalServer({ port, runtimeDir, secretKey });
    await waitForHealth(origin, server);
    step("server:healthy", { origin });

    const issued = await requestJson(origin, "POST", "/api/web-planner/pair/issue", {});
    ensure(/^\d{6}$/.test(String(issued.data?.code || "")), `pair issue failed: ${issued.text}`);

    const browserPath = resolveBrowserPath(options.browserPath);
    const cdpPort = await findFreePort();
    browser = launchBrowser({ browserPath, profileDir, cdpPort, extensionDir: options.extensionDir });
    await waitForCdp(cdpPort, browser);
    const extensionId = await waitForExtensionId(cdpPort);
    step("extension:loaded", { extensionId, browserPath });

    const popupTarget = await newPageTarget(cdpPort, `chrome-extension://${extensionId}/src/popup.html`);
    const popup = await openCdpSession(popupTarget.webSocketDebuggerUrl);
    sessions.push(popup);
    await waitForCondition(async () => cdpEval(popup, "document.readyState === 'complete'"), 15000);
    await delay(300);
    await cdpEval(
      popup,
      `(() => {
        document.getElementById("endpoint").value = ${JSON.stringify(origin)};
        document.getElementById("code").value = ${JSON.stringify(issued.data.code)};
        document.getElementById("pair").click();
        return true;
      })()`
    );
    const connected = await waitForCondition(
      async () =>
        cdpEval(popup, "chrome.runtime.sendMessage({type:'web-planner:get-state'}).then(s => Boolean(s && s.connected))"),
      20000
    );
    ensure(connected, "extension did not connect after popup pairing");
    step("popup:paired", {});

    const enabled = await cdpEval(
      popup,
      `chrome.storage.local.set({ webPlannerMcpEnabled: true }).then(() => true)`
    );
    ensure(enabled === true, "could not enable the MCP plug-in toggle");
    step("mcp:enabled", {});

    const googleTarget = await newPageTarget(cdpPort, "https://www.google.com/search?udm=50");
    const google = await openCdpSession(googleTarget.webSocketDebuggerUrl);
    sessions.push(google);
    await google.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await google.send("Page.setWebLifecycleState", { state: "active" });
    await google.send("Page.bringToFront");
    keepVisibleTimer = setInterval(() => {
      void google.send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
      void google.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    }, 1000);

    const composerReady = await waitForCondition(
      async () => cdpEval(google, "document.visibilityState === 'visible' && Boolean(document.querySelector('textarea'))"),
      30000
    );
    ensure(composerReady, "Google AI 模式 composer did not appear");
    const contentReady = await waitForCondition(
      async () => cdpEval(google, "document.documentElement.getAttribute('data-lmcp-content') === '1'"),
      30000
    );
    ensure(contentReady, "content script did not mark the Google AI 模式 page");
    const barReady = await waitForCondition(
      async () => cdpEval(google, "Boolean(document.querySelector('[data-lmcp-mcp-bar]'))"),
      30000
    );
    ensure(barReady, "MCP plug-in status bar did not appear");
    step("google:ready", {});

    await setComposerAndSend(google, question);
    step("question:sent", {});

    const done = await waitForCondition(
      async () =>
        cdpEval(
          google,
          "document.querySelector('[data-lmcp-mcp-bar]')?.getAttribute('data-lmcp-mcp-phase') === 'done'"
        ),
      options.timeoutMs
    );
    if (!done) {
      const phase = await cdpEval(
        google,
        "document.querySelector('[data-lmcp-mcp-bar]')?.getAttribute('data-lmcp-mcp-phase') || 'missing'"
      );
      throw new Error(`MCP plug-in did not reach done (phase=${phase})`);
    }
    step("mcp:done", {});

    const bodyText = await cdpEval(google, "document.body.innerText");
    report.bodyPreview = String(bodyText || "").slice(-2000);
    ensure(String(bodyText || "").includes(MCP_NEEDLE), "final answer does not contain the expected needle");
    step("answer:verified", {});

    const mcpStatus = await requestJson(origin, "GET", "/api/web-planner/mcp/status");
    report.mcpStatus = mcpStatus.data;
    ensure(Number(mcpStatus.data?.stats?.calls || 0) >= 1, "expected at least one MCP tool call");
    ensure(Number(mcpStatus.data?.readOnlyToolCount || 0) >= 1, "expected read-only tools in the catalog");
    step("mcp:status", { calls: mcpStatus.data?.stats?.calls || 0 });

    report.ok = true;
  } catch (error) {
    report.error = String(error?.stack || error);
    console.error(`[web-planner-mcp-e2e] FAILED: ${report.error}`);
  } finally {
    if (keepVisibleTimer) clearInterval(keepVisibleTimer);
    for (const session of sessions) session.close();
    if (server) {
      try {
        server.child.kill();
      } catch {}
    }
    if (browser) {
      try {
        execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
      await delay(500);
    }
    try {
      if (!options.keepProfile) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {}
    try {
      rmSync(runtimeDir, { recursive: true, force: true });
    } catch {}
  }

  report.durationMs = Date.now() - startedAt;
  if (options.reportPath) {
    try {
      writeFileSync(path.resolve(options.reportPath), JSON.stringify(report, null, 2), "utf8");
    } catch (error) {
      report.ok = false;
      console.error(String(error?.message || error));
    }
  }
  console.log(
    JSON.stringify({
      ok: report.ok,
      durationMs: report.durationMs,
      error: report.error ? String(report.error).split("\n")[0] : "",
    })
  );
  return report.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
}
