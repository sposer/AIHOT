import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { adaptIntervals } from "@aihot/backend/sources/collect";

after(closeDb);

test("daily scheduling spends polls on active cacheable feeds and respects existing backoff", async (t) => {
  const prefix = `freq-${tag()}-`;
  const paused = await sql<{ id: string }[]>`UPDATE sources SET enabled = false WHERE enabled RETURNING id`;
  t.after(async () => {
    if (paused.length) await sql`UPDATE sources SET enabled = true WHERE id IN ${sql(paused.map(s => s.id))}`;
    await sql`DELETE FROM articles WHERE starts_with(source_id,${prefix})`;
    await sql`DELETE FROM sources WHERE starts_with(id,${prefix})`;
  });
  const fixtures = [
    // name, weekly articles, successful 304s, target minutes
    ["quiet", 1, 0, 120], ["busy", 56, 7, 30], ["large", 56, 0, 60], ["burst", 160, 7, 15],
    ["new", 0, 7, 60], ["failed", 0, 7, 60], ["draining", 0, 0, 60], ["partial", 0, 0, 60],
    ["paid", 160, 0, 60], ["signal", 0, 7, 180], ["shard", 0, 0, 30], ["disabled", 0, 7, 45],
  ] as const;
  for (const [name, articles, cached] of fixtures) {
    const id = prefix + name;
    const config: Record<string, string> = name === "paid" ? { url: "https://r.jina.ai/https://example.org" } : { query: "from:example -filter:replies" };
    const cursor: Record<string, string | string[]> = name === "draining" ? { listingDone: ["v1"] } : { lastTweetId: "123" };
    await sql`INSERT INTO sources (id,name,kind,config,cursor,participation_mode,enabled,health,interval_minutes,next_fetch_at,created_at)
      VALUES (${id},${name},${name === "shard" ? "x_search" : name === "paid" ? "web_list" : "rss"},${sql.json(config)},${sql.json(cursor)},
        ${name === "signal" ? "hot_signal" : "editorial"},${name !== "disabled"},${name === "failed" ? "failing" : "ok"},45,'2100-01-01',
        now() - make_interval(days => ${name === "new" ? 1 : 8}))`;
    await sql`INSERT INTO fetch_runs (source_id,status,started_at,detail)
      SELECT ${id},'ok',now() - i * interval '1 hour',jsonb_build_object('notModified', i <= ${cached})
      FROM generate_series(1,${name === "partial" ? 6 : 8}::int) i`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at,backfill,processing_state)
      SELECT ${id} || i,${id},${id} || i,'https://example.org/' || i,'Test article',now(),now(),i=0,'analyzed'
      FROM generate_series(0,${articles}::int) i`;
  }
  await adaptIntervals();
  const rows = await sql`SELECT name, interval_minutes, next_fetch_at = '2100-01-01' AS unchanged FROM sources WHERE starts_with(id,${prefix})`;
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.name, r.interval_minutes])), Object.fromEntries(fixtures.map(([name,,, minutes]) => [name, minutes])));
  assert.ok(rows.every(r => r.unchanged));
  assert.equal((await adaptIntervals()).updated, 0);
});
