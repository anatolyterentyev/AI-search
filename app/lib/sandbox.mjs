// Sandboxes via FlyMy.AI (sandbox:execute_code) for the coding-agent tests.
// Keeps the startTest / pollTest / stopTest interface so devtools.mjs and all tests work unchanged.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { flymyai, spend } from "./tools.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = path.join(here, "..", "agent");

export const IMAGE = {
  image: "node:22-bookworm",
  apt: ["git", "jq", "python3-pip", "python3-venv", "ca-certificates", "curl"],
  run: [
    "mkdir -p /opt/agent && cd /opt/agent && npm init -y >/dev/null && npm i --no-fund --no-audit @anthropic-ai/claude-agent-sdk@0.3.332",
    // OpenAI's Codex CLI, run against the FlyMy.AI / OpenRouter LLM proxy (see agent/runner.mjs).
    "npm i -g --no-fund --no-audit @openai/codex@0.172.0",
  ],
};

// Tests swap this for a fake.
let fakeModal = null;
export const setFakeModal = (f) => { fakeModal = f; };

// In-memory tracker for FlyMy.AI disposable gVisor sandbox executions.
const liveRuns = new Map();

async function runSandbox(body, ctx, label) {
  if (fakeModal) return fakeModal(body, label);
  if (body.stop) {
    liveRuns.delete(body.sandboxId);
    return { sandboxId: body.sandboxId, state: "stopped" };
  }
  if (label === "create") {
    const sandboxId = `fma_sb_${randomUUID().slice(0, 12)}`;
    const code = body.command || "";
    const promise = flymyai.executeTool("sandbox", "execute_code", {
      language: "bash",
      code,
      timeout_seconds: Math.min(Number(body.timeoutSeconds) || 300, 300),
    }, { timeoutMs: 320_000 }).then(async (res) => {
      if (res.costUsd) await spend(ctx, "flymyai:sandbox", res.costUsd * 100);
      return res.data;
    });
    promise.catch(() => {});
    liveRuns.set(sandboxId, { promise, done: false, result: null, error: null });
    promise.then(
      (data) => { const s = liveRuns.get(sandboxId); if (s) { s.done = true; s.result = data; } },
      (err) => { const s = liveRuns.get(sandboxId); if (s) { s.done = true; s.error = err; } }
    );
    return { sandboxId, command: { stdout: "launched", stderr: "" } };
  }
  const s = liveRuns.get(body.sandboxId);
  if (!s) return { sandboxId: body.sandboxId, state: "terminated", command: { stdout: "" } };
  if (!s.done) return { sandboxId: body.sandboxId, state: "running", command: { stdout: "@@RUNNING\n@@LOG\n@@COST\n{}" } };
  liveRuns.delete(body.sandboxId);
  if (s.error) return { sandboxId: body.sandboxId, state: "terminated", command: { stdout: "", stderr: String(s.error.message || s.error) } };
  const stdout = String(s.result?.stdout || s.result?.output || "");
  return { sandboxId: body.sandboxId, state: "finished", command: { stdout } };
}

export function publicToolsUrl() {
  return (process.env.FLYMYAI_LLM_BASE_URL || process.env.PUBLIC_TOOLS_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
}

const b64 = (s) => Buffer.from(s).toString("base64");
const q1 = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Start one test. Returns the sandbox id and the run folder.
export async function startTest(job0, ctx) {
  // Secrets go in the sandbox's environment, never in job.json.
  const { env: secretEnv = {}, ...job } = job0;
  const dir = `/tmp/t/${Date.now().toString(36)}`;
  const files = ["shim.mjs", "responses-shim.mjs", "events.mjs", "runner.mjs"].map((f) => `echo '${fs.readFileSync(path.join(AGENT_DIR, f)).toString("base64")}' | base64 -d > ${dir}/agent/${f}`);
  const cmd = [
    "set -e",
    `mkdir -p ${dir}/agent`,
    ...files,
    `echo '${b64(JSON.stringify(job))}' | base64 -d > ${dir}/job.json`,
    ...(job.harness === "cursor" ? ["(command -v cursor-agent >/dev/null || curl -fsS https://cursor.com/install | bash) > /dev/null 2>&1 || true"] : []),
    `cd ${dir}/agent && node runner.mjs ${q1(dir)} > ${dir}/log.txt 2>&1`,
    `if [ -f ${dir}/result.json ]; then echo '@@RESULT'; cat ${dir}/result.json; else echo '@@RUNNING'; cat ${dir}/log.txt; fi`,
  ].join("\n");
  const r = await runSandbox({
    ...IMAGE,
    resources: { cpu: 2, memoryGb: 4 },
    env: {
      FLYMYAI_TOKEN: process.env.FLYMYAI_TOKEN || "",
      FLYMYAI_LLM_BASE_URL: publicToolsUrl(),
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || "",
      ...secretEnv,
    },
    ttlSeconds: 3600,
    timeoutSeconds: 300,
    command: cmd,
  }, ctx, "create");
  if (!r || !r.sandboxId) throw new Error("FlyMy.AI sandbox gave no sandboxId");
  if (!String(r.command && r.command.stdout).includes("launched")) throw new Error(`runner did not start: ${String(r.command && r.command.stderr).slice(0, 300)}`);
  return { sandboxId: r.sandboxId, dir };
}

// One look at a running test: { done, result?, steps: [...] }.
export async function pollTest(sandboxId, dir, ctx) {
  const r = await runSandbox({ sandboxId, timeoutSeconds: 60, command: `if [ -f ${dir}/result.json ]; then echo '@@RESULT'; cat ${dir}/result.json; else echo '@@RUNNING'; tail -n 30 ${dir}/steps.jsonl 2>/dev/null; echo '@@LOG'; tail -c 1500 ${dir}/log.txt 2>/dev/null; echo '@@COST'; cat ${dir}/cost.json 2>/dev/null; fi` }, ctx, "poll");
  const out = String((r && r.command && r.command.stdout) || "");
  if (out.includes("@@RESULT")) {
    const idx = out.indexOf("@@RESULT") + 8;
    try { return { done: true, result: JSON.parse(out.slice(idx).trim()) }; } catch { return { done: true, result: { ok: false, error: "result unreadable" } }; }
  }
  const [stepsPart, rest = ""] = out.replace(/^@@RUNNING\n?/, "").split("@@LOG");
  const [log = "", costPart = ""] = rest.split("@@COST");
  let cost = null; try { cost = JSON.parse(costPart.trim()).cost; } catch {}
  const steps = stepsPart.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (r && r.state && /terminated|stopped|finished/i.test(r.state)) return { done: true, result: { ok: false, error: `sandbox ${r.state}`, steps, llm_cost: cost || 0 } };
  return { done: false, steps, log: log.trim(), cost };
}

export async function stopTest(sandboxId, ctx) {
  try { await runSandbox({ sandboxId, stop: true }, ctx, "stop"); } catch (e) { console.error("stop sandbox", e.message); }
}
