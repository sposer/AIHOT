// Search discovery reads the public projection. The index counts pages; a crawler fetching one
// child never loads the other families or materializes URLs beyond that child's limit.
import { ENABLED_REPORT_SCOPES, REPORT_SCOPES, type ReportKind, type ReportScope } from "@aihot/contracts/site";
import { ENABLED_DOMAIN_KEYS } from "@aihot/contracts/taxonomy";
import { reportPath, reportArchivePath } from "@aihot/contracts/http-policy";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../config.ts";
import { one, sql } from "../db.ts";
import { cached, type Cached } from "../lib/cache.ts";
import { escapeXml } from "../lib/text.ts";
import { listedCondition } from "./items.ts";
import { siteUrl } from "./links.ts";
import { topicPageCounts } from "./topics.ts";

const MAX_URLS = 45_000;
const FAMILIES = ["core", "reports", "topics", "stories", "items"] as const;
type Family = typeof FAMILIES[number];
type Entry = { loc: string; lastmod?: Date };

/** Shared with IndexNow. Manually indexed, unselected items need not have a release timestamp. */
export function indexableItems(now: Date) {
  return sql`SELECT p.article_id AS id, greatest(p.updated_at, p.visible_after) AS changed_at
    FROM publications p JOIN sources s ON s.id = p.source_id
    WHERE p.indexable AND s.participation_mode = 'editorial' AND ${listedCondition(now)}
      AND (p.visible_after IS NULL OR p.visible_after <= ${now})`;
}

/** A story must have a released editorial report of its own, not just a creation or a mention.
 * Include release and membership times: an older story can become discoverable after its creation. */
export function indexableStories(now: Date) {
  return sql`SELECT st.public_id::text AS id, greatest(st.updated_at, st.digest_updated_at,
      max(greatest(f.updated_at, fa.created_at, p.updated_at, p.visible_after))) AS changed_at
    FROM stories st JOIN facts f ON f.story_id = st.id JOIN fact_articles fa ON fa.fact_id = f.id
    JOIN publications p ON p.article_id = fa.article_id JOIN sources s ON s.id = p.source_id
    WHERE st.merged_into IS NULL AND fa.role IN ('primary', 'report') AND p.eligible
      AND s.participation_mode = 'editorial' AND ${listedCondition(now)} GROUP BY st.id`;
}

// Historical dated issues remain public even if their scope is no longer scheduled.
export const indexableReports = sql`SELECT kind, scope, key, generated_at AS changed_at FROM reports
  WHERE scope = ANY(${[...REPORT_SCOPES]}::text[])`;

async function coreEntries(): Promise<Entry[]> {
  const entries: Entry[] = ["/", "/all", "/hot", "/topics", "/agent", "/about", "/terms", "/privacy", "/changelog"].map((loc) => ({ loc }));
  for (const domain of ENABLED_DOMAIN_KEYS) {
    for (const loc of [`/?domain=${domain}`, `/all/${domain}`, `/hot?domain=${domain}`, `/topics?domain=${domain}`]) entries.push({ loc });
  }
  const latest = await sql<{ kind: ReportKind; scope: ReportScope; generated_at: Date }[]>`
    SELECT DISTINCT ON (kind, scope) kind, scope, generated_at FROM reports
    WHERE scope = ANY(${[...ENABLED_REPORT_SCOPES]}::text[]) ORDER BY kind, scope, key DESC`;
  for (const r of latest) {
    entries.push({ loc: reportPath(r.kind, r.scope), lastmod: r.generated_at });
    if (r.kind === "daily") entries.push({ loc: reportArchivePath(r.scope) });
  }
  return entries;
}

function pageName(family: Family, page: number) {
  return `${family}${page > 1 || family === "items" ? `-${page}` : ""}.xml`;
}

function xml(root: "sitemapindex" | "urlset", entries: Entry[]) {
  const tag = root === "sitemapindex" ? "sitemap" : "url";
  const body = entries.map(({ loc, lastmod }) => `<${tag}><loc>${escapeXml(siteUrl(loc))}</loc>${lastmod ? `<lastmod>${lastmod.toISOString()}</lastmod>` : ""}</${tag}>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</${root}>\n`;
}

async function buildIndex(): Promise<string> {
  const now = new Date();
  const [counts, topics, core] = await Promise.all([
    sql<{ reports: number; stories: number; items: number }[]>`SELECT
      (SELECT count(*) FROM (${indexableReports}) r) AS reports,
      (SELECT count(*) FROM (${indexableStories(now)}) s) AS stories,
      (SELECT count(*) FROM (${indexableItems(now)}) i) AS items`,
    topicPageCounts(), coreEntries(),
  ]);
  const sizes = { ...one(counts), core: core.length, topics: topics.reduce((n, t) => n + (t.indexable ? t.pages : 0), 0) };
  const entries: Entry[] = [];
  for (const family of FAMILIES) {
    const pages = Math.ceil(sizes[family] / MAX_URLS);
    if (entries.length + pages > MAX_URLS) throw new Error("Sitemap index capacity exceeded");
    for (let p = 1; p <= pages; p++) entries.push({ loc: `/sitemaps/${pageName(family, p)}` });
  }
  return xml("sitemapindex", entries);
}

async function entriesFor(family: Family, offset: number): Promise<Entry[]> {
  if (family === "core") return (await coreEntries()).slice(offset, offset + MAX_URLS);
  if (family === "reports") {
    const rows = await sql<{ kind: ReportKind; scope: ReportScope; key: string; changed_at: Date }[]>`
      SELECT * FROM (${indexableReports}) r ORDER BY kind, scope, key LIMIT ${MAX_URLS} OFFSET ${offset}`;
    return rows.map((r) => ({ loc: reportPath(r.kind, r.scope, r.key), lastmod: r.changed_at }));
  }
  if (family === "topics") {
    const entries: Entry[] = [];
    const topics = (await topicPageCounts()).filter((t) => t.indexable).sort((a, b) => a.slug.localeCompare(b.slug));
    for (const t of topics) {
      if (offset >= t.pages) { offset -= t.pages; continue; }
      for (let p = offset + 1; p <= t.pages; p++) {
        entries.push({ loc: `/topics/${t.slug}${p === 1 ? "" : `/page/${p}`}` });
        if (entries.length === MAX_URLS) return entries;
      }
      offset = 0;
    }
    return entries;
  }
  const now = new Date();
  const rows = await sql<{ id: string; changed_at: Date }[]>`SELECT * FROM
    (${family === "items" ? indexableItems(now) : indexableStories(now)}) pages ORDER BY id LIMIT ${MAX_URLS} OFFSET ${offset}`;
  return rows.map((r) => ({ loc: `/${family === "items" ? "items" : "story"}/${r.id}`, lastmod: r.changed_at }));
}

// Each document has its own last good copy. A new-format index must never fall back to the old
// monolithic urlset. Atomic replacement also keeps a restarted process from serving partial XML.
function cachedDocument(name: string, build: () => Promise<string | null>) {
  const dir = path.join(config.dataDir, "sitemaps");
  const file = path.join(dir, name);
  let lastGood: string | null = null;
  return cached(async () => {
    let doc: string | null;
    try { doc = await build(); } catch (error) {
      const last = lastGood ?? await readFile(file, "utf8").catch(() => null);
      if (last) return last;
      throw error;
    }
    lastGood = doc;
    if (doc !== null) {
      const temp = `${file}.${randomUUID()}.tmp`;
      try { await mkdir(dir, { recursive: true }); await writeFile(temp, doc); await rename(temp, file); }
      catch { await rm(temp, { force: true }).catch(() => {}); } // Read-only storage still serves the live document.
    } else await rm(file, { force: true }).catch(() => {});
    return doc;
  }, { freshMs: 5 * 60_000, maxStaleMs: 60 * 60_000 });
}

const index = cachedDocument("index.xml", buildIndex);
const children = new Map<string, Cached<string | null>>();

/** Missing children are 404s, not empty sitemaps or aliases for page one. */
export async function sitemapXml(name?: string): Promise<string | null> {
  if (name === undefined) return index.get();
  const match = /^(core|reports|topics|stories|items)(?:-([1-9]\d{0,4}))?\.xml$/.exec(name);
  if (!match) return null;
  const family = match[1] as Family;
  const page = Number(match[2] ?? 1);
  if (name !== pageName(family, page) || page > MAX_URLS) return null;
  if (!(await index.get())?.includes(`<loc>${escapeXml(siteUrl(`/sitemaps/${name}`))}</loc>`)) return null;
  let child = children.get(name);
  if (!child) {
    child = cachedDocument(name, async () => {
      const entries = await entriesFor(family, (page - 1) * MAX_URLS);
      return entries.length ? xml("urlset", entries) : null;
    });
    // Keep a few hot XML responses in RAM, not the entire site as it grows.
    if (children.size >= 8) children.delete(children.keys().next().value!);
    children.set(name, child);
  }
  return child.get();
}
