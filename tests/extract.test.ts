import { gate, tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { extractArticleBody, extractFromUrl } from "@aihot/backend/content/extract";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";

const html = `<article><h1>Headline</h1><p>${"The reporting includes new evidence and the underlying data. ".repeat(12)}</p></article>`;
const held = new Map<string, { started: ReturnType<typeof gate<void>>; release: ReturnType<typeof gate<void>> }>();
const server = http.createServer(async (req, res) => {
  const path = req.url!;
  if (path === "/disconnect") { req.socket.destroy(); return; }
  const hold = held.get(path);
  if (hold) { hold.started.open(); await hold.release.promise; }
  res.writeHead(path === "/busy" ? 503 : 200, { "content-type": "text/html" });
  res.end(path.includes("empty") ? "<html></html>" : `<html><head></head><body>${html}</body></html>`);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await closeDb(); });

test("with Jina off, an unavailable upstream is retryable and an empty page is not", async () => {
  const read = (path: string) => extractFromUrl(base + path, { allowJina: false, subject: "fixture" });
  await assert.rejects(read("/busy"), /503/);
  await assert.rejects(read("/disconnect"));
  assert.equal(await read("/empty"), null);
  assert.equal((await read("/article"))?.via, "readability");
});

test("a failed fallback retains the Readability and Jina failure reasons", async () => {
  const before = process.env.JINA_API_KEY;
  process.env.JINA_API_KEY = ""; // deterministic failure before a paid call
  try {
    await assert.rejects(extractFromUrl(`${base}/busy`, { allowJina: true, subject: "fixture" }), (e: unknown) => {
      assert.ok(e instanceof AggregateError);
      assert.equal(e.errors.length, 2);
      for (const reason of e.errors) assert.ok(reason instanceof Error && e.message.includes(reason.message));
      assert.match(e.message, /503/);
      assert.match(e.message, /jina/i);
      return true;
    });
  } finally { if (before === undefined) delete process.env.JINA_API_KEY; else process.env.JINA_API_KEY = before; }
});

test("late full and empty responses cannot settle a newer pending revision", async () => {
  const sourceId = `extract-${tag()}`;
  await sql`INSERT INTO sources (id,name,kind,enabled) VALUES (${sourceId},'Extraction fixture','rss',false)`;
  for (const path of [`/${sourceId}/article`, `/${sourceId}/empty`]) {
    const hold = { started: gate(), release: gate() };
    held.set(path, hold);
    const material = { sourceId, via: "fetch" as const, title: "Original", url: base + path };
    const { articleId } = await upsertMaterial(material);
    const pending = extractArticleBody(articleId, false);
    try {
      await hold.started.promise;
      await upsertMaterial({ ...material, title: "Revised" });
    } finally { hold.release.open(); }
    assert.equal(await pending, "stale");
    assert.equal(await extractArticleBody(articleId, { expectedRevision: 1, allowJina: false }), "stale");
    const [row] = await sql`SELECT body_text, body_status, revision FROM articles WHERE id = ${articleId}`;
    assert.deepEqual({ ...row }, { body_text: null, body_status: "pending", revision: 2 });
  }
});
