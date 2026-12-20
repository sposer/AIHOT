import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test, type TestContext } from "node:test";
import { updateSource } from "@aihot/backend/admin/sources";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { BudgetExceededError, ProviderRejectedError } from "@aihot/backend/providers/receipts";
import { checkMpAccount, scheduleMpReconcile } from "@aihot/backend/sources/mp";

const id = `test-mp-reconcile-${tag()}`;
const previous = { lastCheckedAt: "2020-01-01T00:00:00.000Z", lastPostTime: 123 };
const dajiala = await stub((_hit, req) => {
  const { ghid } = JSON.parse(req.body);
  if (ghid === `${id}-busy`) return new Reply(503, {}, { "Retry-After": "7200" });
  if (ghid === `${id}-ok`) return { code: 0, data: [] };
  return { code: 104 };
});
process.env.DAJIALA_BASE_URL = dajiala.url;
process.env.DAJIALA_KEY = "test-key";
config.allowPrivateNetworkFetch = true;

let budget: { per_minute: number; per_hour: number; per_day: number };
before(async () => {
  [budget] = await sql<(typeof budget)[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'dajiala'`;
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 10000, per_day = 100000 WHERE service = 'dajiala'`;
});
after(async () => {
  await sql`UPDATE budgets SET ${sql(budget)} WHERE service = 'dajiala'`;
  await sql`DELETE FROM sources WHERE id IN ${sql([id, `${id}-long`, `${id}-budget`, `${id}-busy`])}`;
  await dajiala.close();
  await stopBoss();
  await closeDb();
});

async function account(sourceId: string, minutes: number) {
  await sql`INSERT INTO sources (id, name, kind, config, interval_minutes)
    VALUES (${sourceId}, 'MP fixture', 'mp_account', ${sql.json({ ghid: sourceId })}, ${minutes})`;
}

async function state(sourceId: string) {
  const [row] = await sql`SELECT cursor, fail_count, health, last_fetch_at, updated_at,
    extract(epoch FROM next_fetch_at - last_fetch_at)::int AS delay FROM sources WHERE id = ${sourceId}`;
  return row;
}

async function observeQueue(t: TestContext, sourceId: string) {
  const queued: string[] = [];
  t.mock.method(await getBoss(), "send", async (name: string, data: { sourceId: string; reason: string }) => {
    if (name === QUEUES.mpCheck && data.sourceId === sourceId) queued.push(data.reason);
    return null;
  });
  return queued;
}

test("reconciliation honours backoff, then uses the current interval after manual success and an admin edit", async (t) => {
  await account(id, 30);
  await sql`UPDATE sources SET cursor = ${sql.json(previous)}, fail_count = 1 WHERE id = ${id}`;
  assert.equal((await checkMpAccount(id, "schedule")).status, "failed");
  const failed = await state(id);
  assert.deepEqual(failed.cursor, previous);
  assert.deepEqual([failed.fail_count, failed.delay], [2, 90 * 60]);

  const queued = await observeQueue(t, id);
  await scheduleMpReconcile(new Date(failed.last_fetch_at.getTime() + 15 * 60_000));
  assert.deepEqual(queued, []);
  await scheduleMpReconcile(new Date(failed.last_fetch_at.getTime() + 91 * 60_000));
  assert.deepEqual(queued, ["schedule"]);

  await sql`UPDATE sources SET config = ${sql.json({ ghid: `${id}-ok` })} WHERE id = ${id}`;
  assert.equal((await checkMpAccount(id, "manual")).status, "ok");
  const ok = await state(id);
  assert.deepEqual([ok.fail_count, ok.delay], [0, 30 * 60]);
  assert.ok(Date.parse(ok.cursor.lastCheckedAt) > Date.parse(previous.lastCheckedAt));
  await updateSource(id, { patch: { interval_minutes: 10 }, version: ok.updated_at.toISOString() }, "test");
  const checked = Date.parse(ok.cursor.lastCheckedAt);
  await scheduleMpReconcile(new Date(checked + 10 * 60_000));
  assert.deepEqual(queued, ["schedule"], "the current interval must have elapsed");
  await scheduleMpReconcile(new Date(checked + 15 * 60_000));
  assert.deepEqual(queued, ["schedule", "schedule"], "the old 30-minute deadline no longer applies");

  await sql`UPDATE sources SET config = ${sql.json({ ghid: id })} WHERE id = ${id}`;
  assert.equal((await checkMpAccount(id, "schedule")).status, "failed");
  assert.equal((await state(id)).delay, 20 * 60, "the new backoff does not inherit the old success deadline");
});

test("a failed first check never shortens a paid interval longer than the backoff cap", async () => {
  const sourceId = `${id}-long`;
  await account(sourceId, 720);
  assert.equal((await checkMpAccount(sourceId, "schedule")).status, "failed");
  const failed = await state(sourceId);
  assert.deepEqual([failed.cursor, failed.delay], [null, 720 * 60]);
});

test("a stopped budget defers reconciliation without sending or penalising the account", async () => {
  const sourceId = `${id}-budget`;
  await account(sourceId, 30);
  const hits = dajiala.hits();
  await sql`UPDATE budgets SET per_minute = 0 WHERE service = 'dajiala'`;
  try {
    await assert.rejects(checkMpAccount(sourceId, "schedule"), BudgetExceededError);
    const failed = await state(sourceId);
    assert.deepEqual([failed.fail_count, failed.health, failed.delay], [0, "unknown", 3600]);
    assert.equal(dajiala.hits(), hits);
  } finally {
    await sql`UPDATE budgets SET per_minute = 1000 WHERE service = 'dajiala'`;
  }
});

test("a retryable rejection keeps queue retry semantics and extends reconciliation to Retry-After", async (t) => {
  const sourceId = `${id}-busy`;
  await account(sourceId, 30);
  config.outboundRetryAfterMaxSeconds = 7200;
  await assert.rejects(checkMpAccount(sourceId, "schedule"), ProviderRejectedError);
  const failed = await state(sourceId);
  assert.deepEqual([failed.fail_count, failed.health, failed.delay], [0, "unknown", 7200]);
  const queued = await observeQueue(t, sourceId);
  await scheduleMpReconcile(new Date(failed.last_fetch_at.getTime() + 90 * 60_000));
  assert.deepEqual(queued, [], "a soft failure still blocks reconciliation during Retry-After");
  await scheduleMpReconcile(new Date(failed.last_fetch_at.getTime() + 121 * 60_000));
  assert.deepEqual(queued, ["schedule"]);
});
