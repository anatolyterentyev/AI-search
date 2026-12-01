// Native Node.js Streamable HTTP MCP client for FlyMy.AI (https://mcp-agents.flymy.ai/mcp).
// Replaces @graphed-inc/sdk as the unified infrastructure layer for tools, LLM calls,
// Search Console, GA4, and sandboxes.
//
// Auth resolution order:
//   1. FLYMYAI_TOKEN env var (direct Bearer token)
//   2. FLYMYAI_TOKENS_PATH env var (JSON file with access_token, refresh_token, client_id, expires_at)
//   3. ~/.gemini/skills/flymyai/tokens.json (persistent Antigravity Cloud VM skill credentials)
//   4. ./.flymyai-tokens.json
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const FLYMYAI_MCP_URL = (process.env.FLYMYAI_MCP_URL || "https://mcp-agents.flymy.ai/mcp").replace(/\/$/, "");
export const FLYMYAI_TOKEN_URL = process.env.FLYMYAI_TOKEN_URL || "https://backend.flymy.ai/oauth/token";

function tokenCandidates() {
  const list = [];
  if (process.env.FLYMYAI_TOKENS_PATH) list.push(process.env.FLYMYAI_TOKENS_PATH);
  list.push(path.join(os.homedir(), ".gemini", "skills", "flymyai", "tokens.json"));
  list.push(path.join(process.cwd(), ".flymyai-tokens.json"));
  return list;
}

export function resolveTokensPath() {
  for (const p of tokenCandidates()) {
    if (p && fs.existsSync(p)) return p;
  }
  return tokenCandidates()[0];
}

function loadTokensFile() {
  const p = resolveTokensPath();
  if (!p || !fs.existsSync(p)) return null;
  try {
    return { path: p, data: JSON.parse(fs.readFileSync(p, "utf8")) };
  } catch {
    return null;
  }
}

function saveTokensFile(p, data) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), { mode: 0o600 });
  } catch {}
}

async function refreshOAuthToken(filePath, tokens) {
  if (!tokens?.refresh_token || !tokens?.client_id) {
    throw new Error("FlyMy.AI OAuth token expired and no refresh_token/client_id is available. Re-authorize via FlyMy.AI device flow or set FLYMYAI_TOKEN.");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
    client_id: tokens.client_id,
  });
  const res = await fetch(FLYMYAI_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`FlyMy.AI token refresh failed (${res.status}): ${txt.slice(0, 300)}`);
  }
  const fresh = await res.json();
  const merged = { ...tokens, ...fresh };
  if (fresh.expires_in) merged.expires_at = Math.floor(Date.now() / 1000) + Number(fresh.expires_in);
  saveTokensFile(filePath, merged);
  return merged;
}

export class FlyMyAIClient {
  constructor({ url = FLYMYAI_MCP_URL } = {}) {
    this.url = url;
    this.sessionId = null;
    this._reqId = 0;
    this._initialized = false;
    this._initPromise = null;
    this._tokenCache = null; // { path, data }
  }

  async _ensureToken(forceRefresh = false) {
    if (process.env.FLYMYAI_TOKEN && !forceRefresh) return process.env.FLYMYAI_TOKEN;
    if (!this._tokenCache) this._tokenCache = loadTokensFile();
    if (!this._tokenCache?.data?.access_token) {
      if (process.env.FLYMYAI_TOKEN) return process.env.FLYMYAI_TOKEN;
      throw new Error("FlyMy.AI credentials not found. Set FLYMYAI_TOKEN or configure ~/.gemini/skills/flymyai/tokens.json.");
    }
    const now = Math.floor(Date.now() / 1000);
    const exp = Number(this._tokenCache.data.expires_at || 0);
    if (forceRefresh || (exp && now >= exp - 60)) {
      this._tokenCache.data = await refreshOAuthToken(this._tokenCache.path, this._tokenCache.data);
    }
    return this._tokenCache.data.access_token;
  }

  async _post(payload, { expectResponse = true, retryAuth = true, timeoutMs = 180_000 } = {}) {
    const token = await this._ensureToken(false);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 401 && retryAuth) {
      await this._ensureToken(true);
      this.sessionId = null;
      this._initialized = false;
      return this._post(payload, { expectResponse, retryAuth: false, timeoutMs });
    }

    const sid = res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
    if (sid) this.sessionId = sid;

    const raw = await res.text();
    if (!res.ok) {
      const err = new Error(`FlyMy.AI MCP HTTP ${res.status}: ${raw.slice(0, 600)}`);
      err.status = res.status;
      throw err;
    }
    if (!expectResponse || !raw.trim()) return null;

    const ctype = res.headers.get("content-type") || "";
    if (ctype.includes("text/event-stream")) {
      let last = null;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const chunk = line.slice(5).trim();
        if (!chunk) continue;
        try {
          const obj = JSON.parse(chunk);
          if ("result" in obj || "error" in obj) last = obj;
        } catch {}
      }
      return last;
    }
    return JSON.parse(raw);
  }

  async initialize() {
    if (this._initialized && this.sessionId) return;
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      this._reqId += 1;
      await this._post({
        jsonrpc: "2.0",
        id: this._reqId,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "ai-search-flymyai", version: "1.0.0" },
        },
      });
      await this._post(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { expectResponse: false }
      );
      this._initialized = true;
    })().finally(() => {
      this._initPromise = null;
    });
    return this._initPromise;
  }

  async callMcpTool(name, args = {}, { timeoutMs = 180_000 } = {}) {
    await this.initialize();
    this._reqId += 1;
    const rpc = await this._post(
      {
        jsonrpc: "2.0",
        id: this._reqId,
        method: "tools/call",
        params: { name, arguments: args },
      },
      { timeoutMs }
    );
    if (rpc?.error) {
      const err = new Error(`FlyMy.AI MCP error (${name}): ${rpc.error.message || JSON.stringify(rpc.error)}`);
      err.code = rpc.error.code;
      throw err;
    }
    const content = rpc?.result?.content || [];
    const text = content
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (rpc?.result?.isError) {
      const msg = typeof parsed === "object" && parsed?.message ? parsed.message : String(text || "FlyMy.AI tool error");
      const err = new Error(msg);
      err.remote = true;
      throw err;
    }
    return { parsed, text, raw: rpc };
  }

  async _hydrateMemoryKey(memoryKey) {
    let buf = "";
    let offset = 0;
    const limit = 12000;
    for (let page = 0; page < 15; page++) {
      const { parsed, text } = await this.callMcpTool("read_tool_response", { memory_key: memoryKey, offset, limit }, { timeoutMs: 60_000 });
      const chunk = typeof parsed === "object" && parsed
        ? (parsed.content ?? parsed.chunk ?? parsed.data ?? parsed.text ?? "")
        : String(text || "");
      if (!chunk) break;
      buf += String(chunk);
      const hasMore = typeof parsed === "object" && parsed && (parsed.has_more === true || (typeof parsed.total_length === "number" && offset + String(chunk).length < parsed.total_length));
      offset += String(chunk).length;
      if (!hasMore && String(chunk).length < limit) break;
    }
    try {
      return JSON.parse(buf);
    } catch {
      return buf;
    }
  }

  async executeTool(tool, action, args = {}, { operationKey, timeoutMs = 180_000 } = {}) {
    const key = operationKey || `${tool}-${action}-${randomUUID()}`;
    const { parsed, text } = await this.callMcpTool(
      "execute_tool",
      { tool, action, arguments: args, operation_key: key },
      { timeoutMs }
    );
    if (parsed && typeof parsed === "object" && parsed.outcome === "rejected") {
      const err = new Error(parsed.message || `FlyMy.AI ${tool}/${action} rejected`);
      err.remote = !parsed.retryable;
      err.detail = parsed.detail;
      throw err;
    }
    if (parsed && typeof parsed === "object" && parsed.error && !parsed.result) {
      const err = new Error(typeof parsed.error === "string" ? parsed.error : parsed.error.message || JSON.stringify(parsed.error));
      err.remote = true;
      throw err;
    }
    let data = parsed && typeof parsed === "object" && "result" in parsed ? parsed.result : parsed;
    if (data && typeof data === "object" && data.memory_key && !data.tasks && !data.data) {
      try {
        const hydrated = await this._hydrateMemoryKey(data.memory_key);
        if (hydrated) data = hydrated;
      } catch {}
    }
    const costUsd = Number(
      parsed?.cost_usd ?? parsed?.billing?.cost_usd ?? data?.cost ?? data?.data?.cost ?? 0
    ) || 0;
    return { data, raw: parsed, text, costUsd };
  }

  async whoami() {
    const { parsed } = await this.callMcpTool("whoami", {});
    return parsed;
  }
}

export const flymyai = new FlyMyAIClient();
