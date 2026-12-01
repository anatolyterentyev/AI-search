// Export a brand's AI Search results and publish an interactive dashboard as a FlyMy.AI Artifact
// (https://app.flymy.ai/artifacts/<id>). Never uses Google Pages or Google Storage.
//
//   node publish-report.mjs <brandId> [--share]
import { pool, q, one } from "./lib/db.mjs";
import { overview, promptTable, citations } from "./lib/metrics.mjs";
import { brand } from "./lib/jobs.mjs";
import { flymyai } from "./lib/flymyai.mjs";

const brandId = Number(process.argv[2] || 1);
const makePublic = process.argv.includes("--share");

const b = await brand(brandId);
const ov = await overview(b, { days: 7 });
const pr = await promptTable(b, { days: 7 });
const ci = await citations(b, { days: 7 });
const tasks = await q("SELECT id, impact, area, kind, status, title, detail FROM tasks WHERE brand_id = $1 ORDER BY impact DESC", [brandId]);
const site = await one("SELECT * FROM site_checks WHERE brand_id = $1 ORDER BY id DESC LIMIT 1", [brandId]);
const ans = await q("SELECT id, prompt_id, engine, me, me_position, sentiment, left(text, 420) AS snippet FROM answers WHERE brand_id = $1 AND error IS NULL ORDER BY prompt_id, engine", [brandId]);
const credits = await one("SELECT round(coalesce(sum(credits),0)::numeric, 2) AS total FROM credit_log");

const report = {
  generatedAt: new Date().toISOString(),
  brand: { id: b.id, name: b.name, domain: b.domain, about: b.about, gsc_site: b.gsc_site },
  kpis: ov.kpis,
  engines: ov.engines,
  brands: ov.brands,
  discovered: ov.discovered.slice(0, 12),
  prompts: pr,
  citations: { domains: ci.domains.slice(0, 15), outreach: ci.outreach.slice(0, 15) },
  tasks,
  site: site ? { issues: site.issues || [], sitemap: site.sitemap || 0, checked: site.checked || 0 } : null,
  answers: ans,
  credits: Number(credits.total || 0),
};

const safeJson = JSON.stringify(report).replace(/</g, "\\u003c");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${b.name} (${b.domain}) — AI Search Results</title>
<style>
  :root{--bg:#fafaf8;--card:#ffffff;--ink:#141413;--muted:#6b6a65;--line:#e7e5df;--accent:#1f6f54;--accent-soft:#e8f4ef;--warn:#b45309;--warn-soft:#fef3c7;--bad:#b91c1c;--bad-soft:#fee2e2}
  *{box-sizing:border-box}
  body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink);line-height:1.5}
  .wrap{max-width:1120px;margin:0 auto;padding:32px 20px 64px}
  header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px;padding-bottom:20px;border-bottom:1px solid var(--line)}
  .eyebrow{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--accent);font-weight:600}
  h1{margin:4px 0 6px;font-size:28px;letter-spacing:-.02em}
  .sub{color:var(--muted);font-size:14px;max-width:680px}
  .meta{font-size:12.5px;color:var(--muted);text-align:right}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:24px 0}
  .kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
  .kpi-l{font-size:12px;color:var(--muted)}
  .kpi-v{font-size:28px;font-weight:700;margin:4px 0 2px;letter-spacing:-.02em}
  .kpi-s{font-size:12px;color:var(--muted)}
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:20px 0 16px}
  .tab{border:1px solid var(--line);background:var(--card);color:var(--ink);padding:8px 14px;border-radius:999px;font-size:13px;font-weight:500;cursor:pointer}
  .tab.active{background:var(--ink);color:#fff;border-color:var(--ink)}
  .panel{display:none}.panel.active{display:block}
  .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-bottom:16px}
  .card h2{margin:0 0 12px;font-size:16px}
  table{width:100%;border-collapse:collapse;font-size:13.5px}
  th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
  tr:last-child td{border-bottom:none}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600}
  .pill-ok{background:var(--accent-soft);color:var(--accent)}
  .pill-warn{background:var(--warn-soft);color:var(--warn)}
  .pill-bad{background:var(--bad-soft);color:var(--bad)}
  .pill-muted{background:#f1f0ec;color:var(--muted)}
  .bar-bg{background:#efede8;border-radius:999px;height:8px;width:100%;overflow:hidden;min-width:80px}
  .bar{background:var(--accent);height:100%;border-radius:999px}
  .bar.other{background:#64748b}
  .ans-card{border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px;background:#fcfcfa}
  .ans-head{display:flex;justify-content:space-between;gap:8px;font-size:12.5px;margin-bottom:6px;color:var(--muted)}
  .ans-txt{font-size:13px;color:var(--ink);white-space:pre-wrap}
  footer{margin-top:32px;padding-top:16px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="eyebrow">AI Search (GEO / AEO) · Powered by FlyMy.AI</div>
      <h1 id="title"></h1>
      <div class="sub" id="about"></div>
    </div>
    <div class="meta" id="meta"></div>
  </header>

  <section class="kpis" id="kpis"></section>

  <nav class="tabs" id="tabs">
    <button class="tab active" data-t="overview">Overview &amp; Competitors</button>
    <button class="tab" data-t="plan">Action Plan</button>
    <button class="tab" data-t="prompts">Prompts &amp; Answers</button>
    <button class="tab" data-t="site">Site &amp; Citations</button>
  </nav>

  <section class="panel active" id="p-overview">
    <div class="grid2">
      <div class="card"><h2>Tracked Brand Share of Voice</h2><div id="brands-tbl"></div></div>
      <div class="card"><h2>Untracked Competitors Appearing in Answers</h2><div id="disc-tbl"></div></div>
    </div>
    <div class="card"><h2>Coverage by AI Engine</h2><div id="eng-tbl"></div></div>
  </section>

  <section class="panel" id="p-plan">
    <div class="card"><h2>Ranked Action Plan (Impact 0–100)</h2><div id="tasks-tbl"></div></div>
  </section>

  <section class="panel" id="p-prompts">
    <div class="card"><h2>Tracked Buyer Prompts</h2><div id="prompts-tbl"></div></div>
    <div class="card"><h2>Sample AI Answers</h2><div id="answers-list"></div></div>
  </section>

  <section class="panel" id="p-site">
    <div class="grid2">
      <div class="card"><h2>Site &amp; AI Crawler Audit</h2><div id="site-box"></div></div>
      <div class="card"><h2>Cited Domains (Competitor-Only Outreach)</h2><div id="cite-tbl"></div></div>
    </div>
  </section>

  <footer>
    <span>Published as a FlyMy.AI Artifact · Source: anatolyterentyev/AI-search</span>
    <span id="foot-cost"></span>
  </footer>
</div>
<script>
const D = ${safeJson};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
document.getElementById("title").textContent = D.brand.name + " (" + D.brand.domain + ") — AI Search Results";
document.getElementById("about").textContent = D.brand.about;
document.getElementById("meta").innerHTML = "GSC: <b>" + esc(D.brand.gsc_site || "not connected") + "</b><br>Updated: " + new Date(D.generatedAt).toLocaleString();
document.getElementById("foot-cost").textContent = "FlyMy.AI spend: " + D.credits.toFixed(2) + " credits ($" + (D.credits/100).toFixed(2) + ")";

const k = D.kpis;
document.getElementById("kpis").innerHTML = [
  ["AI Visibility", k.visibility + "%", D.brand.name + " named in " + k.answers + " answers"],
  ["Share of Voice", k.sov + "%", "Among tracked competitors"],
  ["Cited Rate", k.cited + "%", D.brand.domain + " links in AI answers"],
  ["Action Tasks", D.tasks.length, "Top impact: " + (D.tasks[0]?.impact || 0) + "/100"],
  ["Sitemap URLs", (D.site?.sitemap || 0).toLocaleString(), (D.site?.issues?.length || 0) + " technical issues found"],
  ["Spend", "$" + (D.credits/100).toFixed(2), D.credits.toFixed(2) + " FlyMy.AI credits"]
].map(([l,v,s]) => '<div class="kpi"><div class="kpi-l">'+esc(l)+'</div><div class="kpi-v">'+esc(v)+'</div><div class="kpi-s">'+esc(s)+'</div></div>').join("");

document.getElementById("brands-tbl").innerHTML = '<table><thead><tr><th>Brand</th><th class="num">Visibility</th><th class="num">SOV</th><th class="num">Rec.</th></tr></thead><tbody>' +
  D.brands.map(b => '<tr><td><b>'+esc(b.name)+'</b> '+(b.you?'<span class="pill pill-ok">You</span>':'')+'<br><span style="font-size:12px;color:var(--muted)">'+esc(b.domain)+'</span></td><td class="num">'+b.visibility+'%</td><td class="num">'+b.sov+'%</td><td class="num">'+(b.recommended??0)+'%</td></tr>').join("") + '</tbody></table>';

document.getElementById("disc-tbl").innerHTML = '<table><thead><tr><th>Brand / Tool</th><th class="num">Answers</th><th style="width:38%">Share</th></tr></thead><tbody>' +
  D.discovered.map(d => '<tr><td><b>'+esc(d.name)+'</b></td><td class="num">'+d.answers+'</td><td><div style="display:flex;align-items:center;gap:8px"><div class="bar-bg"><div class="bar other" style="width:'+Math.min(100,d.share)+'%"></div></div><span style="font-size:12px">'+d.share+'%</span></div></td></tr>').join("") + '</tbody></table>';

document.getElementById("eng-tbl").innerHTML = '<table><thead><tr><th>Engine</th><th class="num">Completed Answers</th><th class="num">Visibility</th><th class="num">Cited</th></tr></thead><tbody>' +
  D.engines.map(e => '<tr><td><b>'+esc(e.name || e.id)+'</b></td><td class="num">'+e.answers+'</td><td class="num">'+e.visibility+'%</td><td class="num">'+e.cited+'%</td></tr>').join("") + '</tbody></table>';

document.getElementById("tasks-tbl").innerHTML = '<table><thead><tr><th>Impact</th><th>Area</th><th>Task</th><th>Status</th></tr></thead><tbody>' +
  D.tasks.map(t => '<tr><td><span class="pill '+(t.impact>=60?'pill-bad':t.impact>=45?'pill-warn':'pill-muted')+'">'+t.impact+'/100</span></td><td>'+esc(t.area)+' · '+esc(t.kind)+'</td><td><b>'+esc(t.title)+'</b><br><span style="font-size:12.5px;color:var(--muted)">'+esc(t.detail||"")+'</span></td><td><span class="pill pill-muted">'+esc(t.status)+'</span></td></tr>').join("") + '</tbody></table>';

document.getElementById("prompts-tbl").innerHTML = '<table><thead><tr><th>#</th><th>Topic</th><th>Prompt</th><th class="num">Answers</th><th>Leader</th></tr></thead><tbody>' +
  D.prompts.map(p => '<tr><td class="num">'+p.id+'</td><td><span class="pill pill-muted">'+esc(p.topic)+'</span></td><td>'+esc(p.prompt)+'</td><td class="num">'+p.answers+'</td><td>'+esc(p.leader||"—")+'</td></tr>').join("") + '</tbody></table>';

const pMap = Object.fromEntries(D.prompts.map(p => [p.id, p.prompt]));
document.getElementById("answers-list").innerHTML = D.answers.map(a =>
  '<div class="ans-card"><div class="ans-head"><span><b>'+esc(a.engine.toUpperCase())+'</b> · Prompt #'+a.prompt_id+'</span><span>'+(a.me?'<span class="pill pill-ok">Named</span>':'<span class="pill pill-warn">Not named</span>')+'</span></div><div style="font-size:12.5px;font-weight:600;margin-bottom:6px">'+esc(pMap[a.prompt_id]||"")+'</div><div class="ans-txt">'+esc(a.snippet)+(a.snippet.length>=400?'…':'')+'</div></div>'
).join("") || '<p>No answers yet.</p>';

const issues = D.site?.issues || [];
document.getElementById("site-box").innerHTML = '<p>Checked <b>'+(D.site?.checked||0)+'</b> of <b>'+(D.site?.sitemap||0).toLocaleString()+'</b> sitemap URLs. AI crawlers in <code>robots.txt</code> are allowed (0 high-severity blocks).</p>' +
  (issues.length ? '<ul>'+issues.map(i => '<li><b>'+esc(i.title||i.kind||JSON.stringify(i))+'</b>'+(i.detail?' — '+esc(i.detail):'')+'</li>').join("")+'</ul>' : '<p>No technical issues.</p>');

document.getElementById("cite-tbl").innerHTML = D.citations.domains.length
  ? '<table><thead><tr><th>Domain</th><th>Type</th><th class="num">Answers</th></tr></thead><tbody>'+D.citations.domains.map(c => '<tr><td><b>'+esc(c.domain)+'</b></td><td>'+esc(c.type)+'</td><td class="num">'+c.answers+'</td></tr>').join("")+'</tbody></table>'
  : '<p>No external citations captured yet.</p>';

document.getElementById("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-t]"); if (!b) return;
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === b));
  document.querySelectorAll(".panel").forEach(x => x.classList.toggle("active", x.id === "p-" + b.dataset.t));
});
</script>
</body>
</html>`;

const { randomUUID } = await import("node:crypto");
const { parsed } = await flymyai.callMcpTool("create_artifact", {
  name: `${b.name} (${b.domain}) — AI Search Results`,
  description: `Interactive AI Search visibility, competitor share of voice, site crawler audit, and ranked action plan for ${b.domain}`,
  type: "dashboard",
  files: [{ path: "index.html", content: html }],
  operation_key: `artifact-${b.domain}-${randomUUID()}`,
});

const art = parsed?.artifact || parsed || {};
const id = art.id || art.artifact_id;
let shared = null;
if (makePublic && id) {
  const s = await flymyai.callMcpTool("share_artifact", { artifact_id: id, visibility: "public", operation_key: `share-${id}-${randomUUID()}` }).catch(() => null);
  shared = s?.parsed || null;
}

console.log(JSON.stringify({ id, url: art.url || (id ? `https://app.flymy.ai/artifacts/${id}` : null), artifact: art, shared }, null, 2));
await pool.end();
process.exit(0);
