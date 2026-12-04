// Database and file backups: a verified custom-format dump plus the uploaded files, sent
// to the existing object store (Tencent COS through its S3-compatible API, AWS Signature V4) under
// daily/ (Sundays also weekly/, the 1st also monthly/). A few local copies are kept.
import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config, credential } from "../config.ts";
import { sql } from "../db.ts";

const run = promisify(execFile);
const KEEP_LOCAL = 3;

interface Store {
  secretId: string;
  secretKey: string;
  bucket: string;
  region: string;
  endpoint: string;
}

/** Backups run where the object store is configured (production); development never uploads. */
export function backupConfigured(): boolean {
  return store() !== null;
}

function store(): Store | null {
  const get = (k: string) => process.env[k] || credential("integrations", k) || null;
  const secretId = get("DB_BACKUP_STORE_SECRET_ID");
  const secretKey = get("DB_BACKUP_STORE_SECRET_KEY");
  const bucket = get("DB_BACKUP_STORE_BUCKET");
  const region = get("DB_BACKUP_STORE_REGION");
  if (!secretId || !secretKey || !bucket || !region) return null;
  const domain = get("DB_BACKUP_STORE_DOMAIN");
  return { secretId, secretKey, bucket, region, endpoint: domain ? `https://${domain.replace(/^https?:\/\//, "")}` : `https://${bucket}.cos.${region}.myqcloud.com` };
}

const hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();

/** AWS Signature V4 headers for one request (exported for the test vector check). */
export function signV4(opts: {
  method: string; url: URL; region: string; service?: string; accessKey: string; secretKey: string; payloadHash: string; headers?: Record<string, string>; now?: Date;
}): Record<string, string> {
  const now = opts.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const service = opts.service ?? "s3";
  const headers: Record<string, string> = { ...(opts.headers ?? {}), host: opts.url.host, "x-amz-content-sha256": opts.payloadHash, "x-amz-date": amzDate };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonicalQuery = [...opts.url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const canonicalPath = opts.url.pathname.split("/").map((s) => encodeURIComponent(decodeURIComponent(s))).join("/");
  const canonical = [opts.method, canonicalPath, canonicalQuery, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), opts.payloadHash].join("\n");
  const scope = `${day}/${opts.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${opts.secretKey}`, day), opts.region), service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

async function fileSha256(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function upload(s: Store, key: string, file: string, sha: string, size: number) {
  const url = new URL(`${s.endpoint}/${key}`);
  const headers = signV4({ method: "PUT", url, region: s.region, accessKey: s.secretId, secretKey: s.secretKey, payloadHash: sha, headers: { "content-length": String(size), "content-type": "application/octet-stream" } });
  const res = await fetch(url, { method: "PUT", headers, body: createReadStream(file) as never, duplex: "half", signal: AbortSignal.timeout(60 * 60_000) } as RequestInit);
  if (!res.ok) throw new Error(`backup upload ${key}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}

type ArchiveCommand = (command: string, args: string[], options?: { maxBuffer: number }) => Promise<unknown>;

async function rotateLocal(dir: string) {
  const names = await readdir(dir);
  const dumps = names.filter(n => /^aihot-\d{12}(?:-db)?\.dump$/.test(n)).sort().reverse();
  const packs = names.filter(n => /^aihot-files-\d{12}\.tar\.gz$/.test(n)).sort().reverse();
  // Consecutive file-archive failures can produce several newer standalone dumps. Keep the
  // newest matching dump + archive recoverable as well as the newest standalone dump.
  const pair = packs.map(n => n.replace("aihot-files-", "aihot-").replace(".tar.gz", ".dump")).find(n => dumps.includes(n));
  const keep = (list: string[], pinned?: string) => new Set((pinned ? [pinned, ...list.filter(n => n !== pinned)] : list).slice(0, KEEP_LOCAL));
  const keepDumps = keep(dumps, pair);
  const keepPacks = keep(packs, pair?.replace("aihot-", "aihot-files-").replace(".dump", ".tar.gz"));
  for (const n of [...dumps, ...packs]) if (!keepDumps.has(n) && !keepPacks.has(n)) await rm(path.join(dir, n), { force: true });
}

export async function runBackup(now = new Date(), command: ArchiveCommand = run) {
  const s = store();
  const dir = path.join(config.dataDir, "backups");
  await mkdir(dir, { recursive: true });
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const stage = await mkdtemp(path.join(dir, ".partial-"));
  const stagedDump = path.join(stage, "db.dump");
  const stagedFiles = path.join(stage, "files.tar.gz");
  const files = path.join(dir, `aihot-files-${stamp}.tar.gz`);
  let filesError: string | null = null;
  let dump: string;
  try {
    await command("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--file", stagedDump, config.databaseUrl], { maxBuffer: 16 * 1024 * 1024 });
    await command("pg_restore", ["--list", stagedDump], { maxBuffer: 64 * 1024 * 1024 });
    // Only uploads belong in the archive (not feedback screenshots). A missing uploads directory
    // makes an empty archive; unreadable data is an error, not a successful empty backup.
    const pack = async () => {
      const uploads = await stat(path.join(config.dataDir, "uploads"), { throwIfNoEntry: false });
      await command("tar", ["-czf", stagedFiles, ...(uploads ? ["-C", config.dataDir, "uploads"] : ["-T", devNull])]);
      await command("tar", ["-tzf", stagedFiles], { maxBuffer: 64 * 1024 * 1024 });
    };
    try {
      await pack().catch(() => pack());
      await rename(stagedFiles, files);
    } catch (error) {
      filesError = String(error instanceof Error ? error.message : error).slice(0, 300);
    }
    // A database-only retry in the same minute must not replace the dump of a complete pair.
    dump = path.join(dir, `aihot-${stamp}${filesError ? "-db" : ""}.dump`);
    await rename(stagedDump, dump);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  const out: Array<{ key: string; bytes: number; sha256: string }> = [];
  const bj = new Date(now.getTime() + 8 * 3600_000);
  const prefixes = ["daily"];
  if (bj.getUTCDay() === 0) prefixes.push("weekly");
  if (bj.getUTCDate() === 1) prefixes.push("monthly");
  try {
    for (const file of filesError ? [dump] : [dump, files]) {
      const size = (await stat(file)).size;
      const sha = await fileSha256(file);
      for (const p of prefixes) {
        // Each retention class has its own store lifecycle.
        const key = `${p}/${path.basename(file)}`;
        if (s) await upload(s, key, file, sha, size);
        out.push({ key: s ? key : `local-only:${path.basename(file)}`, bytes: size, sha256: sha });
      }
    }
  } finally {
    await rotateLocal(dir); // A store outage must not allow unbounded growth of verified local copies.
  }
  const summary = { at: now.toISOString(), uploaded: !!s && !filesError, objects: out, ...(filesError ? { filesError } : {}) };
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('backup.last', ${sql.json(summary as never)}, 'backup')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  if (!s) throw new Error("backup made locally but not uploaded: object store credentials are not configured");
  if (filesError) throw new Error(`database backed up, but the file archive failed: ${filesError}`);
  return summary;
}
