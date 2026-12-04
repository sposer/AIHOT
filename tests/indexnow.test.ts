import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { recordRun } from "@aihot/backend/jobs/queue";
import { submitIndexNow } from "@aihot/backend/operations/indexnow";

after(closeDb);

test("IndexNow previews, checkpoints accepted batches, retries the rejected tail and picks up later releases", async (t) => {
  const T = tag(), source = `indexnow-${T}`, id = `delayed-${T}`, job = `test.indexnow.${T}`;
  const story = randomUUID(), emptyStory = randomUUID();
  const now = new Date("2300-01-02T00:00:00Z"), release = new Date("2300-01-03T00:00:00Z");
  const prior = { since: "2300-01-01T00:00:00Z" };
  const previous = (await sql`SELECT * FROM settings WHERE key = 'indexnow.watermark'`)[0];
  const key = config.indexNowKey, enabled = config.indexNowSubmitEnabled;
  const watermark = async () => (await sql`SELECT value FROM settings WHERE key = 'indexnow.watermark'`)[0]?.value;
  const batches: string[][] = [];
  let rejectBatch = 1;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, "https://api.indexnow.org/indexnow");
    const { urlList } = JSON.parse(String(init.body)) as { urlList: string[] };
    batches.push(urlList.map((url) => new URL(url).pathname));
    return new Response(null, { status: batches.length === rejectBatch ? 429 : 202 });
  });
  try {
    await sql`INSERT INTO settings (key, value) VALUES ('indexnow.watermark', ${sql.json(prior)}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    // The batch boundary bisects ONE postgres microsecond, not a JS millisecond or a family.
    await sql`INSERT INTO reports (kind, scope, key, generated_at, window_start, window_end, content)
      SELECT 'daily', 'medical', (date '2300-01-01' + n)::text, '2300-01-01T12:00:00.123456Z', now(), now(), ${sql.json({ fixture: T })}
      FROM generate_series(0, 10000) n`;
    await sql`INSERT INTO sources (id, name, kind) VALUES (${source}, 'IndexNow test', 'rss')`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
      VALUES (${id}, ${source}, ${id}, 'https://example.org/delayed', 'Delayed', now(), now())`;
    await sql`INSERT INTO publications (article_id, source_id, channel, url, title, discovered_at, timeline_at, sort_at, updated_at, eligible, selected, indexable, visible_after)
      VALUES (${id}, ${source}, 'news', 'https://example.org/delayed', 'Delayed', now(), now(), now(), '2300-01-01T06:00Z', true, true, true, ${release})`;
    await sql`INSERT INTO stories (public_id, title, created_at, updated_at) VALUES
      (${story}, ${source}, '2300-01-01T06:00Z', '2300-01-01T06:00Z'), (${emptyStory}, ${source}, '2300-01-01T06:00Z', '2300-01-01T06:00Z')`;
    await sql`INSERT INTO facts (public_id, story_id, title) SELECT ${id}, id, 'Delayed' FROM stories WHERE public_id = ${story}`;
    await sql`INSERT INTO fact_articles (fact_id, article_id) SELECT id, ${id} FROM facts WHERE public_id = ${id}`;

    for (const [enabled, key] of [[false, "a".repeat(32)], [true, null]] as const) {
      config.indexNowSubmitEnabled = enabled; config.indexNowKey = key;
      assert.equal((await submitIndexNow(now)).status, "disabled");
      assert.deepEqual(await watermark(), prior);
    }
    assert.equal(batches.length, 0);
    config.indexNowSubmitEnabled = true; config.indexNowKey = "a".repeat(32);
    await assert.rejects(recordRun(job, () => submitIndexNow(now)), /429/);
    assert.equal((await sql`SELECT status FROM job_runs WHERE job = ${job}`)[0]?.status, "failed");
    assert.deepEqual(await watermark(), prior);

    rejectBatch = 3; // Accept batch one on retry, then reject batch two.
    await assert.rejects(submitIndexNow(now), /429/);
    assert.deepEqual(batches[1], batches[0]);
    assert.equal(batches[1]!.length, 10_000);
    assert.equal(batches[2]!.length, 1);
    assert.equal((await submitIndexNow(now)).urls, 1);
    assert.deepEqual(batches[3], batches[2]);
    const accepted = new Set([...batches[1]!, ...batches[3]!]);
    assert.equal(accepted.size, 10_001);
    assert.ok([...accepted].every((p) => p.startsWith("/daily/medical/")));
    const last = await watermark();
    assert.equal((await submitIndexNow(now)).status, "empty");
    assert.deepEqual(await watermark(), last);
    assert.equal((await submitIndexNow(release)).urls, 2);
    assert.deepEqual(batches[4]!.sort(), [`/items/${id}`, `/story/${story}`]);
  } finally {
    config.indexNowSubmitEnabled = enabled; config.indexNowKey = key;
    if (previous) await sql`UPDATE settings SET value = ${sql.json(previous.value)}, updated_at = ${previous.updated_at}, updated_by = ${previous.updated_by} WHERE key = 'indexnow.watermark'`;
    else await sql`DELETE FROM settings WHERE key = 'indexnow.watermark'`;
    await sql`DELETE FROM reports WHERE content->>'fixture' = ${T}`;
    await sql`DELETE FROM job_runs WHERE job = ${job}`;
    await sql`DELETE FROM facts WHERE public_id = ${id}`;
    await sql`DELETE FROM stories WHERE title = ${source}`;
    await sql`DELETE FROM articles WHERE source_id = ${source}`;
    await sql`DELETE FROM sources WHERE id = ${source}`;
  }
});
