// Search Console + GA4 via FlyMy.AI MCP connectors (google-search-console & google-analytics).
// Free: no extra query credits beyond your connected Google accounts.
//   - AI referral traffic: GA4 sessions whose source is an AI assistant (chatgpt.com, gemini, …)
//   - AI landing pages: which pages AI sends people to, joined with pages AI cites
//   - Search Console: clicks vs impressions (AI Overviews push impressions up, clicks down),
//     and long question-style queries = real prompts to track
import { wh, hasFakeWh, flymyai } from "./tools.mjs";
import { cleanDomain } from "./analyze.mjs";

const ident = (s) => { if (!/^[a-z0-9_]+$/i.test(String(s || ""))) throw new Error(`bad schema name: ${s}`); return s; };
const cache = new Map();
async function cached(key, ms, fn) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

const isoDay = (offsetDays = 0) => {
  const d = new Date(Date.now() - offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
};

// AI assistants as GA4 sources. Order matters: first match wins.
export const AI_SOURCES = [
  { id: "chatgpt", name: "ChatGPT", re: /chatgpt|openai/i },
  { id: "gemini", name: "Gemini", re: /gemini|bard/i },
  { id: "copilot", name: "Copilot", re: /copilot|bing\.com\/chat/i },
  { id: "perplexity", name: "Perplexity", re: /perplexity/i },
  { id: "claude", name: "Claude", re: /claude/i },
  { id: "meta", name: "Meta AI", re: /meta\.ai/i },
  { id: "deepseek", name: "DeepSeek", re: /deepseek/i },
  { id: "grok", name: "Grok", re: /grok/i },
  { id: "you", name: "You.com", re: /(^|\.)you\.com/i },
];
const AI_TERMS = ["chatgpt", "openai", "gemini", "bard", "copilot", "perplexity", "claude", "meta.ai", "deepseek", "grok", "you.com"];
const aiOf = (src) => { const s = AI_SOURCES.find((x) => x.re.test(String(src || ""))); return s ? s.id : null; };
const AI_SQL = (col) => `multiSearchAnyCaseInsensitive(coalesce(${col}, ''), [${AI_TERMS.map((t) => `'${t}'`).join(",")}])`;
const QUESTION_RE = /^(how|what|which|who|why|when|where|is|are|can|does|do|should|best|top|vs|compare|alternatives?)\b/i;
const isQuestionQuery = (q) => {
  const s = String(q || "").trim().toLowerCase();
  return QUESTION_RE.test(s) || s.includes(" vs ") || s.split(/\s+/).length >= 6;
};

// Every Search Console site and GA4 property connected in FlyMy.AI (or fake warehouse in offline tests).
export async function sources() {
  return cached("sources", 10 * 60_000, async () => {
    if (hasFakeWh()) {
      const t = await wh(`SELECT database, name FROM system.tables WHERE name IN ('keyword_site_report_by_site', 'properties', 'traffic_acquisition_session_source_medium_report', 'landing_page_daily_session_source_medium')`);
      const gscDbs = [...new Set(t.filter((r) => r.name === "keyword_site_report_by_site").map((r) => r.database))];
      const ga4Dbs = [...new Set(t.filter((r) => r.name === "traffic_acquisition_session_source_medium_report").map((r) => r.database))]
        .filter((db) => t.some((r) => r.database === db && r.name === "properties"));
      const gsc = [], ga4 = [];
      for (const db of gscDbs) for (const r of await wh(`SELECT site, max(date) AS last FROM ${ident(db)}.keyword_site_report_by_site GROUP BY site`).catch(() => [])) gsc.push({ schema: db, site: r.site, last: r.last });
      for (const db of ga4Dbs) {
        const landing = t.some((r) => r.database === db && r.name === "landing_page_daily_session_source_medium");
        for (const r of await wh(`SELECT name, display_name FROM ${ident(db)}.properties`).catch(() => [])) ga4.push({ schema: db, property: r.name, name: r.display_name, landing });
      }
      return { gsc, ga4 };
    }

    const [gscRes, ga4Res] = await Promise.all([
      flymyai.executeTool("google-search-console", "search_console_list_sites", {}).catch(() => null),
      flymyai.executeTool("google-analytics", "analytics_list_property_summaries", { limit: 100 }).catch(() => null),
    ]);

    const gscSites = gscRes?.data?.sites || gscRes?.data?.siteEntry || [];
    const gsc = gscSites.map((s) => ({
      schema: "flymyai_gsc",
      site: s.site_url || s.siteUrl || s.site,
      last: isoDay(1),
    })).filter((x) => x.site);

    const ga4Props = ga4Res?.data?.property_summaries || ga4Res?.data?.properties || ga4Res?.data?.accountSummaries?.flatMap((a) => a.propertySummaries || []) || [];
    const ga4 = ga4Props.map((p) => ({
      schema: "flymyai_ga4",
      property: p.property || p.name || (p.property_id ? `properties/${p.property_id}` : ""),
      name: p.display_name || p.displayName || p.name || "",
      landing: true,
    })).filter((x) => x.property);

    return { gsc, ga4 };
  });
}

export async function detect(domain) {
  const d = cleanDomain(domain);
  const s = await sources().catch(() => ({ gsc: [], ga4: [] }));
  const g = s.gsc.find((x) => cleanDomain(String(x.site).replace(/^sc-domain:/, "")) === d) || s.gsc.find((x) => String(x.site).includes(d));
  const a = s.ga4.find((x) => String(x.name || "").toLowerCase() === d) || s.ga4.find((x) => String(x.name || "").toLowerCase().includes(d)) || s.ga4.find((x) => String(x.name || "").toLowerCase().includes(d.split(".")[0]));
  return { gsc_schema: g ? g.schema : null, gsc_site: g ? g.site : null, ga4_schema: a ? a.schema : null, ga4_property: a ? a.property : null };
}

const pathOf = (u) => { try { return new URL(u).pathname.replace(/\/$/, "") || "/"; } catch { return String(u || "").replace(/\/$/, "") || "/"; } };

function parseGaRows(data, dims, mets) {
  const rows = data?.rows || [];
  return rows.map((r) => {
    const out = {};
    const dv = r.dimensionValues || r.dimensions || [];
    const mv = r.metricValues || r.metrics || [];
    dims.forEach((k, i) => { out[k] = typeof dv[i] === "object" ? dv[i]?.value : dv[i] ?? r[k] ?? ""; });
    mets.forEach((k, i) => { out[k] = Number(typeof mv[i] === "object" ? mv[i]?.value : mv[i] ?? r[k] ?? 0) || 0; });
    return out;
  });
}

// GA4: sessions, key events and revenue from AI assistants, by day and by assistant; AI landing pages.
export async function aiTraffic(b, { days = 28 } = {}) {
  if (!b.ga4_property) return { connected: false };
  const n = Math.max(7, Math.min(Number(days) || 28, 365));
  return cached(`ga4:${b.id}:${b.ga4_property}:${n}`, 10 * 60_000, async () => {
    if (hasFakeWh()) {
      if (!b.ga4_schema) return { connected: false };
      const g = ident(b.ga4_schema);
      const P = { prop: b.ga4_property };
      const SRC = `concat(coalesce(session_source, ''), ' / ', coalesce(session_medium, ''))`;
      const [byDay, bySrc, totals, landing] = await Promise.all([
        wh(`SELECT toString(date) AS day, ${SRC} AS src, sum(sessions) AS s, sum(key_events) AS k
            FROM ${g}.traffic_acquisition_session_source_medium_report
            WHERE property = %(prop)s AND date > today() - ${n} AND ${AI_SQL("session_source")} GROUP BY day, src ORDER BY day`, P),
        wh(`SELECT if(date > today() - ${n}, 'cur', 'prev') AS period, ${SRC} AS src, sum(sessions) AS s, sum(engaged_sessions) AS e, sum(key_events) AS k, sum(total_revenue) AS rev
            FROM ${g}.traffic_acquisition_session_source_medium_report
            WHERE property = %(prop)s AND date > today() - ${n * 2} AND ${AI_SQL("session_source")} GROUP BY period, src`, P),
        wh(`SELECT if(date > today() - ${n}, 'cur', 'prev') AS period, sum(sessions) AS s, sum(key_events) AS k
            FROM ${g}.traffic_acquisition_session_source_medium_report
            WHERE property = %(prop)s AND date > today() - ${n * 2} GROUP BY period`, P),
        wh(`SELECT landing_page AS page, session_source_medium AS src, sum(sessions) AS s
            FROM ${g}.landing_page_daily_session_source_medium
            WHERE property = %(prop)s AND date > today() - ${n} AND ${AI_SQL("session_source_medium")} GROUP BY page, src ORDER BY s DESC LIMIT 2000`, P).catch(() => []),
      ]);
      const all = Object.fromEntries(totals.map((r) => [r.period, { sessions: Number(r.s || 0), keyEvents: Number(r.k || 0) }]));
      const per = {};
      const empty = () => ({ sessions: 0, engaged: 0, keyEvents: 0, revenue: 0, prevSessions: 0, prevKeyEvents: 0 });
      for (const r of bySrc) {
        const id = aiOf(r.src); if (!id) continue;
        const x = per[id] || (per[id] = empty());
        if (r.period === "cur") { x.sessions += Number(r.s || 0); x.engaged += Number(r.e || 0); x.keyEvents += Number(r.k || 0); x.revenue += Number(r.rev || 0); }
        else { x.prevSessions += Number(r.s || 0); x.prevKeyEvents += Number(r.k || 0); }
      }
      const assistants = AI_SOURCES.filter((s) => per[s.id]).map((s) => ({ id: s.id, name: s.name, ...per[s.id] })).sort((x, y) => y.sessions - x.sessions);
      const dayMap = {};
      for (const r of byDay) { const id = aiOf(r.src); if (!id) continue; const d = dayMap[r.day] || (dayMap[r.day] = { day: r.day, sessions: 0, keyEvents: 0, by: {} }); d.sessions += Number(r.s || 0); d.keyEvents += Number(r.k || 0); d.by[id] = (d.by[id] || 0) + Number(r.s || 0); }
      const pages = {};
      for (const r of landing) { const id = aiOf(r.src); if (!id) continue; const p = pathOf(r.page || "/"); const x = pages[p] || (pages[p] = { path: p, sessions: 0, by: {} }); x.sessions += Number(r.s || 0); x.by[id] = (x.by[id] || 0) + Number(r.s || 0); }
      const sum = (k) => assistants.reduce((s, a) => s + a[k], 0);
      return {
        connected: true, property: b.ga4_property, days: n,
        totals: { sessions: sum("sessions"), prevSessions: sum("prevSessions"), keyEvents: sum("keyEvents"), prevKeyEvents: sum("prevKeyEvents"), revenue: sum("revenue"), engaged: sum("engaged"),
          siteSessions: (all.cur || {}).sessions || 0, share: (all.cur || {}).sessions ? Math.round((sum("sessions") / all.cur.sessions) * 1000) / 10 : 0 },
        assistants,
        daily: Object.values(dayMap).sort((x, y) => x.day.localeCompare(y.day)),
        landing: Object.values(pages).sort((x, y) => y.sessions - x.sessions).slice(0, 300),
      };
    }

    // Live FlyMy.AI GA4 connector
    const property_id = String(b.ga4_property).replace(/^properties\//, "");
    const curStart = isoDay(n), curEnd = isoDay(0);
    const prevStart = isoDay(n * 2), prevEnd = isoDay(n + 1);
    const runGa = (start_date, end_date, dimensions, metrics, limit = 5000) =>
      flymyai.executeTool("google-analytics", "analytics_run_report", {
        property_id, start_date, end_date, dimensions, metrics, limit,
      }).then((r) => parseGaRows(r.data, dimensions, metrics)).catch(() => []);

    const [curRows, prevRows, landRows] = await Promise.all([
      runGa(curStart, curEnd, ["date", "sessionSourceMedium"], ["sessions", "engagedSessions", "keyEvents", "totalRevenue"]),
      runGa(prevStart, prevEnd, ["sessionSourceMedium"], ["sessions", "keyEvents"]),
      runGa(curStart, curEnd, ["landingPage", "sessionSourceMedium"], ["sessions"], 2000),
    ]);

    let siteSessions = 0;
    const per = {};
    const dayMap = {};
    const empty = () => ({ sessions: 0, engaged: 0, keyEvents: 0, revenue: 0, prevSessions: 0, prevKeyEvents: 0 });

    for (const r of curRows) {
      siteSessions += r.sessions;
      const id = aiOf(r.sessionSourceMedium);
      if (!id) continue;
      const x = per[id] || (per[id] = empty());
      x.sessions += r.sessions; x.engaged += r.engagedSessions; x.keyEvents += r.keyEvents; x.revenue += r.totalRevenue;
      const day = String(r.date).length === 8 ? `${r.date.slice(0, 4)}-${r.date.slice(4, 6)}-${r.date.slice(6, 8)}` : r.date;
      const d = dayMap[day] || (dayMap[day] = { day, sessions: 0, keyEvents: 0, by: {} });
      d.sessions += r.sessions; d.keyEvents += r.keyEvents; d.by[id] = (d.by[id] || 0) + r.sessions;
    }
    for (const r of prevRows) {
      const id = aiOf(r.sessionSourceMedium);
      if (!id) continue;
      const x = per[id] || (per[id] = empty());
      x.prevSessions += r.sessions; x.prevKeyEvents += r.keyEvents;
    }
    const pages = {};
    for (const r of landRows) {
      const id = aiOf(r.sessionSourceMedium);
      if (!id) continue;
      const p = pathOf(r.landingPage || "/");
      const x = pages[p] || (pages[p] = { path: p, sessions: 0, by: {} });
      x.sessions += r.sessions; x.by[id] = (x.by[id] || 0) + r.sessions;
    }
    const assistants = AI_SOURCES.filter((s) => per[s.id]).map((s) => ({ id: s.id, name: s.name, ...per[s.id] })).sort((x, y) => y.sessions - x.sessions);
    const sum = (k) => assistants.reduce((s, a) => s + a[k], 0);
    return {
      connected: true, property: b.ga4_property, days: n,
      totals: {
        sessions: sum("sessions"), prevSessions: sum("prevSessions"),
        keyEvents: sum("keyEvents"), prevKeyEvents: sum("prevKeyEvents"),
        revenue: sum("revenue"), engaged: sum("engaged"),
        siteSessions, share: siteSessions ? Math.round((sum("sessions") / siteSessions) * 1000) / 10 : 0,
      },
      assistants,
      daily: Object.values(dayMap).sort((x, y) => x.day.localeCompare(y.day)),
      landing: Object.values(pages).sort((x, y) => y.sessions - x.sessions).slice(0, 300),
    };
  });
}

// Search Console: clicks/impressions trend, and long question-style queries (prompt candidates).
const QUESTION = `(match(lower(query), '^(how|what|which|who|why|when|where|is|are|can|does|do|should|best|top|vs|compare|alternatives?)\\\\b') OR position(lower(query), ' vs ') > 0 OR length(splitByChar(' ', query)) >= 6)`;
export async function searchConsole(b, { days = 28 } = {}) {
  if (!b.gsc_site) return { connected: false };
  const n = Math.max(7, Math.min(Number(days) || 28, 365));
  return cached(`gsc:${b.id}:${b.gsc_site}:${n}`, 10 * 60_000, async () => {
    if (hasFakeWh()) {
      if (!b.gsc_schema) return { connected: false };
      const db = ident(b.gsc_schema);
      const P = { site: b.gsc_site };
      const W = `site = %(site)s AND search_type = 'web'`;
      const site = (sql) => wh(sql.replaceAll("$T", `${db}.site_report_by_site`), P).catch(() => wh(sql.replaceAll("$T", `${db}.keyword_site_report_by_site`), P));
      const [totals, daily, questions, pages] = await Promise.all([
        site(`SELECT if(date > today() - ${n}, 'cur', 'prev') AS period, sum(clicks) AS clk, sum(impressions) AS impr
            FROM $T WHERE ${W} AND date > today() - ${n * 2} GROUP BY period`),
        site(`SELECT toString(date) AS day, sum(clicks) AS clk, sum(impressions) AS impr
            FROM $T WHERE ${W} AND date > today() - ${Math.max(n, 90)} GROUP BY date ORDER BY date`),
        wh(`SELECT query, sum(clicks) AS clk, sum(impressions) AS impr, round(sum(position * impressions) / nullIf(sum(impressions), 0), 1) AS pos
            FROM ${db}.keyword_site_report_by_site WHERE ${W} AND date > today() - ${n} AND ${QUESTION}
            GROUP BY query HAVING impr >= 5 ORDER BY impr DESC LIMIT 300`, P),
        wh(`SELECT page, sum(clicks) AS clk, sum(impressions) AS impr FROM ${db}.site_report_by_page WHERE ${W} AND date > today() - ${n} GROUP BY page ORDER BY impr DESC LIMIT 2000`, P)
          .catch(() => wh(`SELECT page, sum(clicks) AS clk, sum(impressions) AS impr FROM ${db}.keyword_page_report WHERE ${W} AND date > today() - ${n} GROUP BY page ORDER BY impr DESC LIMIT 2000`, P))
          .catch(() => []),
      ]);
      const t = Object.fromEntries(totals.map((r) => [r.period, { clicks: Number(r.clk || 0), impressions: Number(r.impr || 0) }]));
      const ctr = (x) => (x && x.impressions ? Math.round((x.clicks / x.impressions) * 10000) / 100 : null);
      return {
        connected: true, site: b.gsc_site, days: n,
        totals: { cur: { ...(t.cur || { clicks: 0, impressions: 0 }), ctr: ctr(t.cur) }, prev: { ...(t.prev || { clicks: 0, impressions: 0 }), ctr: ctr(t.prev) } },
        daily: daily.map((r) => ({ day: r.day, clicks: Number(r.clk), impressions: Number(r.impr) })),
        questions: questions.map((r) => ({ query: r.query, clicks: Number(r.clk), impressions: Number(r.impr), position: r.pos != null ? Number(r.pos) : null })),
        pages: pages.map((r) => ({ path: pathOf(r.page), clicks: Number(r.clk), impressions: Number(r.impr) })),
      };
    }

    // Live FlyMy.AI Google Search Console connector
    const queryGsc = (start_date, end_date, dimensions, row_limit = 2000) =>
      flymyai.executeTool("google-search-console", "search_console_search_analytics_query", {
        site_url: b.gsc_site, start_date, end_date, dimensions, row_limit, search_type: "web",
      }).then((r) => r.data?.rows || []).catch(() => []);

    const [dailyRows, prevDailyRows, queryRows, pageRows] = await Promise.all([
      queryGsc(isoDay(Math.max(n, 90)), isoDay(1), ["date"], 500),
      queryGsc(isoDay(n * 2), isoDay(n + 1), ["date"], 500),
      queryGsc(isoDay(n), isoDay(1), ["query"], 2000),
      queryGsc(isoDay(n), isoDay(1), ["page"], 2000),
    ]);

    const curCut = isoDay(n);
    const curTotals = { clicks: 0, impressions: 0 };
    const prevTotals = { clicks: 0, impressions: 0 };
    const daily = dailyRows.map((r) => {
      const day = r.keys?.[0] || r.date || "";
      const clicks = Number(r.clicks || 0), impressions = Number(r.impressions || 0);
      if (day >= curCut) { curTotals.clicks += clicks; curTotals.impressions += impressions; }
      return { day, clicks, impressions };
    }).sort((a, b) => a.day.localeCompare(b.day));
    for (const r of prevDailyRows) {
      prevTotals.clicks += Number(r.clicks || 0);
      prevTotals.impressions += Number(r.impressions || 0);
    }
    const questions = queryRows
      .map((r) => ({
        query: r.keys?.[0] || r.query || "",
        clicks: Number(r.clicks || 0),
        impressions: Number(r.impressions || 0),
        position: r.position != null ? Math.round(Number(r.position) * 10) / 10 : null,
      }))
      .filter((r) => r.query && r.impressions >= 5 && isQuestionQuery(r.query))
      .sort((a, b) => b.impressions - a.impressions)
      .slice(0, 300);
    const pages = pageRows
      .map((r) => ({ path: pathOf(r.keys?.[0] || r.page || "/"), clicks: Number(r.clicks || 0), impressions: Number(r.impressions || 0) }))
      .sort((a, b) => b.impressions - a.impressions)
      .slice(0, 2000);
    const ctr = (x) => (x && x.impressions ? Math.round((x.clicks / x.impressions) * 10000) / 100 : null);
    return {
      connected: true, site: b.gsc_site, days: n,
      totals: { cur: { ...curTotals, ctr: ctr(curTotals) }, prev: { ...prevTotals, ctr: ctr(prevTotals) } },
      daily, questions, pages,
    };
  });
}

// The brand's pages, joined three ways on the URL path: times cited in AI answers (AI engines),
// AI-assistant sessions (GA4) and Google clicks / impressions (Search Console).
export function joinPages(citedUrls, traffic, gsc = null) {
  const land = new Map(((traffic && traffic.landing) || []).map((p) => [p.path, p]));
  const sc = new Map();
  for (const p of (gsc && gsc.pages) || []) { const x = sc.get(p.path) || { clicks: 0, impressions: 0 }; x.clicks += p.clicks; x.impressions += p.impressions; sc.set(p.path, x); }
  const out = new Map();
  const row = (p, url) => out.get(p) || { path: p, url, cited: 0, engines: new Set(), aiSessions: 0, by: {}, googleClicks: 0, googleImpressions: 0 };
  for (const u of citedUrls) {
    const p = pathOf(u.url);
    const x = row(p, u.url);
    x.cited += u.answers; for (const e of u.engines) x.engines.add(e);
    out.set(p, x);
  }
  for (const [p, l] of land) { const x = row(p, null); x.aiSessions = l.sessions; x.by = l.by; out.set(p, x); }
  // Search Console only adds numbers to pages AI cites or AI sends visits to (not every page of the site).
  for (const x of out.values()) { const g = sc.get(x.path); if (g) { x.googleClicks = g.clicks; x.googleImpressions = g.impressions; } }
  return [...out.values()].map((x) => ({ ...x, engines: [...x.engines] })).sort((a, b) => (b.aiSessions + b.cited * 5) - (a.aiSessions + a.cited * 5));
}
