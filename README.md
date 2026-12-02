# AI Search (GEO / AEO) — Powered by FlyMy.AI

An open-source, self-hostable **AI Search (Generative Engine Optimization / Answer Engine Optimization)** platform and coding-agent skill powered end-to-end by **[FlyMy.AI](https://flymy.ai)**.

Most AI-search trackers stop at charts. **AI Search** runs the entire loop in one Node.js app (UI + JSON API + MCP server + job worker):

1. **Discover** what buyers actually ask — from DataForSEO keyword research ("best X for Y" with search volume), Google Search Console question queries, Reddit/YouTube threads, and pasted sales calls or support tickets.
2. **Measure** visibility, share of voice, position, recommendations, first-pick rate, sentiment, citations, and fact-check accuracy across **ChatGPT, Google AI Overview, Google AI Mode, Gemini, Copilot, Perplexity, Claude**, plus API-vs-app comparisons and coding-agent engines.
3. **Audit** your site for AI crawlers (`robots.txt` per bot, CDN blocks, no-JS rendering, `/llms.txt`, `/pricing`, sitemaps, dead cited URLs, and server bot logs) and join **Google Search Console** + **GA4** AI referral traffic.
4. **Fix & Publish** — ranks every gap into an **Action Plan (impact 0–100)**, drafts pages/comparisons/fixes, publishes pages and interactive result dashboards directly as **[FlyMy.AI Artifacts](https://app.flymy.ai)** (`create_artifact`), and rechecks before/after impact.

---

## What is FlyMy.AI — and Why We Used It

**[FlyMy.AI](https://flymy.ai)** is a headless AI cloud and unified **Streamable HTTP MCP gateway** (`https://mcp-agents.flymy.ai/mcp`) that gives agents and apps a single OAuth connection and single wallet to run:

- **1,500+ production tools** (DataForSEO AI Scraper & Labs, Firecrawl, Perplexity, Google Search Console, Google Analytics 4, Apollo, Emailable, YouTube, and more)
- **Built-in cloud LLMs** via `run_model` (e.g. `flymyai/google-gemini-3-flash-preview`) with no per-provider API keys required
- **Disposable gVisor sandboxes** (`sandbox:execute_code`) for running coding-agent documentation/SDK tests
- **FlyMy.AI Artifacts & Files** (`create_artifact`, `publish_artifact_version`, `files:write_file`) for publishing shareable web pages, reports, and interactive dashboards in one call

### Why FlyMy.AI Instead of a Custom Multi-Vendor Stack?

Building an AI-search platform normally requires stitching together 8–10 separate vendor accounts, billing dashboards, SDKs, auth flows, a data warehouse, and a static-page host. Using **FlyMy.AI** collapses that entire infrastructure layer into **one zero-dependency Node.js client** ([`app/lib/flymyai.mjs`](app/lib/flymyai.mjs)):

| Layer | Traditional Stack | With FlyMy.AI MCP |
|---|---|---|
| **AI Search Engines** | Separate scrapers + API keys per model | `dataforseo` AI LLM Scraper & SERP + `perplexity` via one MCP endpoint |
| **Keyword & Backlink Data** | Separate DataForSEO account & auth | `dataforseo_labs_*` & `dataforseo_backlinks_summary` |
| **LLM Analysis & Drafting** | Separate Anthropic/OpenAI/OpenRouter keys | Native `run_model` (`flymyai/google-gemini-3-flash-preview`) billed from one wallet |
| **Search Console & GA4** | ETL pipelines + ClickHouse warehouse | Live `google-search-console` & `google-analytics` MCP connectors (free) |
| **Web Scraping & Outreach** | Serper + ScrapeCreators + Apollo + Verifier | `firecrawl`, `apollo`, `emailable`, `youtube_public` (+ free direct HTTP fallback) |
| **Page & Report Hosting** | External CMS / static buckets | **FlyMy.AI Artifacts** (`create_artifact` → `https://app.flymy.ai/artifacts/<id>`) |
| **Coding-Agent Sandboxes** | Separate Modal / E2B cluster | `sandbox:execute_code` |

---

## How It Works

```mermaid
flowchart LR
    U["User / Coding Agent"] --> APP["AI Search Server (Node.js)\nUI · JSON API · /mcp · Worker"]
    APP --> DB[("Postgres / PGlite\nbrands · prompts · answers · tasks")]
    APP --> FMA["FlyMy.AI MCP Gateway\nhttps://mcp-agents.flymy.ai/mcp"]
    FMA --> ENG["AI Engines & SEO\nDataForSEO · Perplexity · Firecrawl"]
    FMA --> LLM["Native LLMs\nrun_model (Gemini 3 Flash)"]
    FMA --> ANALYTICS["Analytics (Free)\nGoogle Search Console · GA4"]
    FMA --> ART["FlyMy.AI Artifacts\ncreate_artifact (Hosted Pages & Reports)"]
```

1. **Authentication** — [`app/lib/flymyai.mjs`](app/lib/flymyai.mjs) connects to `https://mcp-agents.flymy.ai/mcp` using `FLYMYAI_TOKEN` or persistent OAuth credentials (`~/.gemini/skills/flymyai/tokens.json` with automatic refresh). Large tool responses stored behind FlyMy.AI `memory_key` are automatically hydrated via `read_tool_response`.
2. **Tool Routing & Caching** — [`app/lib/tools.mjs`](app/lib/tools.mjs) routes all engine queries, keyword research, scraping, enrichment, and LLM calls through FlyMy.AI, caches deterministic lookups in Postgres/PGlite (`lookups`), and tracks spend per brand and job in `credit_log`.
3. **Analytics Join** — [`app/lib/warehouse.mjs`](app/lib/warehouse.mjs) queries your connected FlyMy.AI Google Search Console and GA4 properties directly and joins **times cited in AI answers × AI referral sessions × Google clicks & impressions** by URL path.
4. **Publishing via FlyMy.AI Artifacts** — [`app/lib/publish.mjs`](app/lib/publish.mjs) (`publishTask`) and [`app/publish-report.mjs`](app/publish-report.mjs) build clean HTML pages and interactive result dashboards and publish them exclusively via **FlyMy.AI Artifacts** (`create_artifact` / `publish_artifact_version`).

---

## Quick Start

### Prerequisites
- **Node.js 22+**
- A **[FlyMy.AI](https://flymy.ai)** account with `FLYMYAI_TOKEN` set in your environment (or OAuth tokens in `~/.gemini/skills/flymyai/tokens.json`)

### 1. Install, Build UI & Verify
```bash
cd app
npm install
node build-ui.mjs
npm test          # offline test suite (uses embedded PGlite + fixtures)
node smoke.mjs    # read-only live FlyMy.AI connectivity check (free)
```

### 2. Start the Web Dashboard & MCP Server
```bash
cd app
npm start
# Serves UI, JSON API, and /mcp on http://localhost:3000
# Uses embedded PGlite (./.data/pglite) by default, or set DATABASE_URL for Postgres
```

### 3. Run via CLI
```bash
cd app

# Set up a brand (reads homepage, writes facts, researches keywords, connects GSC/GA4)
node cli.mjs add example.com "Example" \
  --competitors "Rival A, rivala.com; Rival B, rivalb.com"

# Check estimated cost before running
node cli.mjs estimate 1

# Run visibility check across AI engines
node cli.mjs run 1

# Free site + AI crawler audit & ranked action plan
node cli.mjs site 1
node cli.mjs plan 1

# Publish an interactive results dashboard to FlyMy.AI Artifacts
node publish-report.mjs 1
```

### 4. Connect a Coding Agent over MCP
Generate a bearer token and register the server with Claude Code or any MCP client:
```bash
node cli.mjs token "My Agent"
claude mcp add --transport http ai-search http://localhost:3000/mcp \
  --header "Authorization: Bearer <aiv_...>"
```

Exposes **34 MCP tools** (`list_brands`, `create_brand`, `overview`, `prompts`, `answers`, `keyword_research`, `estimate_run`, `run_prompts`, `citations`, `sentiment`, `opportunities`, `ai_traffic`, `action_plan`, `draft_fix`, `publish_fix`, `site_report`, `start_job`, `get_job`, `credits`, and more).

---

## Repository Layout

```text
SKILL.md                   Agent skill instructions & cost/safety rules
scripts/deploy.sh          Build, test, and stage script
app/
  server.mjs               Web UI, JSON API, /mcp server, and background job worker
  cli.mjs                  Terminal CLI for all jobs and reports
  publish-report.mjs       Publish a brand's interactive results dashboard as a FlyMy.AI Artifact
  cron.mjs                 Daily scheduled run & watch entrypoint
  lib/flymyai.mjs          Native Node.js FlyMy.AI Streamable HTTP MCP client (OAuth + memory_key hydration)
  lib/tools.mjs            FlyMy.AI tool router (DataForSEO, Firecrawl, Perplexity, run_model, Apollo, Emailable)
  lib/warehouse.mjs        Live Google Search Console & GA4 via FlyMy.AI MCP
  lib/engines.mjs          AI engine runner & response normalization
  lib/analyze.mjs          Brand/competitor matching, sentiment, recommendations, fact-check
  lib/keywords.mjs         DataForSEO Labs "best X for Y" keyword research
  lib/site.mjs             robots.txt, AI bot checks, no-JS text, llms.txt, pricing, sitemap, dead URLs
  lib/plan.mjs             Ranked Action Plan (impact 0-100), fix drafting, ship & recheck
  lib/publish.mjs          FlyMy.AI Artifacts publishing (create_artifact), Instantly outreach, webhook, GitHub PR
  lib/sandbox.mjs          FlyMy.AI gVisor sandboxes for coding-agent SDK install tests
  lib/storage.mjs          FlyMy.AI Files storage (files:write_file) with local fallback
  lib/mcp.mjs              34-tool MCP server with bearer token auth
  ui/                      Dashboard source (rebuild with `node build-ui.mjs`)
  test.mjs                 Offline integration test suite
  smoke.mjs                Live read-only smoke check
  AGENTS.md                Full technical reference for agents
```

---

## Configuration

See [`app/env.example`](app/env.example) for all environment variables:
- `FLYMYAI_TOKEN` or `FLYMYAI_TOKENS_PATH` — FlyMy.AI MCP authentication (defaults to `~/.gemini/skills/flymyai/tokens.json`)
- `DATABASE_URL` — Optional Postgres URL (defaults to embedded PGlite in `./.data/pglite`)
- `PORT` — Server port (default `3000`)
- Optional integrations: `GITHUB_TOKEN` (PR publishing), `INSTANTLY_API_KEY` (outreach), `CURSOR_API_KEY` (Cursor agent tests), `AIV_WEBHOOK_SECRET` (signed webhooks), `OPENROUTER_API_KEY` (optional direct LLM override)
