// Page metadata from one place: title template, canonical address, OG images, robots. The site's name
// and wording come from the industry pack (industry/site.ts); its address from SITE_URL.
import type { MetaDescriptor } from "react-router";
import type { ReportScope, TimelineFilters } from "@aihot/contracts/site";
import { DOMAIN_LABELS } from "@aihot/contracts/taxonomy";
import { SITE, withSubject } from "@aihot/industry/site";

/**
 * The site's address: SITE_URL while rendering on the server (what crawlers and share previews read),
 * the page's own origin in the browser.
 */
export function siteUrl(): string {
  if (typeof window !== "undefined") return window.location.origin;
  return (process.env.SITE_URL || SITE.defaultUrl).replace(/\/+$/, "");
}

export const HOME_TITLE = SITE.homeTitle;
export const SITE_DESCRIPTION = SITE.description;

export interface PageMetaInput {
  title?: string | null;
  /** Use `title` verbatim as the document title (no " · <site>" suffix). */
  rawTitle?: boolean;
  description?: string | null;
  path: string;
  image?: string | null;
  imageAlt?: string;
  article?: {
    "@type": "Article" | "NewsArticle";
    author: { "@type": "Organization" | "Person"; name: string };
    headline?: string;
    datePublished?: string;
    dateModified?: string;
    articleSection?: string;
    keywords?: string[];
    isBasedOn?: string;
    creditText?: string;
  };
  noindex?: boolean;
  nofollow?: boolean;
  type?: "website" | "article";
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>;
}

/**
 * A list page's own address (canonical, og:url) from the filters it applied: tracking and unknown
 * parameters (`?from=timeline`, `utm_*`) never become part of it. The page caches keep one copy across
 * such parameters, so the address in that copy must not depend on them either.
 */
export function listPath(path: string, params: Record<string, string | number | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") sp.set(k, String(v));
  const qs = sp.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Domain editions have distinct search/share titles; visible navigation headings stay fixed. */
export function scopedTitle(noun: string, scope?: ReportScope | null) {
  return withSubject(noun, scope && scope !== "all" ? DOMAIN_LABELS[scope] : SITE.subject);
}

/** Domain hubs are landing pages. Secondary feed filters are browsing tools, not separate editions. */
export function hasFeedFacets(f?: TimelineFilters): boolean {
  return !!f && (f.channel !== "all" || !!f.category || !!f.tag || !!f.topic);
}

/** "Title · Site". */
export function titled(title: string): string {
  return `${title} · ${SITE.name}`;
}

export function pageMeta(input: PageMetaInput): MetaDescriptor[] {
  const base = siteUrl();
  const title = input.title ? (input.rawTitle ? input.title : titled(input.title)) : HOME_TITLE;
  const description = input.description ?? SITE_DESCRIPTION;
  const url = `${base}${input.path}`;
  const image = input.image ? (input.image.startsWith("http") ? input.image : `${base}${input.image}`) : `${base}/og/site.png`;
  const imageAlt = input.imageAlt ?? title;
  const { article } = input;
  const tags: MetaDescriptor[] = [
    { title },
    { name: "description", content: description },
    { tagName: "link", rel: "canonical", href: url },
    { property: "og:site_name", content: SITE.name },
    { property: "og:type", content: input.type ?? (article ? "article" : "website") },
    { property: "og:title", content: input.title ?? HOME_TITLE },
    { property: "og:description", content: description },
    { property: "og:url", content: url },
    { property: "og:image", content: image },
    { property: "og:image:type", content: "image/png" },
    { property: "og:image:alt", content: imageAlt },
    { property: "og:image:width", content: "1200" },
    { property: "og:image:height", content: "630" },
    { property: "og:locale", content: SITE.locale.replace("-", "_") },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:title", content: input.title ?? HOME_TITLE },
    { name: "twitter:description", content: description },
    { name: "twitter:image", content: image },
    { name: "twitter:image:alt", content: imageAlt },
  ];
  if (article) {
    if (article.datePublished) tags.push({ property: "article:published_time", content: article.datePublished });
    if (article.dateModified) tags.push({ property: "article:modified_time", content: article.dateModified });
    if (article.articleSection) tags.push({ property: "article:section", content: article.articleSection });
    for (const tag of article.keywords ?? []) tags.push({ property: "article:tag", content: tag });
    if (!input.noindex) tags.push({ "script:ld+json": {
      "@context": "https://schema.org", headline: input.title ?? title, ...article, description, image,
      publisher: organizationLd(), mainEntityOfPage: { "@type": "WebPage", "@id": url },
    } });
  }
  if (input.noindex) tags.push({ name: "robots", content: input.nofollow ? "noindex, nofollow" : "noindex, follow" });
  if (input.jsonLd) tags.push({ "script:ld+json": input.jsonLd });
  return tags;
}

export function organizationLd() {
  const base = siteUrl();
  const founder = SITE.organization.founder;
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: SITE.organization.name,
    url: base,
    logo: `${base}/icon.png`,
    ...(founder ? { founder: { "@type": "Person", name: founder.name, ...(founder.description ? { description: founder.description } : {}), ...(founder.url ? { sameAs: [founder.url] } : {}) } } : {}),
  };
}

export function websiteLd() {
  const base = siteUrl();
  return {
    "@context": "https://schema.org", "@type": "WebSite", name: SITE.name, url: `${base}/`, inLanguage: SITE.locale,
    potentialAction: {
      "@type": "SearchAction", target: { "@type": "EntryPoint", urlTemplate: `${base}/all?q={search_term_string}` },
      "query-input": "required name=search_term_string",
    },
  };
}

export function breadcrumbLd(items: Array<{ name: string; path: string }>) {
  const base = siteUrl();
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: `${base}${it.path}` })),
  };
}
