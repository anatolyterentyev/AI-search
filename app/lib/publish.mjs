// Getting work out of the app. Every action here is started by a person (a button or an MCP call), never by a job.
//   Instantly  — send an outreach draft as a lead in your Instantly campaign (secret INSTANTLY_API_KEY), and read
//                back whether they replied
//   FlyMy.AI   — publish a page/fix as a FlyMy.AI Artifact (sites:site_publish); never Google Pages or Google Storage
//   webhook    — POST a fix to your own endpoint (Zapier / Make / n8n / your CMS), signed when AIV_WEBHOOK_SECRET is set
//   GitHub PR  — commit the fix as a markdown file on a new branch and open a pull request (secret GITHUB_TOKEN)
//   alerts     — Slack incoming webhook or your own webhook
import { createHmac } from "node:crypto";
import { pool, one } from "./db.mjs";
import { safeRequest } from "./fetch.mjs";
import { call, flymyai } from "./tools.mjs";

// Tests swap this for a fake.
let fakeFetch = null;
export const setFakePublishFetch = (f) => { fakeFetch = f; };
async function send(url, init) {
  if (fakeFetch) return fakeFetch(url, init);
  // Webhook URLs are user-supplied: the same pinned, size-limited request as the crawler. Redirects are not followed.
  const r = await safeRequest(url, { method: init.method || "GET", headers: init.headers || {}, body: init.body ?? null, timeout: 30000, maxBytes: 1_000_000 });
  let json = null; try { json = JSON.parse(r.body); } catch {}
  return { status: r.status, ok: r.status >= 200 && r.status < 300, json, text: r.body };
}
// A project secret reaches the app only when the deploy declares it (deploy.sh --secrets NAME).
const need = (name) => { const v = process.env[name]; if (!v) throw new Error(`the app has no ${name}: set the project secret (graphed secrets set ${name} --project <slug>), then deploy again with it declared (deploy.sh --secrets ${name},…)`); return v; };

// ---------- Instantly ----------
const INSTANTLY = "https://api.instantly.ai/api/v2";
// Your Instantly campaign's first step should use {{subject}} and {{body}}; the app fills them per lead.
export async function sendOutreach(b, id, { campaign } = {}) {
  const o = await one("SELECT * FROM outreach WHERE id = $1 AND brand_id = $2", [id, b.id]);
  if (!o) throw new Error("outreach target not found");
  if (!o.email) throw new Error("no email for this target: draft it first (it finds the author's email)");
  // Only an address Million Verifier checked as ok is sent. An address typed or changed by hand is checked now
  // (≈ 0.05 credits); the check is tied to that exact address.
  if (o.email_verified !== o.email || !o.email_status) {
    const v = await call("million-verifier:validate", { email: o.email }, { ctx: { brandId: b.id }, ttlDays: 30 });
    const status = String((v && v.result) || "unknown");
    await pool.query("UPDATE outreach SET email_status = $2, email_verified = $3 WHERE id = $1", [o.id, status, o.email]);
    o.email_status = status; o.email_verified = o.email;
  }
  if (o.email_status !== "ok") throw new Error(`the email is "${o.email_status}", not ok: it is not sent`);
  const camp = campaign || (b.publish && b.publish.instantly_campaign);
  if (!camp) throw new Error("set the Instantly campaign id in Settings → Publishing");
  const m = String(o.draft || "").match(/^(?:To:.*\n)?\s*Subject:\s*(.+)\n+([\s\S]*)$/i);
  const subject = m ? m[1].trim() : `About ${o.title || o.domain}`;
  const body = (m ? m[2] : o.draft).trim();
  if (!body) throw new Error("the draft is empty");
  const [first, ...rest] = String(o.author || "").split(" ");
  const r = await send(`${INSTANTLY}/leads`, { method: "POST", headers: { authorization: `Bearer ${need("INSTANTLY_API_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ campaign: camp, email: o.email, first_name: first || "", last_name: rest.join(" "), website: o.domain, custom_variables: { subject, body, page: o.url } }) });
  if (!r.ok) throw new Error(`Instantly ${r.status}: ${String(r.text).slice(0, 300)}`);
  const sent = { via: "instantly", at: new Date().toISOString(), campaign: camp, lead: r.json && r.json.id, replies: 0 };
  return one("UPDATE outreach SET status = 'sent', sent = $2, updated_at = now() WHERE id = $1 RETURNING *", [o.id, JSON.stringify(sent)]);
}
// Replies come back from Instantly (the lead's reply count). Free.
export async function syncReplies(b) {
  const rows = (await pool.query("SELECT * FROM outreach WHERE brand_id = $1 AND status = 'sent' AND sent->>'via' = 'instantly' AND sent->>'lead' IS NOT NULL", [b.id])).rows;
  let replied = 0;
  for (const o of rows) {
    const r = await send(`${INSTANTLY}/leads/${encodeURIComponent(o.sent.lead)}`, { method: "GET", headers: { authorization: `Bearer ${need("INSTANTLY_API_KEY")}` } }).catch(() => null);
    const n = r && r.ok && r.json ? Number(r.json.email_reply_count || 0) : 0;
    if (n > 0) { replied++; await pool.query("UPDATE outreach SET status = 'replied', sent = sent || jsonb_build_object('replies', $2::int), updated_at = now() WHERE id = $1", [o.id, n]); }
  }
  return { checked: rows.length, replied };
}

// ---------- publish a fix ----------
const slugify = (s) => String(s || "fix").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "fix";
const escHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function renderArtifactHtml(brand, task) {
  const raw = String(task.draft || "").trim();
  if (/^<!doctype\s+html|^<html\b/i.test(raw)) return raw;
  const body = raw
    .split(/\n{2,}/)
    .map((block) => {
      const b = block.trim();
      if (!b) return "";
      if (/^###\s+/.test(b)) return `<h3>${escHtml(b.replace(/^###\s+/, ""))}</h3>`;
      if (/^##\s+/.test(b)) return `<h2>${escHtml(b.replace(/^##\s+/, ""))}</h2>`;
      if (/^#\s+/.test(b)) return `<h1>${escHtml(b.replace(/^#\s+/, ""))}</h1>`;
      if (b.split("\n").every((l) => /^[-*]\s+/.test(l.trim()))) {
        return `<ul>${b.split("\n").map((l) => `<li>${escHtml(l.trim().replace(/^[-*]\s+/, ""))}</li>`).join("")}</ul>`;
      }
      return `<p>${escHtml(b).replace(/\n/g, "<br>")}</p>`;
    })
    .filter(Boolean)
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escHtml(task.title)} — ${escHtml(brand.name)}</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;line-height:1.65;max-width:760px;margin:48px auto;padding:0 20px;color:#111827;background:#fff}
    h1,h2,h3{line-height:1.25;margin-top:1.6em}
    .meta{color:#6b7280;font-size:14px;margin-bottom:24px}
    ul{padding-left:22px}
  </style>
</head>
<body>
  <div class="meta">${escHtml(brand.name)} · ${escHtml(brand.domain)}</div>
  ${body}
</body>
</html>`;
}

export async function publishTask(b, id, via = "flymyai") {
  const t = await one("SELECT * FROM tasks WHERE id = $1 AND brand_id = $2", [id, b.id]);
  if (!t) throw new Error("task not found");
  if (!t.draft.trim()) throw new Error("draft the fix first");
  // Review is a step of its own: only an approved draft (or one already shipped after approval) goes out.
  if (!["approved", "shipped"].includes(t.status)) throw new Error("approve the draft first");
  const p = b.publish || {};
  let out;
  if (via === "flymyai") {
    const html = renderArtifactHtml(b, t);
    const prev = t.published && t.published.via === "flymyai" ? t.published : null;
    let parsed;
    const { randomUUID } = await import("node:crypto");
    if (prev?.artifact_id && prev?.live_version) {
      ({ parsed } = await flymyai.callMcpTool("publish_artifact_version", {
        artifact_id: prev.artifact_id,
        base_version: prev.live_version,
        files: [{ path: "index.html", content: html }],
        operation_key: `artifact-ver-${t.id}-${randomUUID()}`,
      }));
    } else {
      ({ parsed } = await flymyai.callMcpTool("create_artifact", {
        name: `${b.name} — ${t.title}`.slice(0, 120),
        description: `${t.detail || t.title}`.slice(0, 500),
        files: [{ path: "index.html", content: html }],
        operation_key: `artifact-new-${t.id}-${randomUUID()}`,
      }));
    }
    const r = (parsed && typeof parsed === "object" ? parsed.artifact || parsed : {}) || {};
    const aid = r.id || r.artifact_id || prev?.artifact_id || null;
    out = {
      via: "flymyai",
      at: new Date().toISOString(),
      artifact_id: aid,
      live_version: r.live_version || r.version || (prev?.live_version ? prev.live_version + 1 : 1),
      url: r.url || (aid ? `https://app.flymy.ai/artifacts/${aid}` : ""),
    };
  } else if (via === "webhook") {
    if (!p.webhook) throw new Error("set a publish webhook URL in Settings → Publishing");
    const body = JSON.stringify({ event: "fix.publish", brand: { id: b.id, name: b.name, domain: b.domain }, task: { id: t.id, kind: t.kind, title: t.title, detail: t.detail, url: t.url, prompt_ids: t.prompt_ids }, draft: t.draft, markdown: t.draft });
    const headers = { "content-type": "application/json" };
    if (process.env.AIV_WEBHOOK_SECRET) headers["x-aiv-signature"] = "sha256=" + createHmac("sha256", process.env.AIV_WEBHOOK_SECRET).update(body).digest("hex");
    const r = await send(p.webhook, { method: "POST", headers, body });
    if (!r.ok) throw new Error(`webhook answered ${r.status}: ${String(r.text).slice(0, 200)}`);
    out = { via: "webhook", at: new Date().toISOString(), status: r.status };
  } else if (via === "github") {
    const g = p.github || {};
    if (!/^[\w.-]+\/[\w.-]+$/.test(g.repo || "")) throw new Error("set the GitHub repo (owner/name) in Settings → Publishing");
    const tok = need("GITHUB_TOKEN");
    const H = { authorization: `Bearer ${tok}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "ai-search" };
    const api = (path, init = {}) => send(`https://api.github.com/repos/${g.repo}${path}`, { ...init, headers: H });
    const base = g.branch || "main";
    const ref = await api(`/git/ref/heads/${encodeURIComponent(base)}`, { method: "GET" });
    if (!ref.ok) throw new Error(`GitHub: base branch ${base} not found (${ref.status})`);
    const branch = `aiv/task-${t.id}-${Date.now().toString(36)}`;
    const mk = await api("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: ref.json.object.sha }) });
    if (!mk.ok) throw new Error(`GitHub: could not make the branch (${mk.status}): ${String(mk.text).slice(0, 200)}`);
    const file = `${String(g.dir || "ai-search-fixes").replace(/^\/+|\/+$/g, "")}/${slugify(t.title)}.md`;
    const put = await api(`/contents/${file.split("/").map(encodeURIComponent).join("/")}`, { method: "PUT", body: JSON.stringify({ message: `AI search fix: ${t.title}`.slice(0, 120), content: Buffer.from(`<!-- ${t.kind} task ${t.id}: ${t.title} -->\n\n${t.draft}\n`).toString("base64"), branch }) });
    if (!put.ok) throw new Error(`GitHub: could not write ${file} (${put.status})`);
    const pr = await api("/pulls", { method: "POST", body: JSON.stringify({ title: `AI search fix: ${t.title}`.slice(0, 200), head: branch, base, body: `${t.detail}\n\n${t.url ? `Page: ${t.url}\n\n` : ""}Impact ${t.impact}/100 · from the AI Search action plan (task ${t.id}). Review the [CHECK] notes before you merge.` }) });
    if (!pr.ok) throw new Error(`GitHub: could not open the pull request (${pr.status})`);
    out = { via: "github", at: new Date().toISOString(), url: pr.json.html_url, file, branch };
  } else throw new Error("via must be flymyai, webhook or github");
  return one("UPDATE tasks SET published = $2, updated_at = now() WHERE id = $1 RETURNING *", [t.id, JSON.stringify(out)]);
}

// ---------- alerts ----------
export async function deliverAlerts(b) {
  const a = b.alerts || {};
  const rows = (await pool.query("SELECT * FROM alerts WHERE brand_id = $1 AND sent_at IS NULL ORDER BY id LIMIT 50", [b.id])).rows;
  if (!rows.length || (!a.slack && !a.webhook)) return { alerts: rows.length, sent: 0 };
  const lines = rows.map((r) => `• ${r.title}${r.detail ? ` — ${r.detail}` : ""}`).join("\n");
  if (a.slack) { const r = await send(a.slack, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `*AI Search · ${b.name}*\n${lines}`.slice(0, 3900) }) }); if (!r.ok) throw new Error(`Slack answered ${r.status}`); }
  if (a.webhook) {
    const body = JSON.stringify({ event: "alerts", brand: { id: b.id, name: b.name, domain: b.domain }, alerts: rows.map(({ id, kind, title, detail, at }) => ({ id, kind, title, detail, at })) });
    const headers = { "content-type": "application/json" };
    if (process.env.AIV_WEBHOOK_SECRET) headers["x-aiv-signature"] = "sha256=" + createHmac("sha256", process.env.AIV_WEBHOOK_SECRET).update(body).digest("hex");
    const r = await send(a.webhook, { method: "POST", headers, body }); if (!r.ok) throw new Error(`alert webhook answered ${r.status}`);
  }
  await pool.query("UPDATE alerts SET sent_at = now() WHERE id = ANY($1::bigint[])", [rows.map((r) => r.id)]);
  return { alerts: rows.length, sent: rows.length };
}
