// Ops alerts reach the site owner: a problem is announced once, repeated no more than its level allows
// (hourly for reader impact), closed with one recovery message; entries from before the levels existed
// close without a message.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { checkAlerts, collectFindings } from "@aihot/backend/operations/alerts";

const T = tag();
const SOURCE = `test-alerts-${T}`;
let saved: { key: string; value: unknown }[] = [];
const ids: string[] = [];

before(async () => {
  process.env.FEISHU_INTERNAL_ENABLED = "false";
  await getBoss(); // collectFindings reads the job tables
  saved = await sql`SELECT key, value FROM settings WHERE key IN ('alerts.state', 'heartbeat.worker')`;
  await sql`DELETE FROM settings WHERE key = 'heartbeat.worker'`;
  await sql`INSERT INTO sources (id, name, kind, next_fetch_at) VALUES (${SOURCE}, 'Test alerts', 'rss', '2100-01-01')`;
  // Ten new articles that have waited three hours: new content is stuck, readers see nothing new.
  for (let i = 0; i < 10; i++) {
    const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-${i}`, title: `stuck ${i}`, bodyStatus: "none", via: "fetch" } as never);
    ids.push(articleId);
  }
  await sql`UPDATE articles SET discovered_at = now() - interval '3 hours', processing_state = 'new' WHERE id IN ${sql(ids)}`;
});
after(async () => {
  await sql`DELETE FROM articles WHERE source_id = ${SOURCE}`;
  await sql`DELETE FROM sources WHERE id = ${SOURCE}`;
  await sql`DELETE FROM settings WHERE key = 'alerts.state'`;
  for (const s of saved) await sql`INSERT INTO settings (key, value, updated_by) VALUES (${s.key}, ${sql.json(s.value as never)}, 'test') ON CONFLICT (key) DO NOTHING`;
  await stopBoss();
  await closeDb();
});

test("an outage is announced once, repeated hourly, and closed with one recovery", async () => {
  process.env.COLLECT_ENABLED = "true";
  process.env.MODEL_CALLS_ENABLED = "true";
  const t0 = Date.now();
  await sql`INSERT INTO settings (key, value, updated_by) VALUES ('alerts.state', ${sql.json({ "receipts.unknown": { title: "付费请求结果未知", since: new Date(t0 - 86400_000).toISOString(), sentAt: new Date(t0 - 3600_000).toISOString() } })}, 'test')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const stuck = (sent: string[]) => sent.filter((k) => k.startsWith("content.process"));

  let r = await checkAlerts(t0);
  assert.deepEqual(stuck(r.sent), ["content.process"]);
  assert.ok(!r.sent.some((k) => k.startsWith("receipts.unknown")), "an entry from before the levels closes silently");
  assert.ok(!r.open.includes("receipts.unknown"));
  r = await checkAlerts(t0 + 50 * 60_000);
  assert.deepEqual(stuck(r.sent), [], "no repeat within the hour");
  r = await checkAlerts(t0 + 61 * 60_000);
  assert.deepEqual(stuck(r.sent), ["content.process"], "hourly reminder while it lasts");

  await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id IN ${sql(ids)}`;
  r = await checkAlerts(t0 + 70 * 60_000);
  assert.deepEqual(stuck(r.sent), ["content.process:recovered"]);
  r = await checkAlerts(t0 + 80 * 60_000);
  assert.deepEqual(stuck(r.sent), []);
});

test("quiet collection escalates on widespread failures or expired successes and closes when new content arrives", async (t) => {
  const overrides = { COLLECT_ENABLED: "true", MODEL_CALLS_ENABLED: "false", COLLECT_KINDS: "rss", COLLECT_SKIP_JINA: "true" };
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const t0 = Date.now() + 2 * 86400_000;
  const window = 6 * 3600_000;
  const second = `${SOURCE}-mp`;
  const failed = `${SOURCE}-failed`;
  const excluded = `${SOURCE}-web`;
  const jina = `${SOURCE}-jina`;
  const paused = await sql<{ id: string }[]>`UPDATE sources SET enabled = false WHERE enabled AND id <> ${SOURCE} RETURNING id`;
  t.after(async () => {
    if (paused.length) await sql`UPDATE sources SET enabled = true WHERE id IN ${sql(paused.map((s) => s.id))}`;
    await sql`UPDATE articles SET discovered_at = now() - interval '3 hours' WHERE id = ${ids[0]}`;
    await sql`UPDATE sources SET last_fetch_at = NULL, last_ok_at = NULL WHERE id = ${SOURCE}`;
    await sql`DELETE FROM sources WHERE id IN ${sql([second, failed, excluded, jina])}`;
  });
  await sql`DELETE FROM settings WHERE key = 'alerts.state'`;
  await sql`INSERT INTO sources (id, name, kind, config, last_fetch_at, last_error) VALUES
            (${second}, 'Independent MP', 'mp_account', '{}', NULL, NULL),
            (${failed}, 'Failed', 'rss', '{}', ${new Date(t0)}, 'timeout'),
            (${excluded}, 'Excluded kind', 'web_list', '{}', NULL, NULL),
            (${jina}, 'Skipped Jina', 'rss', '{"url":"https://r.jina.ai/https://example.com/"}', NULL, NULL)`;
  const success = async (at: number) => {
    await sql`UPDATE sources SET last_fetch_at = ${new Date(at)}, last_ok_at = ${new Date(at)}, last_error = NULL
              WHERE id IN ${sql([SOURCE, second])}`;
  };
  const finding = async (at: number) => (await collectFindings(at)).find((f) => f.key === "content.collect");
  const sent = async (at: number) => (await checkAlerts(at)).sent.filter((key) => key.startsWith("content.collect"));

  await success(t0);
  await sql`UPDATE articles SET discovered_at = ${new Date(t0 - window)} WHERE id = ${ids[0]}`;
  assert.equal(await finding(t0), undefined, "exactly six hours is not overdue");
  // RSS + MP succeed out of three. Omitting MP or including either excluded source loses the majority.
  assert.equal((await finding(t0 + 1))?.level, "today", "count independent MP but exclude filtered kinds and Jina");
  assert.deepEqual(await sent(t0 + 1), ["content.collect"]);

  const later = t0 + 10 * 60_000;
  await sql`UPDATE sources SET last_fetch_at = ${new Date(later)}, last_error = 'timeout' WHERE id = ${second}`;
  assert.equal((await finding(later))?.level, "now", "one healthy source cannot mask widespread failures");
  assert.deepEqual(await sent(later), ["content.collect"], "escalation bypasses the reminder cooldown");
  await success(later + 1);
  assert.deepEqual(await sent(later + 1), ["content.collect"], "downgrade is not recovery");
  assert.deepEqual(await sent(later + window + 1), [], "success at the window boundary still counts");
  assert.equal((await finding(later + window + 2))?.level, "now", "no recent success");
  assert.deepEqual(await sent(later + window + 2), ["content.collect"]);

  await sql`UPDATE articles SET discovered_at = ${new Date(later + window + 3)} WHERE id = ${ids[0]}`;
  assert.deepEqual(await sent(later + window + 3), ["content.collect:recovered"]);
  assert.deepEqual(await sent(later + window + 4), []);
});
