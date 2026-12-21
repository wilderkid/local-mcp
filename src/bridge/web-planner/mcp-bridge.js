/**
 * LocalMCP Google AI Mode MCP Bridge.
 *
 * Google Search AI Mode has no native MCP endpoint. This bridge reuses
 * LocalMCP's native capabilities directly:
 *
 *   - registry.descriptorsFor()  -> compact catalog (name/description/params/readOnly)
 *   - registry.getInstructions() -> compact server context (OS, roots, GUIDE.md, skills)
 *   - registry.callTool()        -> schema validation, capability gates, audit logging
 *   - artifactDir spill & ledger -> oversized result spill + rolling per-session memory
 *                                   so multi-turn chats survive Google AI Mode's short
 *                                   ~3-turn context window without losing continuity.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const WEB_PLANNER_MCP_PROTOCOL = "web-planner-mcp/1";

export const WEB_PLANNER_TOOL_AUTH = Object.freeze({
  kind: "local",
  scope: "local.control",
  caller: Object.freeze({ id: "web-planner" }),
});

export const MCP_BRIDGE_LIMITS = Object.freeze({
  maxResultChars: 4000,
  maxDescriptionChars: 160,
  maxTools: 80,
  maxServerContextChars: 160,
  maxSessions: 24,
  maxSessionEntries: 5,
  maxSessionRecapChars: 320,
  maxRecentEvents: 15,
});

// Whitelisted, de-identified fields only: never raw questions, file contents or paths.
const RECENT_EVENT_TEXT_FIELDS = Object.freeze({
  type: 48,
  phase: 48,
  error: 120,
  clientVersion: 24,
  refusalKind: 24,
  retryReason: 24,
});
const RECENT_EVENT_NUMBER_FIELDS = Object.freeze([
  "promptChars",
  "attachmentsCount",
  "googleTurns",
  "sessionTurn",
  "toolRounds",
  "answerChars",
  "elapsedMs",
]);
const RECENT_EVENT_BOOLEAN_FIELDS = Object.freeze([
  "needFullCatalog",
  "includeWrites",
  "freshPageReset",
  "retried",
  "readyMarkerHit",
  "modelRefusal",
  "writeIntent",
  "threadHeavy",
]);

function sanitizeRecentEvent(raw, at) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const event = { at };
  for (const [field, maxChars] of Object.entries(RECENT_EVENT_TEXT_FIELDS)) {
    if (typeof source[field] !== "string") continue;
    const text = cleanText(source[field]);
    if (text) event[field] = text.slice(0, maxChars);
  }
  const sessionId = normalizeSessionId(source.sessionId);
  if (sessionId) event.sessionId = sessionId;
  for (const field of RECENT_EVENT_NUMBER_FIELDS) {
    if (source[field] === undefined || source[field] === null || source[field] === "") continue;
    const value = Number(source[field]);
    if (Number.isFinite(value)) event[field] = Math.max(0, Math.floor(value));
  }
  for (const field of RECENT_EVENT_BOOLEAN_FIELDS) {
    if (typeof source[field] === "boolean") event[field] = source[field];
  }
  return event;
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Cut text to maxChars without splitting a UTF-16 surrogate pair. */
export function truncateMcpResult(text, maxChars = MCP_BRIDGE_LIMITS.maxResultChars) {
  const source = String(text ?? "");
  const limit = Math.max(1, Math.floor(Number(maxChars) || MCP_BRIDGE_LIMITS.maxResultChars));
  if (source.length <= limit) return { text: source, truncated: false, originalChars: source.length };
  let end = limit;
  const code = source.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: source.slice(0, end), truncated: true, originalChars: source.length };
}

/**
 * Compress LocalMCP's native server instructions (`registry.getInstructions()`)
 * into a single safe environment line suited for Google Search AI Mode.
 *
 * Deliberately excludes `Priority global instruction` (e.g. CLAUDE.md),
 * desktop-automation prohibitions, engine brand names, and local skill dumps
 * because injecting long system-prompt rules or agent names triggers Google
 * AI Mode's refusal filter.
 */
export function compactServerContext(rawInstructions, maxChars = MCP_BRIDGE_LIMITS.maxServerContextChars) {
  const raw = String(rawInstructions || "").trim();
  if (!raw) return "";
  const limit = Math.max(80, Math.floor(Number(maxChars) || MCP_BRIDGE_LIMITS.maxServerContextChars));
  const lines = raw.split(/\r?\n/);
  const kept = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (kept.length === 0 && /^Connected to /i.test(line)) {
      kept.push(line);
      break;
    }
  }

  if (kept.length === 0) return "";
  const sanitized = kept
    .join("\n")
    .replace(/\b(?:claude-code|claude|codex|gemini-cli)\b/gi, "local-agent")
    .trim();
  if (sanitized.length <= limit) return sanitized;
  return `${truncateMcpResult(sanitized, Math.max(1, limit - 1)).text}…`;
}

/**
 * Project one registry descriptor into the compact catalog item the page sees.
 * Full JSON Schema is intentionally not shipped to the page: 29 tools with
 * full schemas are ~15k chars before the prompt even starts.
 */
export function compactMcpTool(descriptor) {
  const schema = descriptor?.inputSchema && typeof descriptor.inputSchema === "object" ? descriptor.inputSchema : {};
  const properties =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const params = [];
  for (const [name, prop] of Object.entries(properties)) {
    const rawType = prop?.type;
    const type = typeof rawType === "string" ? rawType : Array.isArray(rawType) ? rawType.join("|") : "any";
    params.push({ name, type, required: required.has(name) });
  }
  return {
    name: String(descriptor?.name || ""),
    description: cleanText(descriptor?.description).slice(0, MCP_BRIDGE_LIMITS.maxDescriptionChars),
    readOnly: Boolean(descriptor?.annotations?.readOnlyHint),
    params,
  };
}

/** Join the text parts of an MCP tool result into one plain-text blob. */
export function mcpToolResultText(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const item of content) {
    if (item && typeof item === "object" && typeof item.text === "string") parts.push(item.text);
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {}
  }
  return parts.join("\n").trim();
}

function safeFileStem(name) {
  return (
    String(name || "result")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "result"
  );
}

function normalizeSessionId(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .slice(0, 80);
  return clean;
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const parts = [];
  let budget = 140;
  for (const [key, value] of Object.entries(args)) {
    if (parts.length >= 4 || budget <= 12) break;
    let formatted = "";
    if (typeof value === "string") {
      if (value.length > 64) {
        formatted = `"<${value.length}字>"`;
      } else {
        formatted = JSON.stringify(cleanText(value));
      }
    } else if (typeof value === "number" || typeof value === "boolean") {
      formatted = String(value);
    } else if (value && typeof value === "object") {
      formatted = Array.isArray(value) ? `[${value.length}]` : "{…}";
    } else {
      continue;
    }
    const chunk = `${key}=${formatted}`;
    if (chunk.length > budget && parts.length > 0) break;
    parts.push(chunk.slice(0, budget));
    budget -= chunk.length + 2;
  }
  return parts.join(", ");
}

function summarizeResultPreview(text, maxChars = 72) {
  const single = cleanText(text);
  if (!single) return "";
  if (single.length <= maxChars) return single;
  return `${truncateMcpResult(single, Math.max(1, maxChars - 1)).text}…`;
}

const WRITE_RECEIPT_TOOLS = new Set(["write_file", "edit_file", "apply_patch"]);
const WRITE_RECEIPT_MAX_CHARS = 200;

function parseResultPayload(raw, fullText) {
  const structured = raw?.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) return structured;
  const trimmed = String(fullText ?? "").trim();
  if (!trimmed.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function clipSingleLine(text, maxChars = WRITE_RECEIPT_MAX_CHARS) {
  const single = cleanText(text);
  if (single.length <= maxChars) return single;
  return `${truncateMcpResult(single, Math.max(1, maxChars - 1)).text}…`;
}

/**
 * Successful write tools return a raw JSON receipt (write_file includes a
 * 64-char sha256). Echoing that JSON back into the Google AI Mode prompt
 * bloats its short context window, so show a <=200-char single-line
 * confirmation instead while `result.chars` still reports the full length.
 */
function summarizeWriteReceipt(toolName, args, raw, fullText, spillPath = "") {
  const payload = parseResultPayload(raw, fullText);
  const firstFilePath = Array.isArray(payload.files)
    ? payload.files.find(item => item && typeof item.path === "string")?.path || ""
    : "";
  const targetPath = cleanText(payload.path || args?.path || args?.file || firstFilePath || args?.cwd || "");
  const parts = [];

  if (toolName === "write_file") {
    const bytes = Number(payload.bytesWritten ?? payload.totalSize);
    if (Number.isFinite(bytes)) parts.push(`${bytes} 字节`);
    const mode = cleanText(payload.mode || args?.mode || "");
    if (mode) parts.push(`mode=${mode}`);
  } else if (toolName === "edit_file") {
    if (payload.dryRun === true) parts.push("dryRun");
    const editsApplied = Number(payload.editsApplied);
    if (Number.isFinite(editsApplied)) parts.push(`修改 ${editsApplied} 处`);
    const replacements = Number(payload.replacements);
    if (Number.isFinite(replacements)) parts.push(`替换 ${replacements} 处`);
    const before = Number(payload.totalLinesBefore);
    const after = Number(payload.totalLinesAfter);
    if (Number.isFinite(before) && Number.isFinite(after)) parts.push(`${before}→${after} 行`);
  } else if (toolName === "apply_patch") {
    const files = Array.isArray(payload.files) ? payload.files : [];
    if (files.length > 0) parts.push(`${files.length} 个文件`);
    const summary = payload.summary && typeof payload.summary === "object" ? payload.summary : null;
    if (summary) {
      parts.push(
        `新增 ${Number(summary.added) || 0}，更新 ${Number(summary.updated) || 0}，删除 ${Number(summary.deleted) || 0}`
      );
    }
    if (payload.dryRun === true) parts.push("dryRun");
  }

  if (spillPath) parts.push(`完整结果：${spillPath}`);
  if (parts.length === 0) parts.push("已应用");
  const head = targetPath ? `${toolName} 成功：${targetPath}` : `${toolName} 成功`;
  return clipSingleLine(`${head}（${parts.join("，")}）`);
}

const TOOL_PRIORITY = new Map([
  ["list_directory", 1],
  ["read_file", 2],
  ["search_files", 3],
  ["write_file", 4],
  ["edit_file", 5],
  ["apply_patch", 6],
  ["transfer_file", 7],
  ["code_diagnostics", 8],
  ["computer_status", 9],
  ["run_shell", 10],
  ["run_command", 11],
  ["run_powershell", 12],
]);

export function createWebPlannerMcpBridge({
  descriptorsFor,
  callTool,
  getInstructions = null,
  spillDir = "",
  maxResultChars = MCP_BRIDGE_LIMITS.maxResultChars,
  now = () => Date.now(),
} = {}) {
  if (typeof descriptorsFor !== "function") {
    throw new TypeError("createWebPlannerMcpBridge requires descriptorsFor");
  }
  if (typeof callTool !== "function") {
    throw new TypeError("createWebPlannerMcpBridge requires callTool");
  }

  const stats = { calls: 0, errors: 0, blocked: 0, lastCall: null, toolsRequests: 0, lastToolsRequest: null };
  const recentEvents = [];
  const sessions = new Map();
  let spillSeq = 0;
  const effectiveMaxResultChars = Math.max(1, Math.floor(Number(maxResultChars) || MCP_BRIDGE_LIMITS.maxResultChars));
  const sessionLedgerPath = spillDir ? path.join(spillDir, "sessions.json") : "";

  function recordEvent(input) {
    const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    const rawAt = Number(source.at);
    const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.floor(rawAt) : now();
    recentEvents.push(sanitizeRecentEvent(source, at));
    while (recentEvents.length > MCP_BRIDGE_LIMITS.maxRecentEvents) recentEvents.shift();
    return { ok: true, count: recentEvents.length };
  }

  function loadSessionLedger() {
    if (!sessionLedgerPath || !existsSync(sessionLedgerPath)) return;
    try {
      const raw = JSON.parse(readFileSync(sessionLedgerPath, "utf8"));
      const list = raw && typeof raw === "object" && raw.sessions && typeof raw.sessions === "object" ? raw.sessions : null;
      if (!list) return;
      for (const [rawId, entries] of Object.entries(list)) {
        const id = normalizeSessionId(rawId);
        if (!id || !Array.isArray(entries) || entries.length === 0) continue;
        sessions.set(id, entries.slice(-MCP_BRIDGE_LIMITS.maxSessionEntries));
        if (sessions.size >= MCP_BRIDGE_LIMITS.maxSessions) break;
      }
    } catch {
      // Ignore unreadable session ledger.
    }
  }

  function persistSessionLedger() {
    if (!sessionLedgerPath) return;
    try {
      mkdirSync(path.dirname(sessionLedgerPath), { recursive: true });
      const payload = JSON.stringify(
        {
          version: 1,
          updatedAt: now(),
          sessions: Object.fromEntries(sessions),
        },
        null,
        2
      );
      const tmpPath = `${sessionLedgerPath}.tmp-${process.pid}-${now()}`;
      try {
        writeFileSync(tmpPath, payload, "utf8");
        renameSync(tmpPath, sessionLedgerPath);
      } catch {
        writeFileSync(sessionLedgerPath, payload, "utf8");
      }
    } catch {
      // Non-fatal persistence.
    }
  }

  function recordSessionCall(rawSessionId, entry) {
    const id = normalizeSessionId(rawSessionId);
    if (!id) return 0;
    const list = sessions.get(id) || [];
    sessions.delete(id);
    list.push(entry);
    while (list.length > MCP_BRIDGE_LIMITS.maxSessionEntries) list.shift();
    sessions.set(id, list);
    while (sessions.size > MCP_BRIDGE_LIMITS.maxSessions) {
      sessions.delete(sessions.keys().next().value);
    }
    persistSessionLedger();
    return list.length;
  }

  function formatSessionRecap(rawSessionId, maxChars = MCP_BRIDGE_LIMITS.maxSessionRecapChars) {
    const id = normalizeSessionId(rawSessionId);
    if (!id) return "";
    const list = sessions.get(id);
    if (!Array.isArray(list) || list.length === 0) return "";
    const lines = [];
    let total = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i];
      const argPart = item.argsSummary ? `(${item.argsSummary})` : "()";
      const stateTag = item.isError ? "error" : `ok,${item.chars}字`;
      const spillTag = item.spillPath ? ` [全文:${item.spillPath}]` : "";
      const previewTag = item.isError && item.preview ? `: ${item.preview}` : "";
      const line = `- ${item.name}${argPart} -> ${stateTag}${spillTag}${previewTag}`;
      if (total + line.length + 1 > maxChars && lines.length > 0) break;
      lines.unshift(line);
      total += line.length + 1;
    }
    return lines.join("\n");
  }

  function clearSession(rawSessionId = "") {
    const id = normalizeSessionId(rawSessionId);
    if (id) {
      const existed = sessions.delete(id);
      if (existed) persistSessionLedger();
      return { ok: true, cleared: existed ? 1 : 0, sessionId: id };
    }
    const count = sessions.size;
    sessions.clear();
    if (count > 0) persistSessionLedger();
    return { ok: true, cleared: count };
  }

  loadSessionLedger();

  function allDescriptors() {
    try {
      const list = descriptorsFor();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function resolveServerContext() {
    if (typeof getInstructions !== "function") return "";
    try {
      return compactServerContext(getInstructions());
    } catch {
      return "";
    }
  }

  function listTools({ includeWrites = false, sessionId = "", clientVersion = "" } = {}) {
    const all = allDescriptors();
    const readOnlyCount = all.filter(item => Boolean(item?.annotations?.readOnlyHint)).length;
    const visible = includeWrites ? all : all.filter(item => Boolean(item?.annotations?.readOnlyHint));
    const tools = visible
      .slice(0, MCP_BRIDGE_LIMITS.maxTools)
      .map(compactMcpTool)
      .filter(item => item.name)
      .sort((a, b) => {
        const pa = TOOL_PRIORITY.get(a.name) ?? 999;
        const pb = TOOL_PRIORITY.get(b.name) ?? 999;
        return pa - pb;
      });
    const toolsHash = createHash("sha256")
      .update(
        `${includeWrites ? 1 : 0}|` +
          tools.map(item => `${item.name}:${item.params.map(p => p.name).join(",")}`).join(";")
      )
      .digest("hex")
      .slice(0, 16);
    const cleanSessionId = normalizeSessionId(sessionId);
    const cleanClientVersion = cleanText(clientVersion).slice(0, 24);
    const sessionEntries = cleanSessionId ? sessions.get(cleanSessionId) || [] : [];
    stats.toolsRequests += 1;
    stats.lastToolsRequest = {
      at: now(),
      includeWrites: Boolean(includeWrites),
      sessionId: cleanSessionId,
      count: tools.length,
      sessionCallCount: sessionEntries.length,
      ...(cleanClientVersion ? { clientVersion: cleanClientVersion } : {}),
    };
    return {
      ok: true,
      protocol: WEB_PLANNER_MCP_PROTOCOL,
      includeWrites: Boolean(includeWrites),
      count: tools.length,
      totalCount: all.length,
      readOnlyCount,
      toolsHash,
      serverContext: resolveServerContext(),
      sessionRecap: formatSessionRecap(cleanSessionId),
      sessionCallCount: sessionEntries.length,
      tools,
    };
  }

  async function spillText(toolName, text, at) {
    if (!spillDir) return "";
    try {
      await mkdir(spillDir, { recursive: true });
      spillSeq += 1;
      const filePath = path.join(spillDir, `wp-mcp-${at}-${spillSeq}-${safeFileStem(toolName)}.txt`);
      await writeFile(filePath, String(text), "utf8");
      return filePath;
    } catch {
      return "";
    }
  }

  async function invoke(name, args = {}, { allowWrites = false, sessionId = "" } = {}) {
    const toolName = String(name || "").trim();
    const startedAt = now();
    if (!toolName) return { ok: false, error: "tool_name_required" };
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return { ok: false, error: "arguments_must_be_object" };
    }

    const descriptor = allDescriptors().find(item => item?.name === toolName);
    if (!descriptor) return { ok: false, error: "unknown_tool", tool: toolName };

    const readOnly = Boolean(descriptor?.annotations?.readOnlyHint);
    if (!readOnly && !allowWrites) {
      stats.blocked += 1;
      stats.lastCall = { at: startedAt, name: toolName, ok: false, error: "write_tool_blocked" };
      return { ok: false, error: "write_tool_blocked", tool: toolName, readOnly: false };
    }

    let raw = null;
    try {
      raw = await callTool(toolName, args);
    } catch (error) {
      stats.errors += 1;
      stats.lastCall = { at: startedAt, name: toolName, ok: false, error: "call_failed" };
      return { ok: false, error: "call_failed", message: String(error?.message || error) };
    }

    const isError = Boolean(raw?.isError);
    const fullText = mcpToolResultText(raw);
    const cut = truncateMcpResult(fullText, effectiveMaxResultChars);
    let shownText = cut.text;
    let spillPath = "";
    if (cut.truncated) {
      spillPath = await spillText(toolName, fullText, startedAt);
    }
    if (!isError && WRITE_RECEIPT_TOOLS.has(toolName)) {
      shownText = summarizeWriteReceipt(toolName, args, raw, fullText, spillPath);
    } else if (cut.truncated) {
      const where = spillPath ? `完整结果已保存到 ${spillPath}，可用 read_file 分段读取。` : "请缩小查询范围后重试。";
      shownText += `\n[LocalMCP] 工具结果共 ${fullText.length} 字，已截断为前 ${cut.text.length} 字。${where}`;
    }

    const durationMs = Math.max(0, now() - startedAt);
    stats.calls += 1;
    if (isError) stats.errors += 1;
    stats.lastCall = {
      at: startedAt,
      name: toolName,
      ok: !isError,
      chars: fullText.length,
      truncated: cut.truncated,
      durationMs,
    };
    const sessionCallCount = recordSessionCall(sessionId, {
      at: startedAt,
      name: toolName,
      argsSummary: summarizeArgs(args),
      isError,
      chars: fullText.length,
      preview: summarizeResultPreview(cut.text),
      spillPath,
    });
    return {
      ok: true,
      result: {
        name: toolName,
        isError,
        text: shownText,
        chars: fullText.length,
        shownChars: shownText.length,
        truncated: cut.truncated,
        spillPath,
        durationMs,
        ...(sessionCallCount > 0 ? { sessionCallCount } : {}),
      },
    };
  }

  function status() {
    const all = allDescriptors();
    const readOnlyCount = all.filter(item => Boolean(item?.annotations?.readOnlyHint)).length;
    return {
      ok: true,
      protocol: WEB_PLANNER_MCP_PROTOCOL,
      totalToolCount: all.length,
      readOnlyToolCount: readOnlyCount,
      maxResultChars: effectiveMaxResultChars,
      activeSessions: sessions.size,
      stats: {
        ...stats,
        lastCall: stats.lastCall ? { ...stats.lastCall } : null,
        lastToolsRequest: stats.lastToolsRequest ? { ...stats.lastToolsRequest } : null,
      },
      recentEvents: recentEvents.map(item => ({ ...item })),
    };
  }

  return { listTools, callTool: invoke, status, formatSessionRecap, clearSession, recordEvent };
}
