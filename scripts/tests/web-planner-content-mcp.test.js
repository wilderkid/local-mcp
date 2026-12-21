import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (typeof globalThis.DataTransfer === "undefined") {
  globalThis.DataTransfer = class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: file => this.files.push(file) };
    }
  };
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTENT_SOURCE = readFileSync(
  path.join(REPO_ROOT, "extension", "src", "content", "google-ai-mode.js"),
  "utf8"
);

function createElement({ tagName = "DIV", text = "", attrs = {}, rect = { bottom: 300 } } = {}) {
  return {
    tagName,
    offsetWidth: 100,
    offsetHeight: 20,
    disabled: false,
    value: "",
    textContent: text,
    clicks: 0,
    _attrs: attrs,
    getBoundingClientRect() {
      return { top: rect.bottom - 20, bottom: rect.bottom, left: 0, right: 100, width: 100, height: 20 };
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    },
    closest(selector) {
      return String(selector).includes("button") ? this : null;
    },
    dispatchEvent() {
      return true;
    },
    focus() {},
    click() {
      this.clicks += 1;
      this.onClick?.();
    },
  };
}

function createFakeNode(tagName = "DIV") {
  const attrs = new Map();
  const listeners = new Map();
  const node = {
    tagName: String(tagName).toUpperCase(),
    children: [],
    style: { cssText: "", display: "" },
    textContent: "",
    setAttribute(name, value) {
      attrs.set(String(name), String(value));
    },
    getAttribute(name) {
      return attrs.has(String(name)) ? attrs.get(String(name)) : null;
    },
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get("click") || []) {
        fn({ preventDefault() {}, stopPropagation() {} });
      }
    },
    querySelector(selector) {
      const match = /^\[([^\]=]+)="([^"]*)"\]$/.exec(String(selector));
      if (!match) return null;
      const [, name, wanted] = match;
      for (const child of node.children) {
        if (child.getAttribute(name) === wanted) return child;
        const deeper = child.querySelector ? child.querySelector(selector) : null;
        if (deeper) return deeper;
      }
      return null;
    },
  };
  return node;
}

function createPromptTools() {
  const tool = (name, description, readOnly, params) => ({
    name,
    description,
    readOnly,
    params: (params || []).map(([paramName, type, required]) => ({
      name: paramName,
      type,
      required: Boolean(required),
    })),
  });
  return [
    tool("list_directory", "List directory (depth 1-3).", true, [
      ["path", "string", false],
      ["depth", "integer", false],
    ]),
    tool(
      "read_file",
      "Read file by 1-based startLine/endLine (or offset/limit) or raw byteOffset/maxBytes.",
      true,
      [
        ["path", "string", true],
        ["startLine", "integer", false],
        ["endLine", "integer", false],
        ["maxLines", "integer", false],
        ["withLineNumbers", "boolean", false],
      ]
    ),
    tool(
      "search_files",
      "Fast indexed filename/path search (pattern/keywords); pass content only to scan text inside files.",
      true,
      [
        ["path", "string", false],
        ["pattern", "string", false],
        ["keywords", "array", false],
        ["content", "string", false],
        ["extensions", "array", false],
        ["maxResults", "integer", false],
      ]
    ),
    tool("write_file", "Create, overwrite (default mode), or append UTF-8/base64 file.", false, [
      ["path", "string", true],
      ["content", "string", true],
      ["mode", "string", false],
    ]),
    tool(
      "edit_file",
      "Edit UTF-8 file via mutually-exclusive old_string/new_string, edits[], or 1-based startLine/endLine + content.",
      false,
      [
        ["path", "string", true],
        ["old_string", "string", false],
        ["new_string", "string", false],
        ["replace_all", "boolean", false],
        ["startLine", "integer", false],
        ["endLine", "integer", false],
        ["content", "string", false],
      ]
    ),
    tool("apply_patch", "Apply '*** Begin Patch' or unified diff.", false, [
      ["patch", "string", true],
      ["cwd", "string", false],
    ]),
    tool("move_mouse", "Move Windows cursor to (x, y).", false, [
      ["x", "integer", true],
      ["y", "integer", true],
    ]),
    tool("run_shell", "Run shell script.", false, [["command", "string", true]]),
    tool("run_command", "Run command.", false, [["command", "string", true]]),
    tool("run_powershell", "Run UTF-8 PowerShell script on Windows.", false, [["script", "string", true]]),
    tool("agent_dispatch", "Dispatch a task to a local agent.", false, [["prompt", "string", true]]),
    tool("agent_list", "List local agents.", true, []),
    tool("take_screenshot", "Take a screenshot.", false, [["path", "string", false]]),
    tool("open_target", "Open a path or URL.", false, [["target", "string", true]]),
    tool("expose_port", "Expose a local port.", false, [["port", "integer", true]]),
    tool("desktop_act", "Act on the desktop.", false, []),
    tool("desktop_inspect", "Inspect the desktop.", true, []),
    tool("press_keys", "Press keys.", false, [["keys", "array", true]]),
    tool("type_text", "Type text.", false, [["text", "string", true]]),
    tool("mouse_click", "Click the mouse.", false, []),
    tool("get_cursor_position", "Get cursor position.", true, []),
    tool("localmcp_info", "Show LocalMCP info.", true, [["action", "string", false]]),
    tool("code_diagnostics", "Run code diagnostics.", true, [["path", "string", false]]),
    tool("computer_status", "Get computer status.", true, []),
    tool("transfer_file", "Stat, copy/move, delete, or HTTP download/upload files.", false, [
      ["action", "string", true],
      ["path", "string", true],
      ["destination", "string", false],
    ]),
  ];
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("waitUntil timeout");
}

function createMcpHarness({
  replies = ["最终回答"],
  toolsReply = null,
  callReply = null,
  composers = null,
  sendButtons = null,
  fileInputs = [],
  storedSession = null,
  hostname = "veil.goog",
  echoPrompt = false,
  sendMessageError = null,
  connectError = null,
} = {}) {
  delete globalThis.__localMcpWebPlanner;
  const bodyChildren = [];
  const pageState = { bodyText: "google ai mode" };
  const blocks = [];
  let replyIndex = 0;
  const composer = composers ? composers[composers.length - 1] : createElement({ tagName: "TEXTAREA" });
  const composerList = composers || [composer];
  const sendButton = sendButtons ? sendButtons[sendButtons.length - 1] : createElement({ tagName: "BUTTON", attrs: { "aria-label": "发送" } });
  const sendButtonList = sendButtons || [sendButton];
  for (const btn of sendButtonList) {
    btn.onClick = () => {
      const answer = replies[Math.min(replyIndex, replies.length - 1)] || "";
      replyIndex += 1;
      if (echoPrompt) blocks.push(composer.value);
      blocks.push(
        [
          "AI 模式针对“问题”的回复",
          answer,
          "AI 可能会出错，请注意核查 AI 回答",
          "跳至上一个提示",
          "AI 模式回答已准备就绪",
        ].join("\n")
      );
      pageState.bodyText = ["google ai mode", ...blocks].join("\n");
    };
  }
  for (const input of fileInputs) {
    if (typeof input.dispatchEvent !== "function") {
      input.dispatchEvent = () => {
        pageState.bodyText = `${pageState.bodyText}\n添加到输入上下文`;
      };
    }
  }

  const documentListeners = new Map();
  const document = {
    title: "Google 搜索",
    activeElement: null,
    documentElement: { setAttribute() {} },
    body: {
      get innerText() {
        return pageState.bodyText;
      },
      appendChild(node) {
        bodyChildren.push(node);
        return node;
      },
    },
    createElement(tagName) {
      return createFakeNode(tagName);
    },
    querySelectorAll(selector) {
      if (selector === "textarea") return composerList;
      if (selector === "button,[role=button]") return sendButtonList;
      if (selector === 'input[type="file"]') return fileInputs;
      return [];
    },
    addEventListener(type, fn) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
  };

  const storageMap = new Map();
  const sessionStorage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => storageMap.set(key, String(value)),
    removeItem: key => storageMap.delete(key),
  };
  if (storedSession) {
    storageMap.set(
      "localmcp:google-ai-mcp-session:v1",
      JSON.stringify({ updatedAt: Date.now(), ...storedSession })
    );
  }

  const sent = [];
  const runtimeMessageListeners = [];
  const counters = { connect: 0, sendMessage: 0 };
  const chrome = {
    runtime: {
      connect: () => {
        counters.connect += 1;
        if (connectError) throw connectError;
        return {
          onMessage: { addListener: () => {} },
          postMessage: () => {},
        };
      },
      onMessage: {
        addListener: fn => runtimeMessageListeners.push(fn),
      },
      sendMessage: message => {
        counters.sendMessage += 1;
        if (sendMessageError) throw sendMessageError;
        sent.push(message);
        if (message?.type === "web-planner:mcp-tools") {
          const resolved = typeof toolsReply === "function" ? toolsReply(message) : toolsReply;
          return Promise.resolve(
            resolved || {
              ok: true,
              count: 1,
              toolsHash: "hash-1",
              serverContext: "Connected to DEV-PC (win32).",
              sessionRecap: sent.some(m => m.type === "web-planner:mcp-call")
                ? '- read_file(path="a.txt") -> ok,9字: file body'
                : "",
              tools: [
                {
                  name: "read_file",
                  description: "Read a file",
                  readOnly: true,
                  params: [{ name: "path", type: "string", required: true }],
                },
              ],
            }
          );
        }
        if (message?.type === "web-planner:mcp-call") {
          return Promise.resolve(
            callReply || {
              ok: true,
              result: { isError: false, text: "file body", chars: 9, truncated: false, spillPath: "" },
            }
          );
        }
        return Promise.resolve({ ok: true });
      },
    },
  };
  const location = { hostname, href: `https://${hostname}/search?q=x` };
  const factory = new Function(
    "chrome",
    "document",
    "location",
    "getComputedStyle",
    "Event",
    "sessionStorage",
    `${CONTENT_SOURCE}\nreturn globalThis.__localMcpWebPlanner;`
  );
  const api = factory(chrome, document, location, () => ({ visibility: "visible" }), Event, sessionStorage);

  function setConnected(connected) {
    for (const listener of runtimeMessageListeners) {
      listener({ type: "web-planner:state", connected, phase: connected ? "connected" : "disconnected" }, {}, () => {});
    }
  }

  function emitToolsChanged(toolsHash) {
    for (const listener of runtimeMessageListeners) {
      listener({ type: "web-planner:tools-changed", toolsHash }, {}, () => {});
    }
  }

  function dispatchDocument(type, event) {
    for (const listener of documentListeners.get(type) || []) listener(event);
  }

  return {
    api,
    pageState,
    composer,
    sendButton,
    sent,
    bodyChildren,
    replies,
    counters,
    fileInputs,
    setConnected,
    emitToolsChanged,
    dispatchDocument,
    sessionStorage,
    location,
  };
}

test("web planner content mcp: parses /mcp slash commands and normal messages", () => {
  const h = createMcpHarness();
  assert.deepEqual(h.api.parseMcpCommand("/mcp"), { isCommand: true, action: "activate", question: "" });
  assert.deepEqual(h.api.parseMcpCommand("/mcp 检查 package.json"), {
    isCommand: true,
    action: "ask",
    question: "检查 package.json",
  });
  assert.deepEqual(h.api.parseMcpCommand("／MCP: 读一下 README"), {
    isCommand: true,
    action: "ask",
    question: "读一下 README",
  });
  assert.deepEqual(h.api.parseMcpCommand("/mcp off"), { isCommand: true, action: "deactivate", question: "" });
  assert.deepEqual(h.api.parseMcpCommand("/mcp 退出"), { isCommand: true, action: "deactivate", question: "" });
  assert.deepEqual(h.api.parseMcpCommand("/mcp reset"), { isCommand: true, action: "reset", question: "" });
  assert.deepEqual(h.api.parseMcpCommand("普通提问"), { isCommand: false, action: "message", question: "普通提问" });
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: multi-turn composer & send button targeting supports CN and EN", () => {
  const topSearch = createElement({ tagName: "TEXTAREA", attrs: { name: "q", placeholder: "搜索" }, rect: { bottom: 60 } });
  const followUp = createElement({ tagName: "TEXTAREA", attrs: { placeholder: "提出追问" }, rect: { bottom: 720 } });
  const enSend = createElement({ tagName: "BUTTON", attrs: { "aria-label": "Send" } });
  const h = createMcpHarness({ composers: [topSearch, followUp], sendButtons: [enSend] });

  assert.equal(h.api.findComposer(), followUp);
  assert.equal(h.api.findSendButton(followUp), enSend);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: default prompts stay within budget and never expose remote-control tools", () => {
  const h = createMcpHarness();
  const tools = createPromptTools();
  const question = "读一下 a.txt";
  const first = h.api.buildMcpFirstPrompt(question, tools, {
    serverContext: "Connected to DEV-PC (win32). Roots: C:\\, D:\\",
    sessionRecap: "- read_file() -> ok",
  });
  assert.equal(first.attachments.length, 0);
  assert.ok(first.prompt.startsWith(`${question}\n\n`), "first prompt must put the user question first");
  assert.ok(
    first.prompt.length - question.length <= 650,
    `first prompt overhead ${first.prompt.length - question.length}`
  );
  assert.ok(!first.prompt.includes("edit_file"), "read-only first prompt must not mention edit_file");
  assert.ok(!first.prompt.includes("write_file"), "read-only first prompt must not mention write_file");
  assert.ok(!first.prompt.includes("修改已有文件优先用 edit_file"));
  assert.ok(!first.prompt.includes("C:\\,"), "bare drive enumeration must be filtered out");
  assert.ok(!first.prompt.includes("工作区"));
  assert.doesNotMatch(first.prompt, /Connected to/);
  for (const banned of ["move_mouse", "run_powershell", "agent_dispatch", "不要凭空猜测"]) {
    assert.ok(!first.prompt.includes(banned), `first prompt should not include ${banned}`);
  }

  const followupQuestion = "里面有什么重点？";
  const followup = h.api.buildMcpFollowupPrompt(followupQuestion, tools, {
    serverContext: "Connected to DEV-PC (win32). Roots: C:\\, D:\\",
    sessionRecap: '- read_file(path="a.txt") -> ok,9字: body',
  });
  assert.ok(followup.prompt.startsWith(`${followupQuestion}\n\n`), "followup prompt must put the question first");
  assert.ok(
    followup.prompt.length - followupQuestion.length <= 380,
    `followup prompt overhead ${followup.prompt.length - followupQuestion.length}`
  );
  assert.match(followup.prompt, /LocalMCP 持续会话/);
  assert.match(followup.prompt, /本会话近期工具记录/);
  assert.doesNotMatch(followup.prompt, /Connected to/);
  assert.ok(!followup.prompt.includes("move_mouse"));
  assert.ok(!followup.prompt.includes("run_powershell"));

  assert.equal(h.api.formatWorkspaceContext("Connected to DEV-PC (win32). Roots: C:\\, D:\\"), "");
  assert.equal(
    h.api.formatWorkspaceContext("Connected to DEV-PC (win32). Roots: C:\\, D:\\, F:\\mysite\\local-mcp"),
    "工作目录：F:\\mysite\\local-mcp"
  );

  const readOnlyNames = h.api.selectPromptTools(tools, "读一下 a.txt").map(tool => tool.name);
  assert.deepEqual(readOnlyNames, ["list_directory", "read_file", "search_files"]);
  h.api.setMcpAllowWrites(true);
  assert.deepEqual(
    h.api.selectPromptTools(tools, "读一下 a.txt").map(tool => tool.name),
    ["list_directory", "read_file", "search_files"],
    "allowWrites does not expose write tools for a read-only question"
  );
  assert.deepEqual(
    h.api.selectPromptTools(tools, "修改一下 a.txt").map(tool => tool.name),
    ["list_directory", "read_file", "search_files", "write_file", "edit_file", "apply_patch"],
    "an explicit write intent exposes the write tools"
  );
  assert.deepEqual(
    h.api.selectPromptTools(tools, "读一下 a.txt", { includeWritesExplicit: true }).map(tool => tool.name),
    ["list_directory", "read_file", "search_files", "write_file", "edit_file", "apply_patch"],
    "includeWritesExplicit bypasses the write intent gate"
  );
  const writeQuestion = "修改一下 a.txt";
  const writableFirst = h.api.buildMcpFirstPrompt(writeQuestion, tools, {
    serverContext: "Connected to DEV-PC (win32). Roots: C:\\, D:\\, F:\\mysite\\local-mcp",
  });
  assert.match(writableFirst.prompt, /修改已有文件优先用 edit_file/);
  assert.match(writableFirst.prompt, /edit_file\(/);
  assert.match(writableFirst.prompt, /工作目录：F:\\mysite\\local-mcp/);
  assert.ok(!writableFirst.prompt.includes("C:\\,"), "bare drives must stay filtered when a real root exists");
  assert.ok(writableFirst.prompt.length - writeQuestion.length <= 650);

  const readWritableFirst = h.api.buildMcpFirstPrompt(question, tools, {
    serverContext: "Connected to DEV-PC (win32). Roots: C:\\, D:\\, F:\\mysite\\local-mcp",
  });
  assert.ok(!readWritableFirst.prompt.includes("write_file"));
  assert.ok(!readWritableFirst.prompt.includes("edit_file"));
  assert.ok(!readWritableFirst.prompt.includes("修改已有文件优先用 edit_file"));
  assert.equal(
    h.api.parseMcpToolCall('{"localmcp_call":{"name":"write_file","arguments":{"path":"a.txt","content":"x"}}}', new Set(["write_file"]))?.name,
    "write_file"
  );
  assert.equal(
    h.api.parseMcpToolCall('{"localmcp_call":{"name":"edit_file","arguments":{"path":"a.txt","old_string":"a","new_string":"b"}}}', new Set(["edit_file"]))?.name,
    "edit_file"
  );

  const huge = h.api.buildMcpFirstPrompt("x".repeat(40000), tools);
  assert.ok(huge.prompt.length <= 4800);
  assert.equal(huge.attachments.length, 1);
  assert.equal(huge.attachments[0].name, "localmcp-question.txt");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: intent keywords temporarily mount shell or screen tools only", () => {
  const h = createMcpHarness();
  const tools = createPromptTools();
  const plain = h.api.selectPromptTools(tools, "帮我看看项目里有哪些文件").map(tool => tool.name);
  assert.ok(!plain.includes("run_shell"));

  const shellNames = h.api.selectPromptTools(tools, "在终端运行命令看看 node 版本").map(tool => tool.name);
  assert.ok(shellNames.includes("run_shell"));
  assert.ok(shellNames.includes("run_command"));
  assert.ok(shellNames.includes("run_powershell"));
  assert.ok(!shellNames.includes("take_screenshot"));

  const screenNames = h.api.selectPromptTools(tools, "帮我截图看看屏幕").map(tool => tool.name);
  assert.ok(screenNames.includes("take_screenshot"));
  assert.ok(!screenNames.includes("run_shell"));

  const shellQuestion = "在终端运行命令看看 node 版本";
  const shellPrompt = h.api.buildMcpFirstPrompt(shellQuestion, tools);
  assert.match(shellPrompt.prompt, /run_shell\(/);
  assert.ok(shellPrompt.prompt.length - shellQuestion.length <= 650);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: Windows path JSON repair preserves write_file content newlines", () => {
  const h = createMcpHarness();
  const names = new Set(["write_file", "read_file"]);
  const content = "第一行\n第二行\n\n第三行";
  const payload = JSON.stringify({
    localmcp_call: {
      name: "write_file",
      arguments: { path: "F:\\my_write\\voice_novel\\灵感.md", content },
    },
  });
  const parsedWrite = h.api.parseMcpToolCall(payload, names);
  assert.equal(parsedWrite.arguments.path, "F:\\my_write\\voice_novel\\灵感.md");
  assert.equal(parsedWrite.arguments.content, content);

  assert.equal(h.api.repairWindowsPathJsonEscapes('{"content":"a\\nb"}'), '{"content":"a\\nb"}');

  const bare = '{"localmcp_call":{"name":"read_file","arguments":{"path":"C:\\Users\\new\\a.txt"}}}';
  assert.deepEqual(h.api.parseMcpToolCall(bare, names), {
    name: "read_file",
    arguments: { path: "C:\\Users\\new\\a.txt" },
  });

  const corrupted = '{"localmcp_call":{"name":"read_file","arguments":{"path":"C:\\new\\file.txt"}}}';
  assert.deepEqual(h.api.parseMcpToolCall(corrupted, names), {
    name: "read_file",
    arguments: { path: "C:\\new\\file.txt" },
  });
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: large tool results use the attachment channel else inline truncation", () => {
  const bigText = "x".repeat(2500);
  const uploadHarness = createMcpHarness({ fileInputs: [{ accept: "" }] });
  const attached = uploadHarness.api.buildMcpResultPrompt({
    round: 2,
    name: "read_file",
    text: bigText,
    question: "读一下全文",
  });
  assert.equal(attached.attachments.length, 1);
  assert.equal(attached.attachments[0].name, "localmcp-result-r2.txt");
  assert.equal(attached.attachments[0].text, bigText);
  assert.match(attached.prompt, /localmcp-result-r2\.txt/);
  assert.ok(attached.prompt.length <= 200);

  const inlineHarness = createMcpHarness();
  const truncated = inlineHarness.api.buildMcpResultPrompt({
    round: 2,
    name: "read_file",
    text: bigText,
    question: "读一下全文",
    spillPath: "C:\\Users\\jackw\\.local-mcp\\spill\\r2.txt",
  });
  assert.equal(truncated.attachments.length, 0);
  assert.ok(truncated.prompt.includes("x".repeat(1800)));
  assert.ok(!truncated.prompt.includes("x".repeat(1801)));
  assert.match(truncated.prompt, /已截断为前 1800 字/);
  assert.match(truncated.prompt, /完整结果见/);

  const forced = inlineHarness.api.buildMcpResultPrompt({
    round: 2,
    name: "read_file",
    text: bigText,
    question: "读一下全文",
    forceAttachment: true,
  });
  assert.equal(forced.attachments.length, 0);
  assert.ok(forced.prompt.includes("x".repeat(500)));
  assert.ok(!forced.prompt.includes("x".repeat(501)));
  assert.match(forced.prompt, /已截断为前 500 字/);

  const forcedAttach = uploadHarness.api.buildMcpResultPrompt({
    round: 3,
    name: "read_file",
    text: "y".repeat(500),
    question: "读一下全文",
    forceAttachment: true,
  });
  assert.equal(forcedAttach.attachments.length, 1);
  assert.equal(forcedAttach.attachments[0].name, "localmcp-result-r3.txt");

  const noAttach = uploadHarness.api.buildMcpResultPrompt({
    round: 2,
    name: "read_file",
    text: bigText,
    question: "读一下全文",
    allowAttachments: false,
  });
  assert.equal(noAttach.attachments.length, 0);
  assert.ok(noAttach.prompt.includes("x".repeat(1800)));

  const small = uploadHarness.api.buildMcpResultPrompt({
    round: 1,
    name: "read_file",
    text: "file body",
    question: "读一下",
  });
  assert.equal(small.attachments.length, 0);

  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: first-prompt attachment upload failure falls back to a 240-char excerpt prompt", async () => {
  const h = createMcpHarness({ replies: ["最终回答"] });
  const result = await h.api.runMcpTurn(`/mcp ${"q".repeat(5000)}`);
  assert.equal(result.ok, true);
  assert.equal(result.answer, "最终回答");
  assert.equal(h.sendButton.clicks, 1);
  assert.ok(h.composer.value.includes("q".repeat(240)));
  assert.ok(!h.composer.value.includes("q".repeat(241)));
  assert.match(h.composer.value, /无法上传附件/);
  assert.ok(h.composer.value.length <= 4800);
  assert.equal(h.api.getMcpState().lastError, "");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: startNewMcpConversation resets thread tracking on every branch", async () => {
  const heavySession = {
    sessionId: "s-newchat",
    sessionActive: true,
    sessionTurn: 2,
    googleTurns: 4,
    contextChars: 6200,
    catalogSentHash: "hash-1",
    lastCatalogTurn: 1,
  };
  const assertReset = state => {
    assert.equal(state.googleTurns, 0);
    assert.equal(state.contextChars, 0);
    assert.equal(state.sessionTurn, 0);
    assert.equal(state.catalogSentHash, "");
    assert.equal(state.lastCatalogTurn, -1);
    assert.equal(state.phase, "idle");
    assert.notEqual(state.sessionId, "s-newchat");
    assert.ok(String(state.sessionId).startsWith("gmcp-"));
  };

  const navHarness = createMcpHarness({ hostname: "www.google.com", storedSession: heavySession });
  const nav = await navHarness.api.startNewMcpConversation();
  assert.equal(nav.action, "navigate");
  assert.equal(navHarness.location.href, "https://www.google.com/search?udm=50");
  assert.equal(navHarness.api.getMcpState().sessionActive, true);
  assertReset(navHarness.api.getMcpState());

  const newChatButton = createElement({ tagName: "BUTTON", text: "新对话" });
  const sendButton = createElement({ tagName: "BUTTON", attrs: { "aria-label": "发送" } });
  const clickHarness = createMcpHarness({
    sendButtons: [newChatButton, sendButton],
    storedSession: heavySession,
  });
  const clicked = await clickHarness.api.startNewMcpConversation();
  assert.equal(clicked.action, "clicked");
  assert.equal(newChatButton.clicks, 1);
  assertReset(clickHarness.api.getMcpState());

  const manualHarness = createMcpHarness({ storedSession: heavySession });
  const manual = await manualHarness.api.startNewMcpConversation();
  assert.equal(manual.action, "manual");
  assertReset(manualHarness.api.getMcpState());
  assert.equal(manualHarness.api.getMcpState().lastError, "manual_newchat");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: detectRefusal matches the expanded zh/en refusal variants", () => {
  const h = createMcpHarness();
  for (const phrase of [
    "似乎无法针对此搜索生成回答。试试问点别的吧。",
    "暂时无法生成回答",
    "无法生成回答",
    "无法提供回答",
    "暂时无法回答",
    "无法回答此问题",
    "无法处理此请求",
    "无法处理你的请求",
    "出了点问题",
    "can't generate an answer",
    "Unable to generate a response.",
    "unable to generate an answer",
    "Something went wrong",
    "couldn't generate",
    "can't help with that",
    "unable to help",
    "an error occurred",
  ]) {
    assert.equal(h.api.detectRefusal(phrase), true, phrase);
  }
  assert.equal(h.api.detectRefusal("正常的中文回答"), false);

  const arrayMatch = CONTENT_SOURCE.match(/const MCP_REFUSAL_PHRASES = \[([\s\S]*?)\];/);
  assert.ok(arrayMatch, "MCP_REFUSAL_PHRASES array must exist");
  const phrases = [...arrayMatch[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => match[1]);
  assert.equal(phrases.length, 16, "6 original + 6 zh + 4 en refusal phrases");
  for (let i = 0; i < phrases.length; i += 1) {
    for (let j = i + 1; j < phrases.length; j += 1) {
      const a = phrases[i].toLowerCase();
      const b = phrases[j].toLowerCase();
      assert.ok(!a.includes(b) && !b.includes(a), `refusal phrases must not contain each other: ${phrases[i]} / ${phrases[j]}`);
    }
  }
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: detectModelLocalRefusal matches first-person local capability refusals only", () => {
  const h = createMcpHarness();
  for (const text of [
    "我无法访问本机文件。",
    "作为 AI 模型，我不能直接读取你的本地文件。",
    "我没有权限访问本机目录。",
    "我无权调用本地工具。",
    "抱歉，我无法直接访问你的电脑。",
    "我无法读取你电脑里的文件。",
    "无法访问本机文件。",
    "无法调用本地工具。",
    "I can't access your local files.",
    "I cannot access files on your computer.",
    "I don't have access to your computer.",
    "I am unable to access local tools.",
    "I'm unable to access your files.",
  ]) {
    assert.equal(h.api.detectModelLocalRefusal(text), true, text);
  }
  for (const text of [
    "正常的中文回答",
    "我无法回答这个问题。",
    "我可以访问本机文件。",
    "如何访问本机文件？",
    "AI 能不能访问本地电脑？",
    "我能不能访问本地文件？",
    "这个本地文件无法读取。",
    "I can access your local files.",
    "I can't answer this question.",
    "I can't help with that.",
    "The local file cannot be read.",
  ]) {
    assert.equal(h.api.detectModelLocalRefusal(text), false, text);
  }
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: mid-tool refusal sets refused_result, keeps catalog hash, and shows recovery buttons", async () => {
  const h = createMcpHarness({
    replies: [
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}',
      "似乎无法针对此搜索生成回答。试试问点别的吧。",
      "下一轮正常回答",
    ],
  });
  h.api.setMcpEnabled(true);
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, false);
  assert.equal(result.error, "refused_result");
  const state = h.api.getMcpState();
  assert.equal(state.lastError, "refused_result");
  assert.equal(state.sessionTurn, 0);
  assert.equal(state.catalogSentHash, "hash-1");
  assert.equal(state.googleTurns, 2);
  const persisted = JSON.parse(h.sessionStorage.getItem("localmcp:google-ai-mcp-session:v1"));
  assert.equal(persisted.catalogSentHash, "hash-1");

  const bar = h.bodyChildren.find(node => node.getAttribute("data-lmcp-mcp-bar") === "true");
  assert.ok(bar);
  const resetBtn = bar.querySelector('[data-lmcp-mcp-reset="true"]');
  const newChatBtn = bar.querySelector('[data-lmcp-mcp-newchat="true"]');
  assert.ok(resetBtn && newChatBtn);
  assert.notEqual(resetBtn.style.display, "none");
  assert.notEqual(newChatBtn.style.display, "none");

  const next = await h.api.runMcpTurn("继续总结");
  assert.equal(next.ok, true);
  assert.match(h.composer.value, /LocalMCP 持续会话/);
  assert.equal(h.api.getMcpState().sessionTurn, 1);

  assert.ok(h.api.getMcpState().googleTurns > 0);
  const newChat = await h.api.startNewMcpConversation();
  assert.equal(newChat.action, "manual");
  assert.equal(h.api.getMcpState().googleTurns, 0);
  assert.equal(h.api.getMcpState().contextChars, 0);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: first-step refusal on a light thread retries once with the degraded prompt", async () => {
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  assert.equal(h.api.getMcpState().googleTurns, 2);
  assert.match(h.composer.value, /可用本机工具：/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: first-step refusal on a heavy thread retries once with the degraded prompt and succeeds", async () => {
  const h = createMcpHarness({
    replies: [
      "似乎无法针对此搜索生成回答。试试问点别的吧。",
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}',
      "读取完成",
    ],
    storedSession: {
      sessionId: "s-heavy",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 5,
      contextChars: 1800,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
  });
  // 真实历史回复块：告知 isFreshConversationPage 这不是空白新对话，避免被陈旧会话净化重置。
  h.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 1);
  assert.equal(result.answer, "读取完成");
  assert.equal(h.sendButton.clicks, 3);
  const state = h.api.getMcpState();
  assert.equal(state.lastError, "");
  assert.equal(state.sessionTurn, 3);
  assert.equal(state.catalogSentHash, "hash-1");
  assert.equal(state.retrying, false);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  const turnRetries = events.filter(event => event?.type === "turn_retry");
  assert.equal(turnRetries.length, 1);
  assert.equal(turnRetries[0].threadHeavy, true);
  assert.equal(turnRetries[0].retryReason, "platform_refusal");
  assert.equal(events.some(event => event?.type === "turn_error"), false);

  const fileInput = { accept: "" };
  const upload = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
    fileInputs: [fileInput],
    storedSession: {
      sessionId: "s-heavy-attach",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 5,
      contextChars: 1800,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
    toolsReply: () => ({
      ok: true,
      count: createPromptTools().length,
      toolsHash: "hash-1",
      serverContext: "Connected to DEV-PC (win32).\nRoots: F:\\mysite\\local-mcp",
      sessionRecap: '- read_file(path="a.txt") -> ok,9字: file body',
      tools: createPromptTools(),
    }),
  });
  upload.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const uploaded = await upload.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.answer, "重试成功回答");
  assert.equal(upload.sendButton.clicks, 2);
  assert.ok(!upload.composer.value.includes("localmcp_call"));
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, "localmcp-tools.txt");
  const attachmentText = await fileInput.files[0].text();
  assert.match(attachmentText, /本会话近期工具记录/);
  assert.match(attachmentText, /read_file\(path="a\.txt"\)/);
  assert.match(attachmentText, /工作目录：F:\\mysite\\local-mcp/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a heavy thread degraded retry that is refused again stops with refused_context", async () => {
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "似乎无法针对此搜索生成回答。试试问点别的吧。"],
    storedSession: {
      sessionId: "s-heavy-retry",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 4,
      contextChars: 900,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
  });
  h.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, false);
  assert.equal(result.error, "refused_context");
  const state = h.api.getMcpState();
  assert.equal(state.lastError, "refused_context");
  assert.equal(state.retrying, false);
  assert.equal(h.sendButton.clicks, 2);
  assert.equal(state.googleTurns, 6);
  assert.equal(state.sessionTurn, 2);
  assert.equal(state.catalogSentHash, "hash-1");
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  const turnRetries = events.filter(event => event?.type === "turn_retry");
  assert.equal(turnRetries.length, 1);
  assert.equal(turnRetries[0].threadHeavy, true);
  assert.equal(turnRetries[0].retryReason, "platform_refusal");
  const turnError = events.find(event => event?.type === "turn_error");
  assert.equal(turnError.refusalKind, "refused_context");
  assert.equal(turnError.retried, true);
  assert.equal(turnError.threadHeavy, true);
  assert.ok(Number.isFinite(turnError.elapsedMs));
  const bar = h.bodyChildren.find(node => node.getAttribute("data-lmcp-mcp-bar") === "true");
  assert.ok(bar);
  assert.match(bar.querySelector('[data-lmcp-mcp-text="true"]').textContent, /自动重试后仍被 Google 拒答/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a model-level local refusal on a heavy thread retries once and succeeds", async () => {
  const refusal = "我无法访问本机文件，也无法调用本机工具。";
  const h = createMcpHarness({
    replies: [refusal, "重试成功回答"],
    storedSession: {
      sessionId: "s-heavy-model",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 5,
      contextChars: 900,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
  });
  h.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  assert.equal(events.filter(event => event?.type === "model_refusal").length, 1);
  const turnRetries = events.filter(event => event?.type === "turn_retry");
  assert.equal(turnRetries.length, 1);
  assert.equal(turnRetries[0].threadHeavy, true);
  assert.equal(turnRetries[0].retryReason, "model_refusal");
  assert.equal(h.api.getMcpState().sessionTurn, 3);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a heavy thread degraded retry hitting a file upload failure falls back without attachments and stops", async () => {
  const fileInput = {
    accept: "",
    dispatchEvent: () => {
      throw new Error("file_upload_failed");
    },
  };
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "似乎无法针对此搜索生成回答。试试问点别的吧。"],
    fileInputs: [fileInput],
    storedSession: {
      sessionId: "s-heavy-file",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 5,
      contextChars: 1800,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
  });
  h.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, false);
  assert.equal(result.error, "refused_context");
  assert.equal(h.sendButton.clicks, 2);
  const state = h.api.getMcpState();
  assert.equal(state.googleTurns, 7);
  assert.equal(state.sessionTurn, 2);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  const turnRetries = events.filter(event => event?.type === "turn_retry");
  assert.equal(turnRetries.length, 2);
  assert.deepEqual(
    turnRetries.map(event => event.retryReason),
    ["platform_refusal", "file_fallback"]
  );
  assert.equal(turnRetries.every(event => event.threadHeavy === true), true);
  const turnError = events.find(event => event?.type === "turn_error");
  assert.equal(turnError.refusalKind, "refused_context");
  assert.equal(turnError.retried, true);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a third-turn refusal (googleTurns 2) retries with the degraded prompt instead of refused_context", async () => {
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
    storedSession: {
      sessionId: "s-third-turn",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 2,
      contextChars: 900,
      catalogSentHash: "hash-1",
      lastCatalogTurn: 0,
    },
  });
  h.pageState.bodyText =
    "google ai mode\nAI 模式针对“旧问题”的回复\n上一轮回答\nAI 可能会出错，请注意核查 AI 回答\nAI 模式回答已准备就绪";
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  assert.equal(h.api.getMcpState().lastError, "");
  assert.equal(h.api.getMcpState().googleTurns, 4);
  assert.match(h.composer.value, /可用本机工具：/);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  assert.equal(events.filter(event => event?.type === "turn_retry").length, 1);
  assert.equal(events.some(event => event?.error === "refused_context"), false);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a model-level local refusal retries once with the degraded prompt and succeeds", async () => {
  const refusal = "我无法访问本机文件，也无法调用本机工具。";
  const h = createMcpHarness({ replies: [refusal, "重试成功回答"] });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  assert.match(h.composer.value, /可用本机工具：/);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  const modelRefusalEvents = events.filter(event => event?.type === "model_refusal");
  assert.equal(modelRefusalEvents.length, 1);
  assert.equal(modelRefusalEvents[0].modelRefusal, true);
  assert.equal(modelRefusalEvents[0].refusalKind, "model_local_access");
  assert.equal(modelRefusalEvents[0].answerChars, refusal.length);
  assert.equal(modelRefusalEvents[0].toolRounds, 0);
  assert.ok(Number.isFinite(modelRefusalEvents[0].elapsedMs));
  assert.equal(events.filter(event => event?.type === "turn_retry").length, 1);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a model refusal that persists after the retry ends with modelRefusal turn_done and leaves catalogSentHash unlocked", async () => {
  const refusal = "抱歉，我无法访问本机文件。";
  const h = createMcpHarness({ replies: [refusal, refusal] });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, refusal);
  assert.equal(result.modelRefusal, true);
  assert.equal(h.sendButton.clicks, 2);
  const state = h.api.getMcpState();
  assert.equal(state.catalogSentHash, "");
  assert.equal(state.sessionTurn, 1);
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  const turnDone = events.filter(event => event?.type === "turn_done").pop();
  assert.equal(turnDone.modelRefusal, true);
  assert.equal(turnDone.toolRounds, 0);
  assert.equal(turnDone.answerChars, refusal.length);
  assert.equal(turnDone.readyMarkerHit, true);
  assert.ok(Number.isFinite(turnDone.elapsedMs));
  assert.equal(events.filter(event => event?.type === "model_refusal").length, 2);
  assert.equal(events.filter(event => event?.type === "turn_retry").length, 1);
  assert.equal(JSON.parse(h.sessionStorage.getItem("localmcp:google-ai-mcp-session:v1")).catalogSentHash, "");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: prompt_sent and turn_done expose writeIntent and answer telemetry", async () => {
  const h = createMcpHarness({
    replies: ['{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}', "最终回答"],
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(h.api.version, "0.5.1");
  const events = h.sent.filter(message => message.type === "web-planner:mcp-event").map(message => message.event);
  assert.equal(events.every(event => event.clientVersion === "0.5.1"), true);
  assert.equal(h.sent.find(message => message.type === "web-planner:mcp-tools").clientVersion, "0.5.1");
  const promptSents = events.filter(event => event?.type === "prompt_sent");
  assert.equal(promptSents.length, 2);
  assert.equal(promptSents.every(event => event.writeIntent === false), true);
  const turnDone = events.filter(event => event?.type === "turn_done").pop();
  assert.equal(turnDone.toolRounds, 1);
  assert.equal(turnDone.answerChars, "最终回答".length);
  assert.equal(turnDone.readyMarkerHit, true);
  assert.equal(turnDone.modelRefusal, false);
  assert.ok(Number.isFinite(turnDone.elapsedMs));

  const writeHarness = createMcpHarness({ replies: ["好的"] });
  await writeHarness.api.runMcpTurn("/mcp 修改一下 a.txt");
  const writeEvents = writeHarness.sent
    .filter(message => message.type === "web-planner:mcp-event")
    .map(message => message.event);
  assert.equal(writeEvents.find(event => event?.type === "prompt_sent").writeIntent, true);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: result-round refusal retries once with a truncated result and then stops", async () => {
  const h = createMcpHarness({
    replies: [
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}',
      "似乎无法针对此搜索生成回答。试试问点别的吧。",
      "似乎无法针对此搜索生成回答。试试问点别的吧。",
    ],
    callReply: {
      ok: true,
      result: { isError: false, text: "r".repeat(1000), chars: 1000, truncated: false, spillPath: "" },
    },
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, false);
  assert.equal(result.error, "refused_result");
  assert.equal(h.sendButton.clicks, 3);
  assert.equal(h.api.getMcpState().lastError, "refused_result");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: result-round refusal can succeed on the single degraded retry", async () => {
  const h = createMcpHarness({
    replies: [
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}',
      "似乎无法针对此搜索生成回答。试试问点别的吧。",
      "重试后成功回答",
    ],
    callReply: {
      ok: true,
      result: { isError: false, text: "r".repeat(1000), chars: 1000, truncated: false, spillPath: "" },
    },
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试后成功回答");
  assert.equal(h.sendButton.clicks, 3);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: historical refusal text earlier in thread does not poison new turns", async () => {
  const h = createMcpHarness({ replies: ["新问题正常回答"] });
  h.pageState.bodyText = "google ai mode\n似乎无法针对此搜索生成回答。试试问点别的吧。";
  const result = await h.api.runMcpTurn("/mcp 继续聊");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "新问题正常回答");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: parses tool calls and detects incomplete streaming payloads", () => {
  const h = createMcpHarness();
  const names = new Set(["read_file", "search_files"]);
  assert.deepEqual(
    h.api.parseMcpToolCall('{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}', names),
    { name: "read_file", arguments: { path: "a.txt" } }
  );
  assert.deepEqual(
    h.api.parseMcpToolCall(
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"C:\\Users\\jackw\\note.txt"}}}',
      names
    ),
    { name: "read_file", arguments: { path: "C:\\Users\\jackw\\note.txt" } }
  );
  assert.equal(h.api.looksIncompleteMcpPayload('{"localmcp_call":{"name":"read_file"'), true);
  assert.equal(h.api.looksIncompleteMcpPayload('```json\n{"localmcp_call":{}'), true);
  assert.equal(h.api.looksIncompleteMcpPayload('{"localmcp_call":{"name":"read_file","arguments":{}}}'), false);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: /mcp activates persistent session and follow-up turns stay active without /mcp", async () => {
  const h = createMcpHarness({
    replies: [
      '{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}',
      "第一轮最终回答",
      "第二轮追问回答",
    ],
  });
  h.api.setMcpEnabled(true);

  const clickEvent = () => {
    let prevented = 0;
    return {
      event: {
        target: h.sendButton,
        isTrusted: true,
        preventDefault() {
          prevented += 1;
        },
        stopPropagation() {},
        stopImmediatePropagation() {},
      },
      get prevented() {
        return prevented;
      },
    };
  };

  // Standby: normal message without /mcp is NOT intercepted
  h.composer.value = "今天天气";
  const normalClick = clickEvent();
  h.dispatchDocument("click", normalClick.event);
  assert.equal(normalClick.prevented, 0);
  assert.equal(h.sent.length, 0);

  // First message with /mcp activates persistent session (even when WS is disconnected!)
  h.composer.value = "/mcp 读一下 a.txt";
  const triggerClick = clickEvent();
  h.dispatchDocument("click", triggerClick.event);
  assert.equal(triggerClick.prevented, 1);
  await waitUntil(() => h.api.getMcpState().phase === "done");
  assert.equal(h.api.getMcpState().sessionActive, true);
  assert.equal(h.api.getMcpState().sessionTurn, 1);
  const toolsMessages = h.sent.filter(message => message.type === "web-planner:mcp-tools");
  const callMessages = h.sent.filter(message => message.type === "web-planner:mcp-call");
  assert.equal(toolsMessages.length, 1);
  assert.ok(toolsMessages[0].sessionId);
  assert.equal(callMessages.length, 1);
  assert.equal(callMessages[0].sessionId, toolsMessages[0].sessionId);
  const eventTypes = h.sent
    .filter(message => message.type === "web-planner:mcp-event")
    .map(message => message.event?.type);
  assert.ok(eventTypes.includes("turn_start"));
  assert.ok(eventTypes.includes("prompt_sent"));
  assert.ok(eventTypes.includes("turn_done"));

  // Second message WITHOUT /mcp stays in MCP session and uses compact follow-up + sessionRecap
  h.composer.value = "里面有什么重点？";
  const followupClick = clickEvent();
  h.dispatchDocument("click", followupClick.event);
  assert.equal(followupClick.prevented, 1);
  await waitUntil(() => h.api.getMcpState().sessionTurn === 2);
  assert.match(h.composer.value, /LocalMCP 持续会话/);
  assert.match(h.composer.value, /本会话近期工具记录/);

  // /mcp off exits persistent session
  h.composer.value = "/mcp off";
  const offClick = clickEvent();
  h.dispatchDocument("click", offClick.event);
  assert.equal(offClick.prevented, 1);
  assert.equal(h.api.getMcpState().sessionActive, false);

  // Subsequent normal message is not intercepted again
  h.composer.value = "随便聊聊";
  const afterOffClick = clickEvent();
  h.dispatchDocument("click", afterOffClick.event);
  assert.equal(afterOffClick.prevented, 0);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: stale sessionStorage on a blank page is purged and the sessionId is rotated", async () => {
  const h = createMcpHarness({
    replies: ["新会话回答"],
    storedSession: {
      sessionId: "gmcp-mxwq81up-1924w6",
      sessionActive: true,
      sessionTurn: 2,
      googleTurns: 2,
      contextChars: 1200,
      catalogSentHash: "hash-old",
      lastCatalogTurn: 1,
    },
  });
  assert.equal(h.api.isFreshConversationPage(h.pageState.bodyText), true);
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  const state = h.api.getMcpState();
  assert.notEqual(state.sessionId, "gmcp-mxwq81up-1924w6");
  assert.equal(state.sessionTurn, 1);
  assert.equal(state.googleTurns, 1);
  const toolsMessage = h.sent.find(message => message.type === "web-planner:mcp-tools");
  assert.equal(toolsMessage.sessionId, state.sessionId);
  assert.match(h.composer.value, /已连接用户本机 LocalMCP 浏览器扩展，以下工具由扩展代执行并回传结果/);
  assert.doesNotMatch(h.composer.value, /LocalMCP 持续会话/);
  const persisted = JSON.parse(h.sessionStorage.getItem("localmcp:google-ai-mcp-session:v1"));
  assert.equal(persisted.sessionId, state.sessionId);
  const startEvent = h.sent
    .filter(message => message.type === "web-planner:mcp-event")
    .map(message => message.event)
    .find(event => event?.type === "turn_start");
  assert.equal(startEvent.freshPageReset, true);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: degraded first retry uploads the catalog as localmcp-tools.txt and keeps the composer question-only", async () => {
  const fileInput = { accept: "" };
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
    fileInputs: [fileInput],
    toolsReply: () => ({
      ok: true,
      count: createPromptTools().length,
      toolsHash: "hash-1",
      serverContext: "",
      sessionRecap: "",
      tools: createPromptTools(),
    }),
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  assert.equal(
    h.composer.value,
    "读一下 a.txt\n\n（无需直接访问本机，按附件 localmcp-tools.txt 说明输出单个 JSON 由用户扩展代执行并回传结果，否则直接中文回答。）"
  );
  assert.match(h.composer.value, /无需直接访问本机/);
  assert.match(h.composer.value, /用户扩展代执行并回传结果/);
  assert.ok(!h.composer.value.includes('"localmcp_call"'));
  assert.equal(fileInput.files.length, 1);
  assert.equal(fileInput.files[0].name, "localmcp-tools.txt");
  const attachmentText = await fileInput.files[0].text();
  assert.match(attachmentText, /list_directory\(/);
  assert.match(attachmentText, /localmcp_call/);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: degraded first retry without upload control degrades to a single-line core tool hint", async () => {
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
    toolsReply: () => ({
      ok: true,
      count: createPromptTools().length,
      toolsHash: "hash-1",
      serverContext: "",
      sessionRecap: "",
      tools: createPromptTools(),
    }),
  });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(h.sendButton.clicks, 2);
  assert.equal(
    h.composer.value,
    '读一下 a.txt\n\n（可用本机工具：list_directory、read_file、search_files；无需直接访问本机，输出单个 JSON 由用户扩展代执行并回传结果：{"localmcp_call":{"name":"工具名","arguments":{...}}}，否则直接回答。）'
  );
  assert.match(h.composer.value, /无需直接访问本机/);
  assert.match(h.composer.value, /用户扩展代执行并回传结果/);
  assert.ok(!h.composer.value.includes("本机 LocalMCP 工具"));
  assert.ok(!h.composer.value.includes("工作目录"));
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: echoed prompt text with refusal phrases does not trigger a false refusal", async () => {
  const h = createMcpHarness({ replies: ["正常回答"], echoPrompt: true });
  const question = "为什么会出现 无法生成回答 和 something went wrong 的提示？";
  const result = await h.api.runMcpTurn(`/mcp ${question}`);
  assert.equal(result.ok, true);
  assert.equal(result.answer, "正常回答");
  assert.equal(h.sendButton.clicks, 1);
  assert.equal(h.api.getMcpState().lastError, "");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: a real Google refusal is still detected when the echoed prompt contains a refusal phrase", async () => {
  const h = createMcpHarness({
    replies: ["似乎无法针对此搜索生成回答。试试问点别的吧。", "重试成功回答"],
    echoPrompt: true,
  });
  const result = await h.api.runMcpTurn("/mcp 为什么出现 无法生成回答 的提示？");
  assert.equal(result.ok, true);
  assert.equal(result.answer, "重试成功回答");
  assert.equal(h.sendButton.clicks, 2);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: extension context invalidated shows a refresh prompt and fails fast with context_invalidated", async () => {
  const h = createMcpHarness({ sendMessageError: new Error("Extension context invalidated.") });
  const result = await h.api.runMcpTurn("/mcp 读一下 a.txt");
  assert.equal(result.ok, false);
  assert.equal(result.error, "context_invalidated");
  assert.equal(h.api.getMcpState().contextInvalidated, true);
  assert.equal(h.api.getMcpState().lastError, "context_invalidated");
  assert.equal(h.sent.filter(message => message.type === "web-planner:mcp-tools").length, 0);
  const bar = h.bodyChildren.find(node => node.getAttribute("data-lmcp-mcp-bar") === "true");
  assert.ok(bar);
  const text = bar.querySelector('[data-lmcp-mcp-text="true"]');
  assert.ok(text);
  assert.match(text.textContent, /扩展已更新，请刷新当前页面/);

  const h2 = createMcpHarness({ connectError: new Error("Extension context invalidated.") });
  assert.equal(h2.api.getMcpState().contextInvalidated, true);
  assert.equal(h2.counters.connect, 1);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: toolsReply.includeWrites overwrites mcp.allowWrites and gates the write guidance", async () => {
  const h = createMcpHarness({
    replies: ["好的"],
    toolsReply: () => ({
      ok: true,
      count: createPromptTools().length,
      toolsHash: "hash-write",
      includeWrites: true,
      serverContext: "",
      sessionRecap: "",
      tools: createPromptTools(),
    }),
  });
  assert.equal(h.api.getMcpState().allowWrites, false);
  const result = await h.api.runMcpTurn("/mcp 修改一下 a.txt");
  assert.equal(result.ok, true);
  assert.equal(h.api.getMcpState().allowWrites, true);
  assert.match(h.composer.value, /修改已有文件优先用 edit_file/);
  assert.match(h.composer.value, /edit_file\(/);
  const promptSent = h.sent
    .filter(message => message.type === "web-planner:mcp-event")
    .map(message => message.event)
    .find(event => event?.type === "prompt_sent");
  assert.equal(promptSent.writeIntent, true);
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: round budget stops after 6 tool rounds without poisoning future turns", async () => {
  const h = createMcpHarness({
    replies: ['{"localmcp_call":{"name":"read_file","arguments":{"path":"a.txt"}}}'],
  });
  const result = await h.api.runMcpTurn("/mcp 一直读");
  assert.equal(result.ok, true);
  assert.equal(result.exhausted, true);
  assert.equal(result.rounds, 6);
  assert.equal(h.sent.filter(message => message.type === "web-planner:mcp-call").length, 6);
  assert.equal(h.sendButton.clicks, 7);
  assert.match(h.composer.value, /用户后续发新消息时仍可继续调用 LocalMCP 工具/);
  assert.equal(h.api.getMcpState().lastError, "round_budget_exhausted");
  delete globalThis.__localMcpWebPlanner;
});

test("web planner content mcp: stopMcpTurn cancels a running turn", async () => {
  const h = createMcpHarness({ replies: ["直接回答"] });
  h.api.setMcpEnabled(true);
  h.api.setMcpAutoStart(true);
  h.composer.value = "你好";
  h.dispatchDocument("click", {
    target: h.sendButton,
    isTrusted: true,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await waitUntil(() => h.api.getMcpState().phase !== "idle");
  const stopped = h.api.stopMcpTurn();
  assert.equal(stopped.ok, true);
  assert.equal(h.api.getMcpState().phase, "stopped");
  delete globalThis.__localMcpWebPlanner;
});
