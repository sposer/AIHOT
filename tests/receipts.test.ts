// Paid requests: an answer already received is reused, every request actually sent counts against the
// budget (retries of one logical request included), a lost answer is bought again at most once, and the
// valve stops calls before they are sent.
import { gate, Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { chatJson, ModelOutputError } from "@aihot/backend/providers/llm";
import { embeddingsAvailable } from "@aihot/backend/providers/embeddings";
import { BudgetExceededError, markStalePendingReceipts, paidRequest, ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { autoReleaseUnknownReceipts, releaseReceipt } from "@aihot/backend/admin/runs";
import { listBudgets } from "@aihot/backend/admin/settings";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { guardedFetch, RequestNotSentError } from "@aihot/backend/lib/http-fetch";

const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
let answer: (hit: number) => string = () => '{"ok":true}';
const provider = await stub((hit) => ({ id: `stub-${hit}`, choices: [{ message: { content: answer(hit) } }], usage }));
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";

const ask = (subject: string) =>
  chatJson({ model: "deepseek-flash", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) });

let savedBudget: { per_minute: number; per_hour: number; per_day: number } | undefined;
before(async () => {
  [savedBudget] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'deepseek'`;
});
after(async () => {
  if (savedBudget) await sql`UPDATE budgets SET per_minute = ${savedBudget.per_minute}, per_hour = ${savedBudget.per_hour}, per_day = ${savedBudget.per_day} WHERE service = 'deepseek'`;
  await provider.close();
  await stopBoss();
  await closeDb();
});

test("the migrations seed a budget for every paid service", async () => {
  const rows = await sql<{ service: string }[]>`SELECT service FROM budgets`;
  const services = new Set(rows.map((r) => r.service));
  for (const s of ["jina", "socialdata", "dajiala", "zhipu", "deepseek", "mimo", "dashscope"]) assert.ok(services.has(s), `no budget for ${s}`);
});

test("an answer already received is reused instead of bought again", async () => {
  answer = () => '{"ok":true}';
  const subject = `reuse-${tag()}`;
  const before = provider.hits();
  const first = await ask(subject);
  const second = await ask(subject);
  assert.equal(provider.hits() - before, 1);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, first.receiptId);
});

test("retries of unusable answers stop at the budget, and every request sent is counted", async () => {
  answer = () => "sorry, not json";
  const subject = `budget-${tag()}`;
  // Leave room for exactly two more requests in every window.
  const [c] = await sql<{ minute: number; hour: number; day: number }[]>`
    SELECT count(*) FILTER (WHERE started_at > now() - interval '1 minute')::int AS minute,
           count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour,
           count(*)::int AS day
    FROM receipt_attempts WHERE service = 'deepseek' AND origin = 'live' AND started_at > now() - interval '1 day'`;
  await sql`UPDATE budgets SET per_minute = ${c!.minute + 2}, per_hour = ${c!.hour + 2}, per_day = ${c!.day + 2} WHERE service = 'deepseek'`;

  const before = provider.hits();
  const outcomes: string[] = [];
  for (let i = 0; i < 5; i++) {
    // What a job retry does: the same logical request again.
    await ask(subject).then(
      () => outcomes.push("ok"),
      (error: unknown) => outcomes.push(error instanceof ModelOutputError ? "unusable" : error instanceof BudgetExceededError ? "budget" : String(error)),
    );
  }
  assert.equal(provider.hits() - before, 2, "requests sent");
  assert.deepEqual(outcomes, ["unusable", "unusable", "budget", "budget", "budget"]);
  const attempts = await sql<{ status: string; tokens: number }[]>`
    SELECT a.status, (a.usage->>'total_tokens')::int AS tokens
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id WHERE r.subject = ${subject} ORDER BY a.attempt`;
  assert.deepEqual(attempts.map((a) => a.tokens), [100, 100], "each attempt keeps its own usage");
});

test("with the valve off nothing is sent", async () => {
  config.modelCallsEnabled = false;
  try {
    const before = provider.hits();
    await assert.rejects(ask(`valve-${tag()}`));
    assert.equal(provider.hits(), before);
    process.env.DASHSCOPE_API_KEY = "test-key";
    assert.equal(embeddingsAvailable(), false);
  } finally {
    config.modelCallsEnabled = true;
    delete process.env.DASHSCOPE_API_KEY;
  }
});

test("a stale sweep rechecks pending status and cutoff after a competing writer commits", async () => {
  const t = tag();
  const ids: number[] = [];
  for (const key of ["saved", "retried", "stale"]) {
    const [r] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key, service, purpose, status, attempts, updated_at)
      VALUES (${`${key}-${t}`}, 'test', 'sweep', 'pending', 2, now() - interval '11 minutes') RETURNING id`;
    ids.push(r!.id);
    await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, status) VALUES (${r!.id}, 1, 'test', 'failed'), (${r!.id}, 2, 'test', 'pending')`;
  }
  let sweep: Promise<number> | undefined;
  try {
    await sql.begin(async tx => {
      await tx`UPDATE receipts SET status = 'received', response = '{"saved":true}' WHERE id = ${ids[0]}`;
      await tx`UPDATE receipt_attempts SET status = 'received' WHERE receipt_id = ${ids[0]} AND attempt = 2`;
      await tx`UPDATE receipts SET attempts = 3, updated_at = now() WHERE id = ${ids[1]}`;
      await tx`UPDATE receipt_attempts SET status = 'failed' WHERE receipt_id = ${ids[1]} AND attempt = 2`;
      await tx`INSERT INTO receipt_attempts (receipt_id, attempt, service, status) VALUES (${ids[1]}, 3, 'test', 'pending')`;
      sweep = markStalePendingReceipts();
      // Hold the competing writes until the sweep actually waits for this transaction's row lock.
      const deadline = Date.now() + 5000;
      while (!(await tx`SELECT 1 FROM pg_locks WHERE NOT granted AND transactionid = pg_current_xact_id()::xid`).length) {
        if (Date.now() > deadline) assert.fail("sweep did not reach the locked receipt");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    });
    assert.equal(await sweep, 1);
    const receipts = await sql`SELECT status, response FROM receipts WHERE id IN ${sql(ids)} ORDER BY id`;
    assert.deepEqual(receipts.map(r => [r.status, r.response]), [["received", { saved: true }], ["pending", null], ["unknown", null]]);
    const attempts = await sql`SELECT status FROM receipt_attempts WHERE receipt_id IN ${sql(ids)} ORDER BY receipt_id, attempt`;
    assert.deepEqual(attempts.map(r => r.status), ["failed", "received", "failed", "failed", "pending", "failed", "unknown"]);
  } finally {
    await sweep;
    await sql`DELETE FROM receipts WHERE id IN ${sql(ids)}`;
  }
});

for (const failed of [false, true]) test(`a released attempt's late ${failed ? "error" : "answer"} cannot displace its replacement's saved response`, async () => {
  const req = { service: "test", purpose: "late", identity: tag(), subject: tag() };
  const sent = gate();
  const finish = gate();
  const original = paidRequest(req, async () => {
    sent.open(); await finish.promise;
    if (failed) throw new Error("late failure");
    return { response: "old" };
  });
  try {
    await sent.promise;
    const [r] = await sql<{ id: number }[]>`UPDATE receipts SET updated_at = now() - interval '11 minutes' WHERE subject = ${req.subject} RETURNING id`;
    await assert.rejects(paidRequest(req, () => assert.fail("must not resend")), ReceiptUnknownError);
    await releaseReceipt(r!.id, { billed: true, note: "reconciled" }, "test");
    await paidRequest(req, async () => ({ response: "replacement" }));
    finish.open();
    const reused = { receiptId: r!.id, response: "replacement", reused: true };
    assert.deepEqual(await original, reused);
    assert.deepEqual(await paidRequest(req, () => assert.fail("unexpected repeat")), reused);
  } finally { finish.open(); await original; }
});

test("an unknown article stage resumes processing once, so a lost answer costs at most one repeat", async (t) => {
  const source = `lost-${tag()}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
    VALUES (${source}, 'Lost model answer', 'rss', 'T1', 'editorial', '2100-01-01')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.org/${source}`, title: "A model release",
    bodyText: "The model release includes benchmarks and prices.", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  // A service without a budget row: the budget tests above may have used up deepseek's.
  const req = { service: "invariant-unbudgeted", purpose: "score_article", subject: `article:${articleId}@1`, identity: { lost: tag() } };
  let sent = 0;
  const lost = () => {
    sent += 1;
    return Promise.reject(new Error("socket hang up after sending"));
  };
  const status = async () => (await sql<{ status: string }[]>`SELECT status FROM receipts WHERE subject = ${req.subject}`)[0]!.status;
  const age = () => sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE subject = ${req.subject}`;
  const block = () => sql`UPDATE articles SET processing_state = 'failed', processing_attempts = 2,
    processing_retry_at = now() + interval '1 hour', processing_error = 'unknown model answer' WHERE id = ${articleId}`;
  const article = async () => (await sql`SELECT processing_state, processing_attempts, processing_retry_at, processing_error,
    processing_queued_at IS NOT NULL AS queued FROM articles WHERE id = ${articleId}`)[0]!;
  const jobs = () => sql`SELECT data FROM pgboss.job WHERE name = ${QUEUES.analyze} AND data->>'articleId' = ${articleId}`;

  await assert.rejects(paidRequest(req, lost));
  await block();
  assert.equal(await status(), "unknown");
  assert.deepEqual(await autoReleaseUnknownReceipts(), { released: 0, requeued: 0 });
  assert.equal(await status(), "unknown", "not within half an hour");
  assert.equal((await article()).processing_state, "failed");

  await age();
  const blocked = await article();
  const boss = await getBoss();
  const send = boss.send.bind(boss);
  const crash = t.mock.method(boss, "send", async (...args: Parameters<typeof send>) => {
    await send(...args);
    throw new Error("interrupted after enqueue");
  });
  try {
    await assert.rejects(autoReleaseUnknownReceipts(), /interrupted after enqueue/);
    assert.equal(await status(), "unknown");
    const [attempt] = await sql`SELECT a.status FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id WHERE r.subject = ${req.subject}`;
    assert.equal(attempt!.status, "unknown");
    assert.deepEqual(await article(), blocked);
    assert.equal((await jobs()).length, 0, "even the inserted job rolls back");
  } finally { crash.mock.restore(); }
  assert.deepEqual(await autoReleaseUnknownReceipts(), { released: 1, requeued: 1 });
  assert.equal(await status(), "failed");
  assert.deepEqual({ ...await article() }, { processing_state: "new", processing_attempts: 0,
    processing_retry_at: null, processing_error: null, queued: true });
  assert.deepEqual((await jobs()).map(row => row.data), [{ articleId }]);
  assert.deepEqual(await autoReleaseUnknownReceipts(), { released: 0, requeued: 0 });
  assert.equal((await jobs()).length, 1, "release does not duplicate processing jobs");
  assert.equal(sent, 1, "release queues processing without buying another answer itself");
  await assert.rejects(paidRequest(req, lost));
  assert.equal(sent, 2, "one repeat after the release");
  await block();

  await age();
  assert.deepEqual(await autoReleaseUnknownReceipts(), { released: 0, requeued: 0 });
  assert.equal(await status(), "unknown", "a second loss waits for the admin");
  assert.equal((await article()).processing_state, "failed");
  await assert.rejects(paidRequest(req, lost), ReceiptUnknownError);
  assert.equal(sent, 2);

  // This old lost request can still be reconciled, but no longer owns the article's failure.
  await sql`UPDATE articles SET revision = revision + 1 WHERE id = ${articleId}`;
  const newer = await article();
  const [receipt] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE subject = ${req.subject}`;
  assert.equal((await releaseReceipt(receipt!.id, { billed: true, note: "reconciled" }, "test"))?.requeued, false);
  assert.deepEqual(await article(), newer);
  assert.equal((await jobs()).length, 1);
});

test("a paid request withheld by host cooldown stays retryable and releases its budget reservation", async (t) => {
  const service = `queue-${tag()}`;
  const request = { service, purpose: "invariant_test", subject: service, identity: { service } };
  const local = await stub((_hit, req) => req.url === "/cooldown" ? new Reply(429, {}, { "retry-after": "1" }) : { ok: true });
  const saved = { allowPrivate: config.allowPrivateNetworkFetch, retry: config.outboundRetryAfterMaxSeconds };
  config.allowPrivateNetworkFetch = true;
  config.outboundRetryAfterMaxSeconds = 1;
  try {
    await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day) VALUES (${service}, 1, 1, 1)`;
    await guardedFetch(`${local.url}/cooldown`, { route: "direct" });
    const call = async () => ({ response: JSON.parse((await guardedFetch(`${local.url}/paid`, { timeoutMs: 80, route: "direct" })).text()) });
    await assert.rejects(paidRequest(request, call), RequestNotSentError);
    assert.equal(local.hits(), 1, "only the request establishing cooldown was sent");
    const [receipt] = await sql<{ id: number; status: string }[]>`SELECT id, status FROM receipts WHERE subject = ${service}`;
    assert.equal(receipt!.status, "failed");
    const [attempt] = await sql<{ status: string }[]>`SELECT status FROM receipt_attempts WHERE receipt_id = ${receipt!.id}`;
    assert.equal(attempt!.status, "not_sent");
    const budget = (await listBudgets()).find((row) => row.service === service)!;
    assert.deepEqual([budget.used_hour, budget.used_day], [0, 0]);
    t.diagnostic(`before retry: paid sends=${local.hits() - 1}, receipt=${receipt!.status}, attempt=${attempt!.status}, budget=${budget.used_hour}/${budget.used_day}`);

    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const completed = await paidRequest(request, call);
    assert.equal(completed.receiptId, receipt!.id, "the logical request retries without an unknown-receipt release");
    assert.equal(local.hits(), 2);
    const attempts = await sql<{ status: string }[]>`SELECT status FROM receipt_attempts WHERE receipt_id = ${receipt!.id} ORDER BY attempt`;
    assert.deepEqual(attempts.map((row) => row.status), ["not_sent", "received"]);
    t.diagnostic(`after cooldown: paid sends=${local.hits() - 1}, attempts=${attempts.map((row) => row.status).join(",")}, same receipt=${completed.receiptId === receipt!.id}`);
    await assert.rejects(paidRequest({ ...request, identity: { service, another: true } }, call), BudgetExceededError);
    assert.equal(local.hits(), 2, "the sent retry consumes the single available budget slot");
  } finally {
    config.allowPrivateNetworkFetch = saved.allowPrivate;
    config.outboundRetryAfterMaxSeconds = saved.retry;
    await local.close();
    await sql`DELETE FROM budgets WHERE service = ${service}`;
  }
});
