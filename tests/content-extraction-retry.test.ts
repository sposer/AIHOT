import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import type { PgBoss } from "pg-boss";
import { config } from "@aihot/backend/config";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { closeDb, sql } from "@aihot/backend/db";
import { registerExtractionJobs } from "@aihot/backend/jobs/content";
import { QUEUES, stopBoss } from "@aihot/backend/jobs/queue";

config.allowPrivateNetworkFetch = true;
process.env.JINA_BODY_FALLBACK = "false";
process.env.JINA_API_KEY = "";
const hits = new Map<string, number>();
const server = http.createServer((req, res) => {
  const path = req.url!;
  hits.set(path, (hits.get(path) ?? 0) + 1);
  if (path === "/full" || path === "/empty") {
    res.writeHead(200, { "content-type": "text/html" });
    const text = path === "/full" ? "The article reports new findings from the study. ".repeat(12) : "";
    res.end(`<html><head></head><body><article><p>${text}</p></article></body></html>`);
    return;
  }
  if (path === "/retry-after") res.setHeader("Retry-After", "1");
  res.writeHead(path === "/limited" ? 429 : 503).end();
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await stopBoss();
  await closeDb();
});
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const sourceId = `body-retry-${tag()}`;
await sql`INSERT INTO sources (id, name, kind, enabled) VALUES (${sourceId}, 'Body retry fixture', 'rss', false)`;
async function article(path: string) {
  const { articleId } = await upsertMaterial({ sourceId, via: "fetch", title: "Report", url: base + path, identityKey: `${sourceId}:${path}` });
  return articleId;
}

let handler!: (jobs: Array<{ data: { articleId: string; revision: number } }>) => Promise<{ state: string }>;
await registerExtractionJobs({
  work: async (_name: string, _options: unknown, run: typeof handler) => { handler = run; },
} as unknown as PgBoss);
const extract = (articleId: string) => handler([{ data: { articleId, revision: 1 } }]);

async function checkRetry(id: string, attempt: number, minutes: number) {
  assert.deepEqual(await extract(id), { state: "retrying" });
  const [row] = await sql`SELECT body_status, processing_attempts, processing_queued_at,
      processing_retry_at BETWEEN created_at + make_interval(mins => ${minutes}) AND now() + make_interval(mins => ${minutes}) AS scheduled
    FROM articles WHERE id = ${id}`;
  assert.deepEqual({ ...row }, { body_status: "pending", processing_attempts: attempt, processing_queued_at: null, scheduled: true });
}

test("a transient direct response waits one sweep interval and still stops after three page requests", async () => {
  const id = await article("/unavailable");
  for (const attempt of [1, 2]) {
    await checkRetry(id, attempt, 5);
    assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE data->>'articleId' = ${id}`).length, 0);
    await sql`UPDATE articles SET processing_retry_at = now(), processing_queued_at = now() WHERE id = ${id}`;
  }
  assert.deepEqual(await extract(id), { state: "unconfirmed" });
  assert.equal(hits.get("/unavailable"), 3);
  const [row] = await sql`SELECT body_status, processing_attempts, processing_retry_at FROM articles WHERE id = ${id}`;
  assert.deepEqual({ ...row }, { body_status: "unconfirmed", processing_attempts: 0, processing_retry_at: null });
  assert.equal((await sql`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${id}`)[0]?.name, QUEUES.analyze);
});

test("429, Retry-After and a failed Jina fallback retain the longer wait", async () => {
  await checkRetry(await article("/limited"), 1, 10);
  process.env.JINA_BODY_FALLBACK = "true";
  try { await checkRetry(await article("/fallback"), 1, 10); }
  finally { process.env.JINA_BODY_FALLBACK = "false"; }
  await checkRetry(await article("/retry-after"), 1, 10);
});

test("a completed page read hands analysis clean retry state with or without readable text", async () => {
  for (const [path, body, revision] of [["/full", "ok", 2], ["/empty", "unconfirmed", 1]] as const) {
    const id = await article(path);
    await sql`UPDATE articles SET processing_attempts = 2, processing_retry_at = now(), processing_error = 'extract: unavailable' WHERE id = ${id}`;
    assert.deepEqual(await extract(id), { state: body });
    const [row] = await sql`SELECT revision, body_status, processing_attempts, processing_retry_at, processing_error FROM articles WHERE id = ${id}`;
    assert.deepEqual({ ...row }, { revision, body_status: body, processing_attempts: 0, processing_retry_at: null, processing_error: null });
    assert.equal((await sql`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${id}`)[0]?.name, QUEUES.analyze);
  }
});
