// Article body extraction: readable text from the article page, or "unconfirmed" — never a wrong body.
// Jina Reader is the budgeted fallback for pages that only render in a browser.
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { sql } from "../db.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { jinaRead } from "../providers/jina.ts";
import { getArticle } from "../providers/socialdata.ts";
import { onlyXArticleLink, xArticleText } from "../sources/x.ts";
import { sanitizeBody, trimTrailingChrome } from "./sanitize.ts";
import { contentHash } from "./materials.ts";

export interface ExtractedBody {
  html: string;
  text: string;
  images: Array<{ kind: "image"; url: string; width: number | null; height: number | null }>;
  via: "readability" | "jina";
}

const MIN_BODY_CHARS = 200;

export function readable(html: string, url: string): ExtractedBody | null {
  const { document } = parseHTML(html);
  try {
    const base = document.createElement("base");
    base.setAttribute("href", url);
    document.head?.appendChild(base);
  } catch {
    // no head
  }
  const article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: MIN_BODY_CHARS, keepClasses: false }).parse();
  if (!article?.content) return null;
  const clean = trimTrailingChrome(sanitizeBody(article.content, url));
  const text = stripTags(clean);
  if (text.length < MIN_BODY_CHARS) return null;
  const images: ExtractedBody["images"] = [];
  for (const m of clean.matchAll(/<img\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)) {
    const w = /\bwidth="(\d+)"/.exec(m[0]);
    const h = /\bheight="(\d+)"/.exec(m[0]);
    images.push({ kind: "image", url: m[1]!.replace(/&amp;/g, "&"), width: w ? Number(w[1]) : null, height: h ? Number(h[1]) : null });
    if (images.length >= 12) break;
  }
  return { html: clean, text, images, via: "readability" };
}

function markdownToHtml(md: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s: string) =>
    esc(s)
      .replace(/!\[([^\]]*)\]\((https?:[^)\s]+)\)/g, '<img src="$2" alt="$1">')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  const blocks = md.split(/\n{2,}/);
  return blocks
    .map((b) => {
      const t = b.trim();
      if (!t) return "";
      if (/^```/.test(t)) return `<pre><code>${esc(t.replace(/^```\w*\n?|```$/g, ""))}</code></pre>`;
      const h = /^(#{1,4})\s+(.+)$/.exec(t);
      if (h) return `<h${Math.min(h[1]!.length + 1, 4)}>${inline(h[2]!)}</h${Math.min(h[1]!.length + 1, 4)}>`;
      if (/^[-*]\s/.test(t)) return `<ul>${t.split("\n").map((l) => `<li>${inline(l.replace(/^[-*]\s+/, ""))}</li>`).join("")}</ul>`;
      if (/^>\s?/.test(t)) return `<blockquote><p>${inline(t.replace(/^>\s?/gm, ""))}</p></blockquote>`;
      return `<p>${inline(t).replace(/\n/g, "<br>")}</p>`;
    })
    .join("");
}

/** A transient HTTP response with neither rate limiting nor a server-directed wait. */
export class UnthrottledPageError extends Error {}

export async function extractFromUrl(url: string, opts: { allowJina: boolean; subject: string }): Promise<ExtractedBody | null> {
  let directError: unknown;
  let transient = true; // no response yet: transport/DNS/timeout is not evidence of an empty page
  try {
    const res = await guardedFetch(url, { timeoutMs: 20_000, maxBytes: 6 * 1024 * 1024 });
    const type = res.headers.get("content-type") ?? "";
    transient = res.status >= 500 || [408, 425, 429].includes(res.status);
    if (res.status === 200 && /html/i.test(type)) {
      const got = readable(res.text(), res.url);
      if (got) return got;
      directError = new Error("no readable article");
    } else {
      const message = `HTTP ${res.status}${res.status === 200 ? ` (${type || "no content type"})` : ""}`;
      directError = transient && res.status !== 429 && !res.headers.has("retry-after")
        ? new UnthrottledPageError(message) : new Error(message);
    }
  } catch (error) {
    directError = error;
  }
  if (!opts.allowJina) {
    if (transient) throw directError;
    return null;
  }
  try {
    const page = await jinaRead(url, { purpose: "body_fallback", subject: opts.subject });
    const html = trimTrailingChrome(sanitizeBody(markdownToHtml(page.markdown), url));
    const text = stripTags(html);
    if (text.length < MIN_BODY_CHARS) return null;
    return { html, text, images: [], via: "jina" };
  } catch (error) {
    const message = (e: unknown) => e instanceof Error ? e.message : String(e);
    throw new AggregateError([directError, error], `Readability: ${message(directError)}; Jina: ${message(error)}`);
  }
}

/** Pages extraction can fetch: ordinary web pages (X posts and WeChat articles arrive whole or not at all). */
export function pageFetchable(url: string, sourceKind: string): boolean {
  if (sourceKind === "x_search" || sourceKind === "mp_account") return false;
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) && !/(^|\.)(x\.com|twitter\.com|mp\.weixin\.qq\.com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

interface ExtractionInput {
  url: string;
  revision: number;
  title: string;
  excerpt: string | null;
  body_text: string | null;
  x_post: { tweetId?: string; text?: string } | null;
}

/** Fetch without a row lock. `stale` means the expected (or fetched) pending input no longer exists. */
export async function extractArticleBody(articleId: string, opts: { allowJina?: boolean; expectedRevision?: number } | boolean = {}): Promise<"ok" | "unconfirmed" | "skipped" | "stale"> {
  const { allowJina = process.env.JINA_BODY_FALLBACK !== "false", expectedRevision } = typeof opts === "boolean" ? { allowJina: opts } : opts;
  const [a] = await sql<ExtractionInput[]>`
    SELECT url, revision, title, excerpt, body_text, x_post FROM articles WHERE id = ${articleId} AND body_status = 'pending'
      ${expectedRevision === undefined ? sql`` : sql`AND revision = ${expectedRevision}`}`;
  if (!a) return expectedRevision === undefined ? "skipped" : "stale";
  const subject = `article:${articleId}`;
  let page: ExtractedBody | null = null;
  let xArticle: ReturnType<typeof xArticleText> = null;
  let title = a.title;
  let bodyText: string | null = null;
  if (a.x_post?.tweetId) {
    const found = await getArticle(a.x_post.tweetId, { purpose: "x_article", subject });
    xArticle = found ? xArticleText(found) : null;
    if (xArticle) {
      if (xArticle.title && onlyXArticleLink(a.x_post.text)) title = xArticle.title;
      bodyText = [a.body_text, xArticle.title ? `# ${xArticle.title}` : "", xArticle.text].filter(Boolean).join("\n\n");
    }
  } else {
    page = await extractFromUrl(a.url, { allowJina, subject });
    bodyText = page?.text ?? null;
  }
  if (!bodyText) {
    const updated = await sql`UPDATE articles SET body_status = 'unconfirmed', updated_at = now(),
        processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
      WHERE id = ${articleId} AND revision = ${a.revision} AND body_status = 'pending'`;
    return updated.count ? "unconfirmed" : "stale";
  }
  const hash = contentHash({ title, bodyText, excerpt: a.excerpt });
  return sql.begin(async (tx) => {
    const [r] = await tx<{ revision: number }[]>`
      UPDATE articles SET title = ${title}, body_html = coalesce(${page?.html ?? null}, body_html), body_text = ${bodyText}, body_status = 'ok',
        x_article = coalesce(${xArticle ? tx.json(xArticle) : null}::jsonb, x_article),
        media = CASE WHEN jsonb_array_length(media) = 0 THEN ${tx.json(page?.images ?? [])}::jsonb ELSE media END,
        revision = revision + 1, content_hash = ${hash}, processing_state = 'new', updated_at = now(),
        processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
      WHERE id = ${articleId} AND revision = ${a.revision} AND body_status = 'pending' RETURNING revision`;
    if (!r) return "stale" as const;
    await tx`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
             VALUES (${articleId}, ${r.revision}, ${hash}, ${title}, ${bodyText})`;
    return "ok" as const;
  });
}

export { collapseWhitespace };
