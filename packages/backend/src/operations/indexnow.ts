// Daily IndexNow submission. A disabled run previews the next batch without consuming it.
import { reportPath } from "@aihot/contracts/http-policy";
import type { ReportKind, ReportScope } from "@aihot/contracts/site";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { siteUrl } from "../publication/links.ts";
import { indexableItems, indexableReports, indexableStories } from "../publication/sitemap.ts";

const MAX_URLS = 10_000;
type Entry = { since: string; kind: "item" | "story" | ReportKind; scope: ReportScope; id: string };
type Watermark = { since: string } | Entry;

async function nextBatch(after: Watermark, now: Date) {
  // decision: round-trip the checkpoint as PostgreSQL text; not a JS Date because it loses
  // microseconds and can repeat the same 10,000 rows forever. Bind as text on the way back too:
  // postgres.js serializes a parameter inferred as timestamptz through Date.
  const since = sql`${after.since}::text::timestamptz`;
  const lower = "kind" in after
    ? sql`(changed_at, kind, scope, id) > (${since}, ${after.kind}, ${after.scope}, ${after.id})`
    : sql`changed_at > ${since}`; // An existing time-only checkpoint covered its whole instant.
  return sql<Entry[]>`SELECT changed_at::text AS since, kind, scope, id FROM (
    SELECT changed_at, 'item' AS kind, 'all' AS scope, id FROM (${indexableItems(now)}) i
    UNION ALL SELECT changed_at, kind, scope, key FROM (${indexableReports}) r
    UNION ALL SELECT changed_at, 'story', 'all', id FROM (${indexableStories(now)}) s
  ) pages WHERE ${lower} AND changed_at <= ${now}
  ORDER BY changed_at, kind, scope, id LIMIT ${MAX_URLS}`;
}

function entryUrl({ kind, scope, id }: Entry) {
  return siteUrl(kind === "item" ? `/items/${id}` : kind === "story" ? `/story/${id}` : reportPath(kind, scope, id));
}

export async function submitIndexNow(now = new Date()) {
  const [state] = await sql<{ value: Watermark }[]>`SELECT value FROM settings WHERE key = 'indexnow.watermark'`;
  let after = state?.value ?? { since: new Date(now.getTime() - 86400_000).toISOString() };
  const key = config.indexNowKey;
  let urls = 0;
  let sample: string[] = [];
  let httpStatus: number | null = null;
  while (true) {
    const entries = await nextBatch(after, now);
    if (!entries.length) break;
    const urlList = entries.map(entryUrl);
    if (!urls) sample = urlList.slice(0, 3);
    if (!config.indexNowSubmitEnabled || !key) return { status: "disabled", httpStatus, urls: urlList.length, sample };
    const res = await fetch("https://api.indexnow.org/indexnow", {
      method: "POST", redirect: "manual",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ host: new URL(config.siteUrl).host, key, keyLocation: siteUrl(`/${key}.txt`), urlList }),
      signal: AbortSignal.timeout(30_000),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`IndexNow rejected batch: HTTP ${res.status}`);
    httpStatus = res.status;
    after = entries.at(-1)!;
    await sql`INSERT INTO settings (key, value, updated_by) VALUES ('indexnow.watermark', ${sql.json(after)}, 'worker')
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    urls += entries.length;
    if (entries.length < MAX_URLS) break;
  }
  return { status: urls ? "sent" : "empty", httpStatus, urls, sample };
}
