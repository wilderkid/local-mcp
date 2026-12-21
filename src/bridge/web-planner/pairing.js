/**
 * One-time pairing code + persistent 30-day bearer token store for the
 * LocalMCP Google AI Mode browser extension.
 *
 * Flow:
 *   1. LocalMCP desktop settings issues a 6-digit code via issueCode().
 *   2. Extension popup redeems it via redeem(code) and stores the token.
 *   3. Tokens persist to disk when `storePath` is provided so LocalMCP
 *      restarts or in-place reloads never drop paired extensions.
 *   4. Rotating LocalMCP's SECRET_KEY calls revokeAll() to invalidate tokens.
 */

import { randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIR_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function createPairingStore({
  now = () => Date.now(),
  codeTtlMs = PAIR_CODE_TTL_MS,
  tokenTtlMs = PAIR_TOKEN_TTL_MS,
  storePath = "",
} = {}) {
  const codes = new Map();
  const tokens = new Map();
  const diskPath = String(storePath || "").trim();

  function loadFromDisk() {
    if (!diskPath || !existsSync(diskPath)) return;
    try {
      const raw = JSON.parse(readFileSync(diskPath, "utf8"));
      const entries = raw && typeof raw === "object" && raw.tokens && typeof raw.tokens === "object" ? raw.tokens : null;
      if (!entries) return;
      const current = now();
      for (const [tok, exp] of Object.entries(entries)) {
        const key = String(tok || "").trim();
        const expiresAt = Number(exp);
        if (key && Number.isFinite(expiresAt) && expiresAt > current) {
          tokens.set(key, expiresAt);
        }
      }
    } catch {
      // Ignore corrupt or unreadable token cache; extension can re-pair cleanly.
    }
  }

  function persistToDisk() {
    if (!diskPath) return;
    try {
      const dir = path.dirname(diskPath);
      mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(
        {
          version: 1,
          updatedAt: now(),
          tokens: Object.fromEntries(tokens),
        },
        null,
        2
      );
      const tmpPath = `${diskPath}.tmp-${process.pid}-${now()}`;
      try {
        writeFileSync(tmpPath, payload, "utf8");
        renameSync(tmpPath, diskPath);
      } catch {
        writeFileSync(diskPath, payload, "utf8");
      }
    } catch {
      // Best-effort persistence: never fail in-memory pairing on disk errors.
    }
  }

  function prune() {
    const current = now();
    for (const [code, expiresAt] of codes) if (expiresAt <= current) codes.delete(code);
    let removedToken = false;
    for (const [token, expiresAt] of tokens) {
      if (expiresAt <= current) {
        tokens.delete(token);
        removedToken = true;
      }
    }
    if (removedToken) persistToDisk();
  }

  loadFromDisk();

  return {
    issueCode() {
      prune();
      let code = "";
      do {
        code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      } while (codes.has(code));
      codes.set(code, now() + codeTtlMs);
      return code;
    },

    redeem(code) {
      prune();
      const key = String(code ?? "").trim();
      const expiresAt = codes.get(key);
      if (!expiresAt || expiresAt <= now()) return null;
      codes.delete(key);
      const token = randomBytes(32).toString("hex");
      tokens.set(token, now() + tokenTtlMs);
      persistToDisk();
      return token;
    },

    verify(token) {
      prune();
      const expiresAt = tokens.get(String(token ?? ""));
      return Boolean(expiresAt && expiresAt > now());
    },

    revoke(token) {
      if (tokens.delete(String(token ?? ""))) {
        persistToDisk();
      }
    },

    revokeAll() {
      codes.clear();
      const hadTokens = tokens.size > 0;
      tokens.clear();
      if (hadTokens) persistToDisk();
    },

    tokenCount() {
      prune();
      return tokens.size;
    },

    cleanup() {
      prune();
    },
  };
}
