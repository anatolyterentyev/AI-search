// Output storage: writes to S3-compatible storage when S3_* / STORAGE_* env vars are set,
// otherwise writes locally under ./.data/out/<key> so CLI --out works everywhere without Graphed.
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

export async function putObject(key, body, contentType = "application/octet-stream") {
  const endpoint = process.env.S3_ENDPOINT || process.env.FLYMYAI_STORAGE_ENDPOINT;
  const accessKey = process.env.S3_ACCESS_KEY_ID || process.env.FLYMYAI_STORAGE_ACCESS_KEY_ID;
  const secret = process.env.S3_SECRET_ACCESS_KEY || process.env.FLYMYAI_STORAGE_SECRET_ACCESS_KEY;
  const bucket = process.env.S3_BUCKET || process.env.FLYMYAI_STORAGE_BUCKET || "ai-search";
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");

  if (!endpoint || !accessKey || !secret) {
    const cleanKey = String(key).replace(/^\/+/, "").replace(/\.\./g, "");
    const outPath = path.join(process.cwd(), ".data", "out", cleanKey);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  }

  const region = process.env.S3_REGION || "us-west-2";
  const base = new URL(endpoint);
  const prefix = base.pathname.replace(/\/$/, "");
  const objPath = `${prefix}/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const payloadHash = sha256(buf);
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);

  const headers = { "content-type": contentType, host: base.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).sort();
  const canonical = ["PUT", objPath, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");

  const res = await fetch(`${base.origin}${objPath}`, {
    method: "PUT",
    headers: {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
    },
    body: buf,
  });
  if (!res.ok) throw new Error(`storage PUT ${key}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return `${base.origin}${objPath}`;
}
