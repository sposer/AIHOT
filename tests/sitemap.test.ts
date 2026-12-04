import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Fastify from "fastify";
import { XMLParser } from "fast-xml-parser";
import { ENABLED_REPORT_SCOPES } from "@aihot/contracts/site";
import { reportArchivePath, reportPath } from "@aihot/contracts/http-policy";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";

const dir = await mkdtemp(path.join(tmpdir(), "aihot-sitemaps-"));
const savedDir = config.dataDir;
config.dataDir = dir;
const { registerStatic } = await import("../apps/api/src/routes/static.ts");
const app = Fastify();
registerStatic(app);
after(async () => { await app.close(); await closeDb(); config.dataDir = savedDir; await rm(dir, { recursive: true, force: true }); });

test("robots allows article images and noindex HTML, not the private API or admin", async () => {
  const res = await app.inject("/robots.txt");
  assert.equal(res.statusCode, 200);
  const lines = res.body.split("\n");
  assert.ok(lines.includes("Allow: /api/img-proxy") && lines.indexOf("Allow: /api/img-proxy") < lines.indexOf("Disallow: /api/"));
  assert.ok(lines.includes("Disallow: /admin"));
  assert.ok(!lines.some((line) => /^Disallow: \/(starred|feedback)/.test(line)));
  assert.ok(lines.includes(`Sitemap: ${config.siteUrl}/sitemap.xml`));
});

test("more than 45,000 non-item pages split without crowding out released items and verified stories", async (t) => {
  const T = tag(), source = `map-${T}`;
  const visible = `${source}-visible`, pending = `${source}-pending`, excluded = `${source}-excluded`;
  const releasedStory = randomUUID(), pendingStory = randomUUID();
  t.after(async () => {
    await sql`DELETE FROM reports WHERE content->>'fixture' = ${T}`;
    await sql`DELETE FROM facts WHERE title = ${source}`;
    await sql`DELETE FROM stories WHERE title = ${source}`;
    await sql`DELETE FROM articles WHERE source_id = ${source}`;
    await sql`DELETE FROM sources WHERE id = ${source}`;
  });
  await sql`INSERT INTO reports (kind, scope, key, generated_at, window_start, window_end, content)
    SELECT 'daily', 'policy', (date '1700-01-01' + n)::text, now(), now(), now(), ${sql.json({ fixture: T })} FROM generate_series(0, 45000) n`;
  await sql`INSERT INTO sources (id, name, kind) VALUES (${source}, 'Sitemap test', 'rss')`;
  for (const id of [visible, pending, excluded]) {
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${source}, ${id}, ${`https://example.org/${id}`}, ${id}, now(), now())`;
    await sql`INSERT INTO publications (article_id, source_id, channel, url, title, discovered_at, timeline_at, sort_at, selected, eligible, indexable, visible_after)
      SELECT id, source_id, 'news', url, title, discovered_at, timeline_at, timeline_at, true, true, ${id !== excluded},
        now() + ${id === pending ? 1 : -1} * interval '1 day' FROM articles WHERE id = ${id}`;
  }
  for (const [article, story] of [[visible, releasedStory], [pending, pendingStory]] as const) {
    await sql`INSERT INTO stories (public_id, title) VALUES (${story}, ${source})`;
    await sql`INSERT INTO facts (story_id, public_id, title) SELECT id, ${article}, ${source} FROM stories WHERE public_id = ${story}`;
    await sql`INSERT INTO fact_articles (fact_id, article_id) SELECT id, ${article} FROM facts WHERE public_id = ${article}`;
  }
  const parser = new XMLParser({ isArray: (name) => name === "url" || name === "sitemap" });
  const get = async (path: string) => {
    const res = await app.inject(path);
    assert.equal(res.statusCode, 200, path);
    assert.match(String(res.headers["content-type"]), /application\/xml/);
    return res;
  };
  const index = await get("/sitemap.xml");
  const children = parser.parse(index.body).sitemapindex.sitemap.map(({ loc }: { loc: string }) => new URL(loc).pathname) as string[];
  for (const name of ["core", "reports", "reports-2", "stories", "items-1"]) assert.ok(children.includes(`/sitemaps/${name}.xml`), name);
  const entries = async (family: string) => {
    const rows: { loc: string; lastmod?: string }[] = [];
    for (const path of children.filter((p) => new RegExp(`/${family}(?:-\\d+)?\\.xml$`).test(p))) {
      const urls = parser.parse((await get(path)).body).urlset.url;
      assert.ok(urls.length > 0 && urls.length <= 45_000);
      rows.push(...urls);
    }
    return rows.map(({ loc, lastmod }) => ({ path: new URL(loc).pathname, lastmod }));
  };
  const reports = (await entries("reports")).map((e) => e.path);
  assert.equal(new Set(reports).size, reports.length);
  const fixtures = await sql<{ key: string }[]>`SELECT key FROM reports WHERE content->>'fixture' = ${T}`;
  const paths = new Set(reports);
  assert.ok(fixtures.every(({ key }) => paths.has(`/daily/policy/${key}`)));
  const items = (await entries("items")).map((e) => e.path);
  assert.ok(items.includes(`/items/${visible}`) && !items.includes(`/items/${pending}`) && !items.includes(`/items/${excluded}`));
  const stories = (await entries("stories")).map((e) => e.path);
  assert.ok(stories.includes(`/story/${releasedStory}`) && !stories.includes(`/story/${pendingStory}`));
  const core = await entries("core");
  for (const path of ["/about", "/agent", "/changelog", "/terms", "/privacy"]) {
    assert.deepEqual(core.find((e) => e.path === path), { path, lastmod: undefined });
  }
  for (const scope of ENABLED_REPORT_SCOPES) for (const kind of ["daily", "weekly", "monthly"] as const) {
    const exists = reports.some((p) => p.startsWith(`/${kind}/${scope}/`));
    assert.equal(core.some((e) => e.path === reportPath(kind, scope)), exists);
    if (kind === "daily") assert.equal(core.some((e) => e.path === reportArchivePath(scope)), exists);
  }
  for (const [url, res] of [["/sitemap.xml", index], ["/sitemaps/core.xml", await get("/sitemaps/core.xml")]] as const) {
    assert.match(String(res.headers["cache-control"]), /s-maxage=300/);
    const unchanged = await app.inject({ url, headers: { "if-none-match": String(res.headers.etag) } });
    assert.equal(unchanged.statusCode, 304);
    assert.equal(unchanged.body, "");
  }
  for (const name of ["items-0.xml", "items-01.xml", "reports-1.xml", "reports-45001.xml", "items-45000.xml", "unknown.xml"]) {
    assert.equal((await app.inject(`/sitemaps/${name}`)).statusCode, 404);
  }
});
