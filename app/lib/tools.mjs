// Every paid call goes through here: FlyMy.AI MCP gateway (DataForSEO, Firecrawl, OpenRouter,
// Perplexity, Apollo, Emailable, YouTube, Search Console, GA4, Sandbox).
// Cacheable tool results are kept in `lookups`.
import { createHash, randomUUID } from "node:crypto";
import OpenAI from "openai";
import { flymyai } from "./flymyai.mjs";
import { pool, one } from "./db.mjs";

export { flymyai };

// Tests swap in fakes. Never set in production.
let fake = null, fakeLlm = null, fakeWh = null;
export const setFake = (tools, llm, wh) => { fake = tools; fakeLlm = llm; fakeWh = wh; };
export const hasFakeWh = () => !!fakeWh;

// Estimated credits (1 credit = 1 cent) when FlyMy.AI response does not report an explicit USD cost.
export const CLORO_CREDITS = { CHATGPT: 0.4, GEMINI: 0.4, AIMODE: 0.25, GOOGLE: 0.2, BING_AIMODE: 0.3 };
const FLAT = { "serper:": 0.15, "apollo:": 0.9, "million-verifier:": 0.05, "scrapecreators:": 0.2 };
export function creditsOf(id, input, result) {
  if (result && typeof result._flymyaiCostUsd === "number" && result._flymyaiCostUsd > 0) {
    return Math.round(result._flymyaiCostUsd * 100 * 1000) / 1000;
  }
  for (const [p, c] of Object.entries(FLAT)) if (id.startsWith(p)) return c;
  if (id === "cloro:async/task/batch") {
    return (result && result.tasks || []).reduce((s, t) => s + (t.task && t.task.status === "COMPLETED" ? (CLORO_CREDITS[t.task.taskType] || 0.25) : 0), 0);
  }
  if (id.startsWith("cloro:")) return 0.4;
  // DataForSEO reports its own USD cost.
  if (id.startsWith("dataforseo:") && result && typeof result.cost === "number") return Math.round(result.cost * 100 * 1000) / 1000;
  return 0.5;
}

const keyOf = (id, input) => createHash("sha1").update(id + JSON.stringify(input)).digest("hex");

// Country ISO -> DataForSEO location_code / language_code
const LOC_MAP = { US: 2840, GB: 2826, UK: 2826, CA: 2124, AU: 2036, DE: 2276, FR: 2250, ES: 2724, NL: 2528, IN: 2356, NZ: 2554, IE: 2372, IT: 2380, BR: 2076, MX: 2484 };
const LANG_MAP = { DE: "de", FR: "fr", ES: "es", NL: "nl", IT: "it", BR: "pt", MX: "es" };
const locOf = (cc) => LOC_MAP[String(cc || "US").toUpperCase()] || 2840;
const langOf = (cc) => LANG_MAP[String(cc || "US").toUpperCase()] || "en";

function extractUrlsFromText(text) {
  return [...new Set(String(text || "").match(/https?:\/\/[^\s)\]"'>]+/g) || [])].map((url) => ({ url }));
}

function normalizeDfsSources(items) {
  const out = [];
  for (const x of items || []) {
    if (!x) continue;
    if (typeof x === "string") out.push({ url: x });
    else if (x.url || x.link) out.push({ url: x.url || x.link, title: x.title || x.source || x.domain || "", domain: x.domain || "" });
  }
  return out;
}

const unwrapDfs = (d) => (d && d.data && (d.data.tasks || d.data.items || d.data.result) ? d.data : d) || {};

// Convert a single cloro-style AI engine task to FlyMy.AI DataForSEO AI/SERP tools.
async function runEngineTaskViaFlyMyAI(taskType, payload, opKey) {
  const prompt = payload.prompt || payload.query || "";
  const cc = String(payload.country || "US").toUpperCase();
  const location_code = locOf(cc);
  const language_code = langOf(cc);

  if (taskType === "CHATGPT" || taskType === "GEMINI") {
    const platform = taskType === "CHATGPT" ? "chat_gpt" : "gemini";
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_ai_llm_scraper", {
      platform,
      keyword: prompt,
      location_code,
      language_code,
      ...(platform === "chat_gpt" ? { force_web_search: true } : {}),
    }, { operationKey: opKey, timeoutMs: 240_000 });
    const data = unwrapDfs(rawData);
    const res = data?.tasks?.[0]?.result?.[0] || data?.result?.[0] || data || {};
    const markdown = res.markdown || res.answer || res.text || (Array.isArray(res.items) ? res.items.map((i) => i.markdown || i.text || i.description || "").filter(Boolean).join("\n\n") : "");
    const rawSources = [
      ...(res.sources || []),
      ...(res.references || []),
      ...(Array.isArray(res.items) ? res.items.flatMap((i) => i.sources || i.references || (i.url ? [{ url: i.url, title: i.title }] : [])) : []),
    ];
    const searchQueries = res.search_queries || res.fan_out_queries || [];
    return {
      task: { status: markdown ? "COMPLETED" : "EMPTY", taskType, model: res.model || platform },
      response: { markdown, text: markdown, model: res.model || platform, sources: normalizeDfsSources(rawSources), searchQueries },
      _costUsd: costUsd || Number(data?.cost || 0),
    };
  }

  if (taskType === "AIMODE") {
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_serp_google_ai_mode_live", {
      keyword: prompt,
      location_code,
      language_code,
    }, { operationKey: opKey, timeoutMs: 180_000 });
    const data = unwrapDfs(rawData);
    const res = data?.tasks?.[0]?.result?.[0] || data?.result?.[0] || data || {};
    const items = res.items || [];
    const aiItem = items.find((i) => i.type === "ai_overview" || i.type === "ai_mode" || i.markdown || i.text) || res;
    const markdown = aiItem.markdown || aiItem.text || items.map((i) => i.markdown || i.text || "").filter(Boolean).join("\n\n");
    const rawSources = [
      ...(aiItem.references || []),
      ...(aiItem.sources || []),
      ...(items.flatMap((i) => i.references || i.sources || [])),
    ];
    return {
      task: { status: markdown ? "COMPLETED" : "EMPTY", taskType },
      response: { markdown, text: markdown, sources: normalizeDfsSources(rawSources) },
      _costUsd: costUsd || Number(data?.cost || 0),
    };
  }

  if (taskType === "GOOGLE") {
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_serp_google_organic_live", {
      keyword: prompt,
      location_code,
      language_code,
      load_async_ai_overview: true,
    }, { operationKey: opKey, timeoutMs: 180_000 });
    const data = unwrapDfs(rawData);
    const res = data?.tasks?.[0]?.result?.[0] || data?.result?.[0] || data || {};
    const aio = (res.items || []).find((i) => i.type === "ai_overview");
    if (!aio) {
      return { task: { status: "COMPLETED", taskType }, response: { aioverview: null }, _costUsd: costUsd || Number(data?.cost || 0) };
    }
    const text = aio.markdown || aio.text || (aio.items || []).map((i) => i.markdown || i.text || "").filter(Boolean).join("\n\n");
    const refs = [...(aio.references || []), ...(aio.items || []).flatMap((i) => i.references || [])];
    return {
      task: { status: "COMPLETED", taskType },
      response: { aioverview: { text, markdown: text, sources: normalizeDfsSources(refs) } },
      _costUsd: costUsd || Number(data?.cost || 0),
    };
  }

  // BING_AIMODE (Copilot): use DataForSEO LLM response with web search (OpenAI/Bing) or Bing SERP
  const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_ai_llm_response", {
    platform: "chat_gpt",
    user_prompt: prompt.slice(0, 480),
    web_search: true,
    web_search_country_iso_code: cc,
  }, { operationKey: opKey, timeoutMs: 180_000 });
  const data = unwrapDfs(rawData);
  const res = data?.tasks?.[0]?.result?.[0] || data?.result?.[0] || data || {};
  const markdown = res.markdown || res.answer || res.text || (res.items || []).map((i) => i.sections?.map((s) => s.text).join("\n") || i.text || "").filter(Boolean).join("\n\n");
  const refs = [...(res.annotations || []), ...(res.sources || []), ...(res.references || [])];
  return {
    task: { status: markdown ? "COMPLETED" : "EMPTY", taskType, model: res.model_name || "copilot-web" },
    response: { markdown, text: markdown, sources: normalizeDfsSources(refs.length ? refs : extractUrlsFromText(markdown)) },
    _costUsd: costUsd || Number(data?.cost || 0),
  };
}

// Route legacy tool IDs to FlyMy.AI MCP actions and normalize responses to the app's expected shapes.
async function dispatchFlyMyAI(id, input, { idempotencyKey, timeoutMs = 180_000 } = {}) {
  const opKey = idempotencyKey || `${id.replace(/[^a-z0-9_-]/gi, "_")}-${randomUUID()}`;

  // ---------- DataForSEO ----------
  if (id === "dataforseo:labs.keyword_suggestions.live") {
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_labs_keyword_suggestions", {
      keyword: input.keyword,
      location_code: input.locationCode ?? input.location_code ?? 2840,
      language_code: input.languageCode ?? input.language_code ?? "en",
      limit: input.limit || 200,
      ...(input.order_by ? { order_by: input.order_by } : {}),
    }, { operationKey: opKey, timeoutMs });
    const data = unwrapDfs(rawData);
    return { ...data, _flymyaiCostUsd: costUsd || Number(data.cost || 0) };
  }
  if (id === "dataforseo:labs.keyword_overview.live") {
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_labs_keyword_overview", {
      keywords: input.keywords || [],
      location_code: input.locationCode ?? input.location_code ?? 2840,
      language_code: input.languageCode ?? input.language_code ?? "en",
    }, { operationKey: opKey, timeoutMs });
    const data = unwrapDfs(rawData);
    return { ...data, _flymyaiCostUsd: costUsd || Number(data.cost || 0) };
  }
  if (id === "dataforseo:backlinks.summary.live") {
    const { data: rawData, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_backlinks_summary", {
      target: input.target,
      include_subdomains: input.include_subdomains ?? false,
    }, { operationKey: opKey, timeoutMs });
    const data = unwrapDfs(rawData);
    return { ...data, _flymyaiCostUsd: costUsd || Number(data.cost || 0) };
  }

  // ---------- Web Scrape & Search (Firecrawl / DataForSEO SERP / direct HTTP fallback) ----------
  if (id === "serper:scrape") {
    try {
      const { data, costUsd } = await flymyai.executeTool("firecrawl", "firecrawl_scrape", {
        url: input.url,
        formats: ["markdown"],
      }, { operationKey: opKey, timeoutMs });
      const d = data?.data || data || {};
      const md = d.markdown || d.content || d.text || "";
      if (md) return { markdown: md, text: md, metadata: d.metadata || {}, _flymyaiCostUsd: costUsd };
    } catch {}
    // Direct HTTP fetch fallback (free) when Firecrawl is not connected
    const r = await fetch(input.url, { headers: { "user-agent": "Mozilla/5.0 (compatible; AI-Search/1.0)" }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`scrape HTTP ${r.status} for ${input.url}`);
    const html = await r.text();
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
      .replace(/\s+/g, " ")
      .trim();
    const md = title ? `# ${title}\n\n${text}` : text;
    return { markdown: md, text: md, metadata: { title }, _flymyaiCostUsd: 0 };
  }
  if (id === "serper:search") {
    try {
      const { data, costUsd } = await flymyai.executeTool("firecrawl", "firecrawl_search", {
        query: input.q || input.query,
        limit: input.num || 10,
      }, { operationKey: opKey, timeoutMs });
      const items = data?.data?.web || data?.data || data?.results || (Array.isArray(data) ? data : []);
      const organic = items.map((x, idx) => ({
        position: idx + 1,
        link: x.url || x.link || "",
        title: x.title || "",
        snippet: x.description || x.snippet || x.markdown?.slice(0, 300) || "",
      })).filter((x) => x.link);
      return { organic, _flymyaiCostUsd: costUsd };
    } catch {
      const { data, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_serp_google_organic_live", {
        keyword: input.q || input.query,
        location_code: 2840,
        language_code: "en",
        depth: input.num || 10,
      }, { operationKey: `${opKey}-dfs`, timeoutMs });
      const items = data?.tasks?.[0]?.result?.[0]?.items || [];
      const organic = items.filter((i) => i.type === "organic" && i.url).map((i, idx) => ({
        position: i.rank_group || idx + 1,
        link: i.url,
        title: i.title || "",
        snippet: i.description || "",
      }));
      return { organic, _flymyaiCostUsd: costUsd };
    }
  }

  // ---------- AI Engines (replacing cloro with FlyMy.AI DataForSEO AI/SERP) ----------
  if (id === "cloro:async/task/batch") {
    const tasks = input.tasks || [];
    const results = new Array(tasks.length);
    let totalCost = 0;
    await lanes(tasks, 4, async (t, idx) => {
      try {
        const r = await runEngineTaskViaFlyMyAI(t.taskType, t.payload || {}, `${opKey}-${idx}`);
        totalCost += r._costUsd || 0;
        results[idx] = r;
      } catch (err) {
        results[idx] = { task: { status: "FAILED", taskType: t.taskType }, error: { message: String(err.message).slice(0, 300) } };
      }
    });
    return { tasks: results, submitErrors: [], _flymyaiCostUsd: totalCost };
  }
  if (id.startsWith("cloro:monitor/")) {
    const map = {
      "cloro:monitor/chatgpt": "CHATGPT",
      "cloro:monitor/gemini": "GEMINI",
      "cloro:monitor/aimode": "AIMODE",
      "cloro:monitor/google": "GOOGLE",
      "cloro:monitor/bing/aimode": "BING_AIMODE",
    };
    const r = await runEngineTaskViaFlyMyAI(map[id] || "CHATGPT", input, opKey);
    return { ...r, _flymyaiCostUsd: r._costUsd || 0 };
  }

  // ---------- Outreach Enrichment & Email Verification ----------
  if (id === "apollo:people.match") {
    const { data, costUsd } = await flymyai.executeTool("apollo", "apollo_people_match", {
      first_name: input.firstName || input.first_name,
      last_name: input.lastName || input.last_name,
      domain: input.domain,
    }, { operationKey: opKey, timeoutMs });
    return { ...(data || {}), _flymyaiCostUsd: costUsd };
  }
  if (id === "million-verifier:validate") {
    const { data, costUsd } = await flymyai.executeTool("emailable", "EMAILABLE_VERIFY_EMAIL", {
      email: input.email,
    }, { operationKey: opKey, timeoutMs });
    const state = String(data?.state || data?.result || data?.status || "unknown").toLowerCase();
    const normalized = state === "deliverable" || state === "valid" || state === "ok" ? "ok" : state;
    return { result: normalized, raw: data, _flymyaiCostUsd: costUsd };
  }

  // ---------- Reddit & YouTube ----------
  if (id === "scrapecreators:v1/reddit/search") {
    const { data, costUsd } = await flymyai.executeTool("firecrawl", "firecrawl_search", {
      query: `site:reddit.com ${input.query}`,
      limit: 15,
    }, { operationKey: opKey, timeoutMs });
    const items = data?.data?.web || data?.data || data?.results || [];
    const posts = items.map((x) => ({
      title: x.title || "",
      selftext: x.description || x.snippet || "",
      url: x.url || x.link || "",
      permalink: x.url || x.link || "",
    })).filter((p) => p.url);
    return { posts, _flymyaiCostUsd: costUsd };
  }
  if (id === "scrapecreators:v1/reddit/post/comments") {
    const clean = String(input.url || "").replace(/\/?(\?.*)?$/, "");
    try {
      const r = await fetch(`${clean}.json?raw_json=1`, { headers: { "user-agent": "ai-search-bot/1.0" }, signal: AbortSignal.timeout(20_000) });
      if (r.ok) {
        const arr = await r.json();
        const post = arr?.[0]?.data?.children?.[0]?.data || {};
        const comments = (arr?.[1]?.data?.children || []).map((c) => c?.data).filter((c) => c && c.body).map((c) => ({
          body: c.body, author: c.author || "", score: c.score || 0,
        }));
        return { post: { title: post.title || "", selftext: post.selftext || "" }, comments, _flymyaiCostUsd: 0 };
      }
    } catch {}
    const { data, costUsd } = await flymyai.executeTool("firecrawl", "firecrawl_scrape", { url: input.url, formats: ["markdown"] }, { operationKey: opKey, timeoutMs });
    const md = data?.data?.markdown || data?.markdown || "";
    return { post: { title: data?.data?.metadata?.title || "", selftext: md.slice(0, 4000) }, comments: [], _flymyaiCostUsd: costUsd };
  }
  if (id === "scrapecreators:v1/youtube/video") {
    try {
      const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(input.url)}&format=json`, { signal: AbortSignal.timeout(15_000) });
      if (r.ok) {
        const j = await r.json();
        return { title: j.title || "", description: j.author_name ? `Channel: ${j.author_name}` : "", _flymyaiCostUsd: 0 };
      }
    } catch {}
    const { data, costUsd } = await flymyai.executeTool("firecrawl", "firecrawl_scrape", { url: input.url, formats: ["markdown"] }, { operationKey: opKey, timeoutMs });
    return { title: data?.data?.metadata?.title || "", description: (data?.data?.markdown || "").slice(0, 2000), _flymyaiCostUsd: costUsd };
  }
  if (id === "scrapecreators:v1/youtube/video/comments") {
    const { data, costUsd } = await flymyai.executeTool("youtube_public", "youtube_comments", {
      video: input.url,
      max_results: 30,
    }, { operationKey: opKey, timeoutMs });
    const raw = data?.comments || data?.items || (Array.isArray(data) ? data : []);
    const comments = raw.map((c) => ({
      text: c.text || c.textDisplay || c.snippet?.topLevelComment?.snippet?.textDisplay || "",
      author: c.author || c.authorDisplayName || "",
      likes: c.likes ?? c.likeCount ?? 0,
    })).filter((c) => c.text);
    return { comments, _flymyaiCostUsd: costUsd };
  }

  // Generic passthrough for explicit "flymyai:<tool>:<action>" IDs
  if (id.startsWith("flymyai:")) {
    const [, tool, action] = id.split(":");
    const { data, costUsd } = await flymyai.executeTool(tool, action, input, { operationKey: opKey, timeoutMs });
    return { ...(typeof data === "object" && data ? data : { value: data }), _flymyaiCostUsd: costUsd };
  }

  throw new Error(`Unsupported tool id for FlyMy.AI adapter: ${id}`);
}

// ctx: { brandId, jobId } — attributes spend to a job and brand. ttlDays 0 = never cache.
export async function call(id, input, { ttlDays = 7, ctx = {}, fresh = false, timeoutSeconds = 600 } = {}) {
  const key = keyOf(id, input);
  if (ttlDays && !fresh) {
    const hit = await one(`SELECT result FROM lookups WHERE key = $1 AND fetched_at > now() - ($2 || ' days')::interval`, [key, String(ttlDays)]);
    if (hit) return hit.result;
  }
  const result = await waitRun(id, await startRun(id, input), timeoutSeconds);
  const credits = creditsOf(id, input, result);
  if (ttlDays) {
    await pool.query(
      `INSERT INTO lookups (key, tool, input, result, credits, fetched_at) VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (key) DO UPDATE SET result = $4, credits = $5, fetched_at = now()`,
      [key, id, JSON.stringify(input), JSON.stringify(result), credits]);
  }
  await spend(ctx, id, credits);
  return result;
}

export async function spend(ctx, tool, credits) {
  if (!credits) return;
  await pool.query("INSERT INTO credit_log (brand_id, job_id, tool, credits) VALUES ($1,$2,$3,$4)", [ctx.brandId || null, ctx.jobId || null, tool, credits]);
  if (ctx.jobId) await pool.query("UPDATE jobs SET credits = credits + $2 WHERE id = $1", [ctx.jobId, credits]);
}

const isTransient = (e) => /\b(429|50[0-4])\b|ECONNRESET|ETIMEDOUT|fetch failed|socket|request failed with status/i.test(String(e && e.message) + " " + String(e && e.name));
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

// startRun returns a run id; waitRun resolves THAT run's result.
// In FlyMy.AI mode, each run is tracked in-memory with its idempotencyKey so startRun/waitRun
// preserve identical semantics (and retries never double-submit).
const runs = new Map();
let runSeq = 0;

export async function startRun(id, input, opts = {}) {
  const idempotencyKey = opts.idempotencyKey || randomUUID();
  if (fake) {
    const runId = `fake_${++runSeq}`;
    try { runs.set(runId, { ok: true, v: await fake(id, input, { idempotencyKey }) }); }
    catch (e) { if (e.stage === "start") throw e; runs.set(runId, { ok: false, e }); }
    return runId;
  }
  const runId = `fma_${++runSeq}_${idempotencyKey.slice(0, 8)}`;
  const promise = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await dispatchFlyMyAI(id, input, { idempotencyKey });
      } catch (e) {
        if (!isTransient(e) || attempt >= 2) throw e;
        await nap(2500 * (attempt + 1) + Math.random() * 1500);
      }
    }
  })();
  // Prevent unhandled rejection before waitRun attaches
  promise.catch(() => {});
  runs.set(runId, { promise });
  return runId;
}

export async function waitRun(id, runId, timeoutSeconds = 600) {
  const entry = runs.get(runId);
  if (!entry) {
    const e = new Error(`unknown run ${runId}`);
    e.stage = "wait";
    e.remote = true;
    throw e;
  }
  if ("ok" in entry) {
    if (!entry.ok) { entry.e.stage = entry.e.stage || "wait"; entry.e.runId = runId; throw entry.e; }
    return entry.v;
  }
  try {
    const timer = new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${timeoutSeconds}s`)), timeoutSeconds * 1000));
    const val = await Promise.race([entry.promise, timer]);
    runs.delete(runId);
    return val;
  } catch (e) {
    runs.delete(runId);
    e.stage = e.stage || "wait";
    e.runId = runId;
    throw e;
  }
}

// ---------- LLM (FlyMy.AI MCP: OpenRouter / Perplexity / DataForSEO, or optional OpenAI-compatible proxy) ----------
let openai;
function directOpenAIClient() {
  const baseURL = process.env.FLYMYAI_LLM_BASE_URL || (process.env.OPENROUTER_API_KEY ? "https://openrouter.ai/api/v1" : null);
  const apiKey = process.env.FLYMYAI_LLM_API_KEY || process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY;
  if (!baseURL || !apiKey) return null;
  if (!openai) openai = new OpenAI({ baseURL, apiKey });
  return openai;
}

export const FAST_MODEL = "anthropic/claude-haiku-4.5";
export const WRITE_MODEL = "anthropic/claude-sonnet-4.5";

function parseRunModelOutput(text) {
  const raw = String(text || "");
  const parts = raw.split(/\n---\nfinish_reason:/);
  const content = parts[0].trim();
  let costUsd = 0;
  if (parts[1]) {
    const m = parts[1].match(/tokens:\s*(\d+)\s*input,\s*(\d+)\s*output/i);
    if (m) costUsd = (Number(m[1]) * 0.5 + Number(m[2]) * 3.0) / 1_000_000;
  }
  return { content, costUsd };
}

async function runFlyMyAIModel(endpointId, messages, { max_tokens = 1500 } = {}) {
  const prompt = messages.map((m) => (m.role === "system" ? `System: ${m.content}` : m.content)).join("\n\n");
  const { text } = await flymyai.callMcpTool("run_model", {
    endpoint_id: endpointId,
    input: { prompt, max_tokens },
  }, { timeoutMs: 180_000 });
  const { content, costUsd } = parseRunModelOutput(text);
  return {
    choices: [{ message: { content, annotations: [] } }],
    usage: { cost: costUsd },
    model: endpointId,
  };
}

async function chatViaFlyMyAI(model, messages, { max_tokens = 1500, extra = null } = {}) {
  const sysMsg = messages.find((m) => m.role === "system")?.content;
  const userMsg = messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n\n");
  const wantsWeb = /:online|perplexity/i.test(model) || !!extra?.web_search_options;

  if (String(model).startsWith("perplexity/")) {
    try {
      const pplxModel = String(model).replace(/^perplexity\//, "");
      const { data, costUsd } = await flymyai.executeTool("perplexity", "perplexity_chat_completion", {
        model: pplxModel,
        messages,
        max_tokens,
        ...(extra?.web_search_options ? { web_search_options: extra.web_search_options } : {}),
      });
      const r = data || {};
      const msg = r.choices?.[0]?.message || {};
      const cites = (r.citations || []).map((u) => (typeof u === "string" ? { url: u, title: "" } : { url: u.url || "", title: u.title || "" })).filter((x) => x.url);
      if (msg.content) return { choices: [{ message: { content: msg.content, annotations: cites.map((c) => ({ type: "url_citation", url_citation: c })) } }], usage: { cost: costUsd || r.usage?.cost || 0 }, model: r.model || model };
    } catch {}
  }

  // For short web-grounded engine queries (Perplexity, Claude :online, GPT :online, Gemini :online),
  // use DataForSEO LLM Response on FlyMy.AI (max 500 chars user_prompt).
  if (wantsWeb && userMsg.length <= 480) {
    try {
      const platform = /perplexity/i.test(model) ? "perplexity" : /claude|anthropic/i.test(model) ? "claude" : /gemini|google/i.test(model) ? "gemini" : "chat_gpt";
      const cc = extra?.web_search_options?.user_location?.approximate?.country;
      const { data, costUsd } = await flymyai.executeTool("dataforseo", "dataforseo_ai_llm_response", {
        platform,
        user_prompt: userMsg,
        ...(sysMsg ? { system_message: sysMsg } : {}),
        max_output_tokens: max_tokens,
        web_search: true,
        ...(cc ? { web_search_country_iso_code: cc } : {}),
      });
      const res = data?.tasks?.[0]?.result?.[0] || data?.result?.[0] || data || {};
      const text = res.markdown || res.answer || res.text || (res.items || []).map((i) => i.sections?.map((s) => s.text).join("\n") || i.text || "").filter(Boolean).join("\n\n");
      const cites = normalizeDfsSources([...(res.annotations || []), ...(res.sources || []), ...(res.references || [])]);
      if (text) {
        return {
          choices: [{ message: { content: text, annotations: cites.map((c) => ({ type: "url_citation", url_citation: c })) } }],
          usage: { cost: costUsd || 0 },
          model: res.model_name || model,
        };
      }
    } catch {}
  }

  // Primary built-in FlyMy.AI Headless Cloud chat LLM (no BYOK required, billed from FlyMy.AI balance).
  const endpointId = process.env.FLYMYAI_CHAT_MODEL || "flymyai/google-gemini-3-flash-preview";
  return runFlyMyAIModel(endpointId, messages, { max_tokens });
}

// extra: more request fields (web_search_options with the buyer's location for API engines).
export async function chat(model, messages, { ctx = {}, max_tokens = 1500, extra = null } = {}) {
  let r;
  if (fakeLlm) r = await fakeLlm(model, messages, extra);
  else {
    const cli = directOpenAIClient();
    if (cli) r = await cli.chat.completions.create({ model, messages, max_tokens, ...(extra || {}) });
    else r = await chatViaFlyMyAI(model, messages, { max_tokens, extra });
  }
  const credits = r.usage && typeof r.usage.cost === "number" ? r.usage.cost * 100 : 0;
  await spend(ctx, `llm:${model}`, credits);
  const msg = (r.choices && r.choices[0] && r.choices[0].message) || {};
  const cites = (msg.annotations || []).filter((a) => a.type === "url_citation").map((a) => a.url_citation && { url: a.url_citation.url, title: a.url_citation.title || "" }).filter((x) => x && x.url);
  // model: the model that really answered (the provider's own id), to see when an engine changes model.
  return { text: msg.content || "", citations: cites, credits, model: r.model || model };
}

export async function chatJson(messages, opts = {}) {
  const { text } = await chat(opts.model || FAST_MODEL, messages, opts);
  const m = String(text).match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!m) throw new Error("model did not return JSON");
  return JSON.parse(m[0]);
}

// ---------- Warehouse SQL hook (used by offline tests; live GSC/GA4 go through FlyMy.AI in warehouse.mjs) ----------
export async function wh(sql, params = {}) {
  if (fakeWh) return fakeWh(sql, params);
  throw new Error("Direct SQL warehouse is replaced by FlyMy.AI Search Console & GA4 MCP connectors (lib/warehouse.mjs).");
}

// Run fn over items with at most n in flight.
export async function lanes(items, n, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
}
