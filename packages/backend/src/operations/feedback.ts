// Feedback: content, optional email, page URL, one optional screenshot. The screenshot
// goes to the internal Feishu chat and only its image key is stored. Abuse control uses an unreadable
// source identifier (HMAC of client IP + UA family), per-source bans and a per-minute limit.
import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { config, credential } from "../config.ts";
import { sql } from "../db.ts";
import { feishuInternalEnabled, forwardFeedbackToFeishu } from "../notify/feishu.ts";

export class FeedbackRejected extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function feedbackSourceHash(ip: string, userAgent: string): string {
  const secret = credential("auth", "SESSION_SECRET") ?? "dev-feedback-secret";
  const uaFamily = (userAgent.match(/(Chrome|Safari|Firefox|Edg|MicroMessenger|Mobile|Android|iPhone|iPad|Mac OS X|Windows)/g) ?? []).slice(0, 4).join("/");
  return createHmac("sha256", secret).update(`${ip}|${uaFamily}`).digest("base64url").slice(0, 24);
}

const recent = new Map<string, number[]>();
function rateLimit(source: string, perMinute = 5): void {
  const now = Date.now();
  const list = (recent.get(source) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= perMinute) throw new FeedbackRejected(429, "rate_limited", "提交太频繁，请稍后再试。", 60);
  list.push(now);
  recent.set(source, list);
  if (recent.size > 5000) for (const [k, v] of recent) if (v.every((t) => now - t > 60_000)) recent.delete(k);
}

export interface FeedbackInput {
  content: string;
  email?: string | null;
  pageUrl?: string | null;
  screenshot?: { mime: string; data: Buffer } | null;
  ip: string;
  userAgent: string;
}

export async function submitFeedback(input: FeedbackInput): Promise<{ id: number }> {
  const content = input.content.trim();
  if (content.length < 2) throw new FeedbackRejected(400, "invalid_request", "请写下反馈内容。");
  if (content.length > 5000) throw new FeedbackRejected(400, "invalid_request", "反馈内容最多 5000 字。");
  const email = input.email?.trim() || null;
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new FeedbackRejected(400, "invalid_request", "邮箱格式不正确。");
  const pageUrl = input.pageUrl?.trim().slice(0, 500) || null;
  const source = feedbackSourceHash(input.ip, input.userAgent);
  const [banned] = await sql`SELECT 1 FROM feedback_bans WHERE source_hash = ${source}`;
  if (banned) throw new FeedbackRejected(403, "forbidden", "暂时无法提交反馈。");
  rateLimit(source);

  const dir = path.join(config.dataDir, "feedback-screenshots");
  let name: string | null = null;
  if (input.screenshot) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(input.screenshot.mime)) throw new FeedbackRejected(400, "invalid_request", "截图需要是 PNG、JPG、WebP 或 GIF。");
    if (input.screenshot.data.length > 8 * 1024 * 1024) throw new FeedbackRejected(400, "invalid_request", "截图最大 8MB。");
    // Each submission owns its file: failure or forwarding must not unlink another reader's identical image.
    name = `${randomUUID()}.${input.screenshot.mime.split("/")[1]}`;
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), input.screenshot.data, { flag: "wx" });
  }
  let id: number;
  try {
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO feedback (content, email, page_url, screenshot_key, source_hash, forward_error)
      VALUES (${content}, ${email}, ${pageUrl}, ${name ? `local:${name}` : null}, ${source}, 'pending') RETURNING id`;
    id = row!.id;
  } catch (error) {
    if (name) await rm(path.join(dir, name), { force: true });
    throw error;
  }
  void forwardFeedbackToFeishu(id).catch(() => {});
  return { id };
}

/** The forwarding window is also the maximum local retention, independent of the send valve. */
async function expireScreenshots(cutoff: Date) {
  const dir = path.join(config.dataDir, "feedback-screenshots");
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (entries.length) {
    // Older content-addressed files may still be shared by multiple submissions.
    const refs = await sql<{ screenshot_key: string; expired: boolean }[]>`
      SELECT screenshot_key, max(created_at) < ${cutoff} AS expired FROM feedback
      WHERE screenshot_key LIKE 'local:%' GROUP BY screenshot_key`;
    const expired = new Map(refs.map(r => [r.screenshot_key, r.expired]));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = path.join(dir, entry.name);
      const pastWindow = expired.get(`local:${entry.name}`);
      // Include old orphans (e.g. a crash before INSERT), but not a submission still writing its row.
      if (pastWindow ?? ((await stat(file, { throwIfNoEntry: false }))?.mtimeMs ?? Infinity) < cutoff.getTime()) {
        await rm(file, { force: true });
      }
    }
  }
  await sql`UPDATE feedback SET screenshot_key = 'gone:expired' WHERE screenshot_key LIKE 'local:%' AND created_at < ${cutoff}`;
}

/**
 * Every few minutes: feedback that did not reach the internal chat (Feishu down, a screenshot upload
 * failing) is tried again for a week. Newer than a few minutes is still being sent by its submission.
 */
export async function forwardPendingFeedback(): Promise<{ sent: number; failed: number }> {
  const cutoff = new Date(Date.now() - 7 * 86400_000);
  await expireScreenshots(cutoff);
  if (!feishuInternalEnabled()) return { sent: 0, failed: 0 };
  const rows = await sql<{ id: number }[]>`
    SELECT id FROM feedback WHERE forwarded_at IS NULL AND forward_error IS NOT NULL
      AND created_at < now() - interval '5 minutes' AND created_at >= ${cutoff}
    ORDER BY id LIMIT 20`;
  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      if ((await forwardFeedbackToFeishu(r.id)) === "sent") sent += 1;
    } catch {
      failed += 1;
    }
  }
  return { sent, failed };
}
