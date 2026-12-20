// Collection run for one source: fetch listing → filter → store material → enqueue processing.
// A failed fetch never advances the success cursor; the source's health reflects consecutive failures.
import { ENABLED_DOMAIN_KEYS } from "@aihot/contracts/taxonomy";
import { config } from "../config.ts";
import { sql, type Db } from "../db.ts";
import { shortHash } from "../lib/ids.ts";
import { identityKeyFor, upsertMaterial } from "../content/materials.ts";
import { createFetchTrace, summarizeFetchTrace, withFetchTrace, type FetchTrace } from "../lib/http-fetch.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { queueProcessing } from "../jobs/content.ts";
import { BudgetExceededError } from "../providers/receipts.ts";
import { fetchRss } from "./rss.ts";
import { allowed, fetchDetail, readWebList, type DetailNeed } from "./web-list.ts";
import { unsupportedConfig } from "./config-keys.ts";
import { readJsonList } from "./json-list.ts";
import { fetchXSearch, planXShards, readXSearch, shardHandle, shardQuery, SHARDABLE_SQL, tweetToCandidate, type XBacklog, type XRead } from "./x.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";

export interface CollectResult {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  created: number;
  revised: number;
  error?: string;
}

const MAX_ITEMS_PER_RUN = 60;

// decision: share one source-run projection; not assemble summaries in each collector because HTTP
// and Retry-After fields must keep the same meaning across source kinds.
export function observedRunDetail(detail: Record<string, unknown> | null, trace: FetchTrace): Record<string, unknown> | null {
  const http = summarizeFetchTrace(trace);
  if (!detail && !http) return null;
  return {
    ...(http?.retryAfterSeconds !== null && http?.retryAfterSeconds !== undefined ? { retryAfterSeconds: http.retryAfterSeconds } : {}),
    ...(detail ?? {}),
    ...(http ? { http } : {}),
  };
}

// decision: treat Retry-After as a minimum delay layered on the existing failure backoff; not a
// replacement because a short remote hint must not erase protection from consecutive failures.
function failedRetryAfter(error: unknown, trace: FetchTrace): number | null {
  const reported = error instanceof BudgetExceededError
    ? error.retryAfterSeconds
    : error instanceof FetchError && error.retryAfterSeconds !== null
      ? error.retryAfterSeconds
      : summarizeFetchTrace(trace)?.retryAfterSeconds ?? null;
  return reported !== null && Number.isFinite(reported)
    ? Math.min(86_400, Math.max(1, Math.ceil(reported)))
    : null;
}

async function runBounded<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const at = next++;
      if (at >= items.length) return;
      await work(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, limit)) }, worker));
}

export function noiseFiltered(c: Candidate, source: SourceRow): boolean {
  const f = source.config.ingestNoiseFilter;
  const cats: string[] = c.categories ?? [];
  if (source.config.denyCategories?.some((d: string) => cats.includes(d))) return true;
  if (source.config.allowCategories?.length && !source.config.allowCategories.some((a: string) => cats.includes(a))) return true;
  if (!f) return false;
  // Case-insensitive: the exemption "agent" keeps "Agent" (words in the lists are lower case).
  const has = (text: string, words: string[] | undefined) => (words ?? []).some((k) => text.includes(k.toLowerCase()));
  const title = c.title.toLowerCase();
  const hay = `${title}\n${(c.excerpt ?? "").toLowerCase()}`;
  if (has(hay, f.keepIfMatches)) return false;
  return has(title, f.dropMarkersTitleOnly) || has(hay, f.dropMarkers);
}

function rewriteUrl(c: Candidate, source: SourceRow): Candidate {
  const rw = source.config.itemUrlPrefixRewrite;
  if (rw?.from && rw?.to && c.url.startsWith(rw.from)) return { ...c, url: rw.to + c.url.slice(rw.from.length) };
  return c;
}

/** Empty source coverage is unspecified, not an article-domain fallback. */
export function collectionCondition() {
  return ENABLED_DOMAIN_KEYS.length
    ? sql`(cardinality(domains) = 0 OR domains && ${[...ENABLED_DOMAIN_KEYS]}::text[])`
    : sql`false`;
}

async function loadSource(id: string): Promise<(SourceRow & { coverageEnabled: boolean }) | null> {
  const [s] = await sql<(SourceRow & { coverageEnabled: boolean })[]>`
    SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count,
           ${collectionCondition()} AS "coverageEnabled"
    FROM sources WHERE id = ${id}`;
  return s ?? null;
}

/** Match the write path: global identity first, source-local feed ID only on a miss. */
async function storedTitles(candidates: Candidate[], sourceId: string): Promise<Map<Candidate, string>> {
  const known = new Map<Candidate, string>();
  if (!candidates.length) return known;
  const keys = new Map(candidates.map((c) => [listingKey(c, sourceId), c]));
  const rows = await sql<{ identity_key: string; title: string }[]>`
    SELECT identity_key, title FROM articles WHERE identity_key IN ${sql([...keys.keys()])}`;
  for (const row of rows) known.set(keys.get(row.identity_key)!, row.title);
  const missing = candidates.filter((c) => c.feedEntryId && !known.has(c));
  if (missing.length) {
    const matches = await sql<{ feed_id: string; title: string }[]>`
      SELECT DISTINCT ON (feed_id) coalesce(raw->>'guid', raw->>'id') AS feed_id, title FROM articles
      WHERE source_id = ${sourceId} AND coalesce(raw->>'guid', raw->>'id') IN ${sql(missing.map((c) => c.feedEntryId!))}
      ORDER BY feed_id, discovered_at, id`;
    const byFeed = new Map(matches.map((r) => [r.feed_id, r.title]));
    for (const c of missing) if (byFeed.has(c.feedEntryId!)) known.set(c, byFeed.get(c.feedEntryId!)!);
  }
  return known;
}

const DAY_MS = 86_400_000;
/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
const needsTitle = (title: string) => title.length > 100 || /^(read more|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());

const listingKey = (c: Candidate, sourceId: string) => identityKeyFor({ ...c, sourceId, via: "fetch" });
const baselineKey = (c: Candidate, sourceId: string) => shortHash(c.feedEntryId ? `feed:${c.feedEntryId}` : listingKey(c, sourceId), 32);

/** Consume a listing in bounded polls. Cursor edits commit only after the selected items are stored. */
function listingWindow(candidates: Candidate[], source: SourceRow, cursor: Record<string, unknown>, firstImport: boolean): Candidate[] {
  // A featured card and its list entry represent one eligible item, even across slice boundaries.
  const seen = new Set<string>();
  candidates = candidates.filter((c) => {
    const key = listingKey(c, source.id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const baseline = new Set<string>(source.cursor?.baselinePending ?? []);
  let selected = candidates;
  if (firstImport) {
    const limit = Math.min(MAX_ITEMS_PER_RUN, Math.max(0, Number(source.config._aihot?.initialBackfillLimit ?? 30)));
    const cutoff = Date.now() - Number(source.config._aihot?.initialBackfillMonths ?? 12) * 30 * DAY_MS;
    selected = candidates.filter((c) => !c.publishedAt || c.publishedAt.getTime() >= cutoff).slice(0, limit);
    // X's first-page watermark already covers the baseline. Ordinary listings may show it again,
    // even without dates or in a different order; only these identities are backfill on later polls.
    if (source.kind !== "x_search" && selected.length < candidates.length) {
      for (const c of candidates) baseline.add(baselineKey(c, source.id));
    }
  } else if (source.kind !== "x_search" && (candidates.length > MAX_ITEMS_PER_RUN || cursor.listingDone)) {
    // decision: remember consumed versions only while draining an oversized listing; not a numeric
    // offset because additions, reordering and edits between polls would skip unseen content.
    const done = new Set<string>(source.cursor?.listingDone ?? []);
    const retained = new Set<string>();
    selected = [];
    let partial = false;
    for (const c of candidates) {
      const version = shortHash(JSON.stringify([listingKey(c, source.id), c.feedEntryId, c.title, c.excerpt, c.bodyText]), 32);
      if (!done.has(version)) {
        if (selected.length === MAX_ITEMS_PER_RUN) { partial = true; continue; }
        selected.push(c);
      }
      retained.add(version);
    }
    if (partial) cursor.listingDone = [...retained];
    else delete cursor.listingDone;
  }
  if (baseline.size) {
    for (const c of selected) {
      if (baseline.delete(baselineKey(c, source.id))) c.backfill = "first-import";
    }
    if (baseline.size) cursor.baselinePending = [...baseline];
    else delete cursor.baselinePending;
  }
  return selected;
}

async function store(sourceId: string, candidates: Candidate[], backfill: string | null, db?: Db): Promise<{ created: number; revised: number }> {
  let created = 0;
  let revised = 0;
  for (const c of candidates) {
    const material = { ...c, sourceId, via: "fetch" as const, backfill: backfill ?? c.backfill };
    const res = await upsertMaterial(material, db);
    if (res.created) created += 1;
    if (res.revised) revised += 1;
    // Extraction first when the source wants full text and none came with the listing, else analysis.
    if (res.created || res.revised) await queueProcessing(res.articleId, { db });
  }
  return { created, revised };
}

export async function collectSource(sourceId: string, opts: { force?: boolean } = {}): Promise<CollectResult> {
  const source = await loadSource(sourceId);
  if (!source) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "missing" };
  if ((!source.enabled || !source.coverageEnabled) && !opts.force) return { sourceId, status: "skipped", found: 0, created: 0, revised: 0, error: "paused" };
  if (source.kind === "mp_account" || source.kind === "external") {
    // WeChat accounts are reconciled by the mp job; external sources only receive reports.
    return { sourceId, status: "skipped", found: 0, created: 0, revised: 0 };
  }

  const [run] = await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id) VALUES (${sourceId}) RETURNING id`;
  const trace = createFetchTrace();
  return withFetchTrace(trace, () => collectLoadedSource(sourceId, source, run!.id, opts, trace));
}

async function collectLoadedSource(sourceId: string, source: SourceRow, runId: number, opts: { force?: boolean }, trace: FetchTrace): Promise<CollectResult> {
  const firstImport = !source.cursor?.initializedAt;
  let created = 0;
  let revised = 0;
  let found = 0;
  try {
    // A config entry this kind does not implement fails the run, visibly, instead of being ignored.
    const unsupported = unsupportedConfig(source.kind, source.config);
    if (unsupported.length) throw new FetchError(`unsupported config: ${unsupported.join(", ")}`);
    let candidates: Candidate[];
    const nextCursor: Record<string, unknown> = { ...(source.cursor ?? {}) };
    let detail: Record<string, unknown> | null = null;
    const validatorKey = source.kind === "rss" ? "rss" : source.kind === "web_list" ? "web" : source.kind === "json_list" ? "json" : null;
    if (validatorKey) {
      const read = await (validatorKey === "rss" ? fetchRss : validatorKey === "web" ? readWebList : readJsonList)(source, opts);
      candidates = read.candidates;
      if (read.validator) nextCursor[validatorKey] = read.validator;
      else delete nextCursor[validatorKey];
      if (read.notModified) detail = { notModified: true, httpStatus: 304 };
    } else {
      const x = await fetchXSearch(source);
      candidates = x.candidates;
      if (x.lastId) nextCursor.lastTweetId = x.lastId;
      // A search longer than one run keeps its position for the next runs (shown in the admin).
      if (x.backlog.length) nextCursor.xBacklog = x.backlog;
      else delete nextCursor.xBacklog;
      detail = { pages: x.pages, truncated: x.truncated, backlog: x.backlog.length, backlogPages: x.backlogPages, dropped: x.dropped };
    }
    found = candidates.length;
    candidates = candidates.filter((c) => allowed(c.url, source)).map((c) => rewriteUrl(c, source)).filter((c) => !noiseFiltered(c, source));
    if (source.config.sortByPublishedAt) candidates.sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));

    candidates = listingWindow(candidates, source, nextCursor, firstImport);
    if (validatorKey && (firstImport || nextCursor.listingDone)) delete nextCursor[validatorKey];

    // Detail pages only for material we have not seen (bounded per run), and only for what the listing lacks.
    const d = source.config.detail;
    const detailTasks: Array<{ candidate: Candidate; need: DetailNeed }> = [];
    if (d) {
      const known = await storedTitles(candidates, sourceId);
      const detailBudget = Math.max(0, Number(d.maxFetches ?? 0) || 0);
      for (const candidate of candidates) {
        // Listing dates the source marks unreliable are dropped; the detail page's rule decides.
        if (d.publishedAtAuthoritative === true) candidate.publishedAt = null;
        const stored = known.get(candidate);
        if (stored !== undefined) {
          // The listing's own rendering must not revise a detail title back.
          if (d.titleSelector || d.titleRegex) candidate.title = stored;
          continue;
        }
        if (detailTasks.length >= detailBudget) continue;
        const need: DetailNeed = {
          date: !candidate.publishedAt || d.upgradeDatePrecision === true,
          title: !!(d.titleSelector || d.titleRegex) && (d.titleAuthoritative === true || needsTitle(candidate.title)),
          summary: !!d.summarySelector && !candidate.excerpt,
          body: source.participation_mode === "editorial" && !candidate.bodyText && (!candidate.bodyStatus || candidate.bodyStatus === "pending"),
        };
        if (!need.date && !need.title && !need.summary) continue;
        detailTasks.push({ candidate, need });
      }
    }

    // decision: run only the preselected detail budget through bounded workers; not Promise.all over
    // every candidate because that would exceed both the source budget and the origin request limit.
    await runBounded(detailTasks, config.detailFetchConcurrency, async ({ candidate, need }) => {
      try {
        const got = await fetchDetail(candidate.url, source, need);
        if (got.title) candidate.title = got.title;
        if (got.summary) candidate.excerpt = got.summary;
        // The same Readability path as extraction, using bytes already fetched for the detail rules.
        // A confirmed body enters through normal material revisions and skips the redundant fetch job.
        if (got.body) {
          candidate.bodyHtml = got.body.html;
          candidate.bodyText = got.body.text;
          candidate.bodyStatus = "ok";
          if (!candidate.media?.length) candidate.media = got.body.images;
        }
        // A date-only listing value gives way to the detail page's time on the same day.
        if (got.publishedAt && (!candidate.publishedAt || Math.abs(got.publishedAt.getTime() - candidate.publishedAt.getTime()) < DAY_MS)) candidate.publishedAt = got.publishedAt;
      } catch {
        // detail is best effort
      }
    });

    ({ created, revised } = await store(sourceId, candidates, firstImport ? "first-import" : null));

    if (firstImport) nextCursor.initializedAt = new Date().toISOString();
    nextCursor.lastOkAt = new Date().toISOString();
    const successfulRetry = summarizeFetchTrace(trace)?.retryAfterSeconds ?? null;
    await sql`
      UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
        health = 'ok', cursor = ${sql.json(nextCursor as never)}, updated_at = now(),
        next_fetch_at = now() + GREATEST(
          make_interval(mins => interval_minutes),
          make_interval(secs => coalesce(${successfulRetry}::int, 0))
        )
      WHERE id = ${sourceId}`;
    const recordedDetail = observedRunDetail(detail, trace);
    await sql`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${found}, new_count = ${created},
                detail = ${recordedDetail ? sql.json(recordedDetail as never) : null} WHERE id = ${runId}`;
    return { sourceId, status: "ok", found, created, revised };
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    const budget = error instanceof BudgetExceededError;
    const retryAfterSeconds = failedRetryAfter(error, trace);
    await sql`
      UPDATE sources SET last_fetch_at = now(),
        fail_count = CASE WHEN ${budget} THEN fail_count ELSE fail_count + 1 END,
        last_error = ${message},
        health = CASE WHEN ${budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
        next_fetch_at = now() + GREATEST(
          CASE
            WHEN ${budget} THEN interval '15 minutes'
            ELSE make_interval(mins => LEAST(interval_minutes * (fail_count + 2), 360))
          END,
          make_interval(secs => coalesce(${retryAfterSeconds}::int, 0))
        ),
        updated_at = now()
      WHERE id = ${sourceId}`;
    const recordedDetail = observedRunDetail(retryAfterSeconds === null ? null : { retryAfterSeconds }, trace);
    await sql`UPDATE fetch_runs SET status = 'failed', finished_at = now(), found_count = ${found}, new_count = ${created}, error = ${message},
                detail = ${recordedDetail ? sql.json(recordedDetail as never) : null} WHERE id = ${runId}`;
    return { sourceId, status: "failed", found, created, revised, error: message };
  }
}

/** X ids begin with their millisecond timestamp (since 2010-11-04): the smallest id of a post made at `ms`. */
const xIdAt = (ms: number) => (BigInt(Math.max(0, ms - 1288834974657)) << 22n);

/**
 * Where an account's posts are known to be read up to. A quiet account's newest post can be months
 * old, but its last successful check read everything up to then; bounding a shard's search by the
 * post alone would re-read months of the other accounts' posts. Ten minutes before the check allows
 * for posts that reach the search late.
 */
function coveredTo(m: SourceRow): bigint {
  const own = BigInt(m.cursor!.lastTweetId);
  const checked = Date.parse(String(m.cursor?.lastOkAt ?? ""));
  if (!Number.isFinite(checked)) return own;
  const byTime = xIdAt(checked - 10 * 60_000);
  return byTime > own ? byTime : own;
}

/** Minutes between reads of a shard: editorial accounts every half hour, hot-signal accounts hourly. */
const X_SHARD_MINUTES: Record<string, number> = { editorial: 30, hot_signal: 60 };
const shardMinutes = (mode: string) => X_SHARD_MINUTES[mode] ?? 60;

/**
 * One search for a shard of X accounts (planXShards). Each post goes to the source whose handle wrote
 * it, and every account keeps its own fetch run, health and cursor. The oldest watermark bounds the
 * search, so no account misses a post (the others only see posts they already have again); afterwards
 * every account is covered up to the newest post the search saw, and the stretches still unread are
 * kept in each account's cursor, so they survive a change of shards.
 */
export async function collectXShard(key: string, sourceIds: string[]): Promise<{ key: string; status: "ok" | "failed" | "skipped"; accounts: number; found: number; created: number; error?: string }> {
  const members = (
    await sql<SourceRow[]>`
      SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
      FROM sources WHERE id IN ${sql(sourceIds)} AND ${collectionCondition()} ORDER BY id`
  ).filter((m) => m.enabled && shardHandle(m));
  if (members.length === 0) return { key, status: "skipped", accounts: 0, found: 0, created: 0 };
  const minutes = shardMinutes(members[0]!.participation_mode);
  const runs = new Map<string, number>();
  for (const m of members) runs.set(m.id, (await sql<{ id: number }[]>`INSERT INTO fetch_runs (source_id) VALUES (${m.id}) RETURNING id`)[0]!.id);

  const since = members.map(coveredTo).reduce((a, b) => (b < a ? b : a));
  const backlog: XBacklog[] = [];
  const stretches = new Set<string>();
  for (const m of members) {
    for (const b of (Array.isArray(m.cursor?.xBacklog) ? m.cursor.xBacklog : []) as XBacklog[]) {
      if (!stretches.has(`${b.query} ${b.next}`)) backlog.push(b);
      stretches.add(`${b.query} ${b.next}`);
    }
  }
  const trace = createFetchTrace();
  const failMember = async (m: SourceRow, error: unknown, found: number) => {
    const message = String(error instanceof Error ? error.message : error).slice(0, 1000);
    const budget = error instanceof BudgetExceededError;
    const retryAfterSeconds = failedRetryAfter(error, trace);
    const failureDetail = observedRunDetail({ shard: key, accounts: members.length, ...(retryAfterSeconds === null ? {} : { retryAfterSeconds }) }, trace)!;
    await sql.begin(async (tx) => {
      await tx`
        UPDATE sources SET last_fetch_at = now(),
          fail_count = CASE WHEN ${budget} THEN fail_count ELSE fail_count + 1 END,
          last_error = ${message},
          health = CASE WHEN ${budget} THEN health WHEN fail_count + 1 >= 5 THEN 'failing' ELSE 'degraded' END,
          next_fetch_at = now() + GREATEST(
            CASE
              WHEN ${budget} THEN interval '15 minutes'
              ELSE make_interval(mins => LEAST(${minutes} * (fail_count + 2), 360))
            END,
            make_interval(secs => coalesce(${retryAfterSeconds}::int, 0))
          ),
          updated_at = now()
        WHERE id = ${m.id}`;
      await tx`UPDATE fetch_runs SET status = 'failed', finished_at = now(), found_count = ${found}, error = ${message}, detail = ${tx.json(failureDetail as never)} WHERE id = ${runs.get(m.id)!}`;
    });
    return message;
  };
  let read: XRead;
  try {
    read = await withFetchTrace(trace, () => readXSearch(shardQuery(members.map((m) => shardHandle(m)!)), { lastId: String(since), backlog, subject: `x-shard:${key}` }));
  } catch (error) {
    let message = "";
    for (const m of members) message = await failMember(m, error, 0);
    return { key, status: "failed", accounts: members.length, found: 0, created: 0, error: message };
  }

  const successfulRetry = summarizeFetchTrace(trace)?.retryAfterSeconds ?? null;
  const detail = observedRunDetail({ shard: key, accounts: members.length, pages: read.pages, truncated: read.truncated, backlog: read.backlog.length, backlogPages: read.backlogPages, dropped: read.dropped }, trace)!;
  let found = 0;
  let created = 0;
  let failure: string | null = null;
  for (const m of members) {
    const handle = shardHandle(m)!.toLowerCase();
    const mine = read.tweets.filter((t) => t.user.screen_name.toLowerCase() === handle);
    found += mine.length;
    try {
      created += await sql.begin(async (tx) => {
        const stored = await store(m.id, mine.map(tweetToCandidate).map((c) => rewriteUrl(c, m)).filter((c) => !noiseFiltered(c, m)), null, tx);
        const own = String(m.cursor!.lastTweetId);
        const cursor: Record<string, unknown> = { ...m.cursor, lastTweetId: read.lastId && BigInt(read.lastId) > BigInt(own) ? read.lastId : own, lastOkAt: new Date().toISOString() };
        if (read.backlog.length) cursor.xBacklog = read.backlog;
        else delete cursor.xBacklog;
        await tx`
          UPDATE sources SET last_fetch_at = now(), last_ok_at = now(), fail_count = 0, last_error = NULL,
            health = 'ok', cursor = ${tx.json(cursor as never)}, interval_minutes = ${minutes}, updated_at = now(),
            next_fetch_at = now() + GREATEST(make_interval(mins => ${minutes}), make_interval(secs => coalesce(${successfulRetry}::int, 0)))
          WHERE id = ${m.id}`;
        await tx`UPDATE fetch_runs SET status = 'ok', finished_at = now(), found_count = ${mine.length}, new_count = ${stored.created},
                  detail = ${tx.json(detail as never)} WHERE id = ${runs.get(m.id)!}`;
        return stored.created;
      });
    } catch (error) {
      failure = await failMember(m, error, mine.length);
    }
  }
  return { key, ...(failure !== null ? { status: "failed" as const, error: failure } : { status: "ok" as const }), accounts: members.length, found, created };
}

/** X accounts read by shard: a plain query and a watermark (the first fetch of an account is its own). */
const sharded = () => sql`kind = 'x_search' AND config->>'query' ~* ${SHARDABLE_SQL} AND coalesce(config->>'searchType', 'Latest') = 'Latest' AND cursor->>'lastTweetId' IS NOT NULL`;

/** Recheck under the UPDATE's row lock: another scheduler or worker may have finished since selection. */
async function claimAndEnqueue(ids: string[], name: string, data: object, singletonKey: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const claimed = await tx`UPDATE sources SET next_fetch_at = now() + interval '10 minutes'
      WHERE id IN ${tx(ids)} AND enabled AND ${collectionCondition()} AND (next_fetch_at IS NULL OR next_fetch_at <= now())`;
    if (!claimed.count) return false;
    await enqueue(name, data, { singletonKey }, tx);
    return true;
  });
}

/** Every minute: a shard is read when any of its accounts is due, all of them at once. */
async function scheduleXShards(): Promise<number> {
  const rows = await sql<Array<Pick<SourceRow, "id" | "kind" | "config" | "cursor" | "participation_mode"> & { due: boolean }>>`
    SELECT id, kind, config, cursor, participation_mode, (next_fetch_at IS NULL OR next_fetch_at <= now()) AS due
    FROM sources WHERE enabled AND ${collectionCondition()} AND ${sharded()}`;
  const due = new Set(rows.filter((r) => r.due).map((r) => r.id));
  let enqueued = 0;
  for (const shard of planXShards(rows)) {
    if (!shard.sourceIds.some((id) => due.has(id))) continue;
    if (await claimAndEnqueue(shard.sourceIds, QUEUES.fetchXShard, { key: shard.key, sourceIds: shard.sourceIds }, shard.key)) enqueued += 1;
  }
  return enqueued;
}

const scheduledKinds = () => (process.env.COLLECT_KINDS || "rss,web_list,json_list,x_search").split(",");

/** Regular collectors only. WeChat has its own schedule; external sources push articles. */
export function scheduledSourceCondition(kinds = scheduledKinds()) {
  return sql`kind IN ${sql(kinds)} AND kind NOT IN ('mp_account', 'external')
    ${process.env.COLLECT_SKIP_JINA === "true" ? sql`AND config::text NOT LIKE '%r.jina.ai%'` : sql``}`;
}

/** Every minute: enqueue due sources (enabled, not WeChat/external), oldest due first; X accounts by shard. */
export async function scheduleDueSources(limit = Number(process.env.FETCH_SCHEDULE_BATCH || 40)): Promise<{ enqueued: number; shards: number }> {
  const kinds = scheduledKinds();
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM sources
    WHERE enabled AND ${collectionCondition()} AND ${scheduledSourceCondition(kinds)}
      AND (next_fetch_at IS NULL OR next_fetch_at <= now()) AND NOT (${sharded()})
    ORDER BY next_fetch_at NULLS FIRST LIMIT ${limit}`;
  let enqueued = 0;
  for (const r of rows) {
    if (await claimAndEnqueue([r.id], QUEUES.fetchSource, { sourceId: r.id }, r.id)) enqueued += 1;
  }
  const shards = kinds.includes("x_search") ? await scheduleXShards() : 0;
  return { enqueued, shards };
}

/** Daily: count new material, not repeated list entries or first-import history. */
export async function adaptIntervals(): Promise<{ updated: number }> {
  const result = await sql`
    WITH activity AS (
      SELECT s.id, s.participation_mode, ${sharded()} AS shard, s.kind = 'x_search' AS paid_search,
        coalesce(s.config->>'url', '') LIKE 'https://r.jina.ai/%' AS paid_listing,
        (SELECT count(*) FROM articles a WHERE a.source_id = s.id AND a.discovered_at > now() - interval '7 days' AND NOT a.backfill) AS articles,
        s.health = 'ok' AND s.created_at <= now() - interval '7 days' AND s.cursor->'listingDone' IS NULL
          AND runs.successes >= 7 AND runs.latest > now() - interval '1 day' AS observed,
        runs.cached
      FROM sources s CROSS JOIN LATERAL (
        SELECT count(*) AS successes, max(started_at) AS latest, count(*) FILTER (WHERE detail->>'notModified' = 'true') AS cached
        FROM fetch_runs WHERE source_id = s.id AND started_at > now() - interval '7 days' AND status = 'ok'
      ) runs
      WHERE s.enabled AND s.kind IN ('rss', 'web_list', 'json_list', 'x_search')
    ), policy AS (
      SELECT *, participation_mode = 'editorial' AND NOT paid_search AND NOT paid_listing AND observed AS adaptive
      FROM activity
    ), targets AS (
      SELECT id, CASE
        WHEN shard THEN CASE WHEN participation_mode = 'editorial' THEN ${shardMinutes("editorial")}::int ELSE ${shardMinutes("hot_signal")}::int END
        -- decision: slow proven quiet feeds; not all low counts because outages and partial imports suppress them.
        -- Revisit when bursts on quiet feeds regularly take over an hour to discover.
        WHEN adaptive AND articles <= 1 THEN 120
        -- decision: increase polling only with repeated 304s; not every busy feed because some return megabytes on every request.
        ELSE least(CASE WHEN participation_mode = 'hot_signal' THEN 180 WHEN paid_search OR paid_listing THEN 120 ELSE 60 END,
                   greatest(CASE WHEN paid_listing THEN 60 ELSE 15 END,
                            round(10080.0 / (greatest(articles, 1) * CASE WHEN adaptive AND cached >= 7 THEN 6 ELSE 3 END))::int))
        END AS minutes
      FROM policy
    )
    UPDATE sources s SET interval_minutes = t.minutes FROM targets t
    WHERE s.id = t.id AND s.enabled AND s.interval_minutes <> t.minutes`;
  return { updated: result.count };
}
