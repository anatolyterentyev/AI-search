// Output storage via FlyMy.AI workspace files (files:write_file), with local ./.data/out/
// fallback for offline runs. Never uses Google Storage or external cloud buckets.
import fs from "node:fs";
import path from "node:path";
import { flymyai } from "./flymyai.mjs";

export async function putObject(key, body, contentType = "text/plain; charset=utf-8") {
  const cleanKey = String(key).replace(/^\/+/, "").replace(/\.\./g, "");
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body);

  try {
    const { data } = await flymyai.executeTool("files", "write_file", {
      name: cleanKey,
      content: text,
      content_type: contentType,
    });
    return data?.file || data?.path || cleanKey;
  } catch {
    const outPath = path.join(process.cwd(), ".data", "out", cleanKey);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text, "utf8");
    return outPath;
  }
}
