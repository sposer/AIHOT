// Listing parsers on the page shapes Jina returns for real sites: card links that wrap
// an image, a title attribute, http links under https prefixes, and navigation that is no post. Also
// what made articles flip between versions: in-page anchors of an HTML listing and
// promotions a feed rotates inside its posts. And the Xiaomi MiMo homepage, whose posts have no links in
// its HTML: read without its adapter, it gave the menu (MiMo Desktop, 简体中文) as articles.
import "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { sanitizeBody, trimTrailingChrome } from "@aihot/backend/content/sanitize";
import { fetchDetail, fetchWebList, fromHtml, fromMarkdown, parseLooseDate } from "@aihot/backend/sources/web-list";
import { fetchRss } from "@aihot/backend/sources/rss";
import { fetchJsonList } from "@aihot/backend/sources/json-list";
import { noiseFiltered } from "@aihot/backend/sources/collect";
import { unsupportedConfig } from "@aihot/backend/sources/config-keys";
import industry from "../industry/sources.json" with { type: "json" };

const source = (config: Record<string, unknown>) => ({ id: "test-list", config }) as never;
const ABSTRACT = "A multicentre clinical study followed 1,038 participants and reports five-year outcomes across 26 centres. The abstract summarises the findings without the trial methods, detailed results, or limitations. ".repeat(3).trim();

// mimo.xiaomi.com as served on 2026-09-28, cut down: rows that navigate by script, the runtime's chunk
// map, the route table naming the homepage's chunks, and the chunk with the Blog list among the menu,
// the model cards, the other sections and a Paper list built at run time.
const pages: Record<string, (cdn: string) => string> = {
  "/": (cdn) =>
    `<html><head><script defer src="${cdn}static/js/lib-react.a6be410a.js"></script><script defer src="${cdn}static/js/4752.2908c99e.js"></script>` +
    `<script defer src="${cdn}static/js/index.c5195ace.js"></script></head><body><a href="/zh/index">简体中文</a><a href="/mimocode">MiMo Code</a>` +
    `<a href="/go/desktop">MiMo Desktop</a><a href="/#paper">Paper</a><a href="/#blog">Blog</a><a href="/#joinUs">Join Us</a><div id="blog-list">` +
    `<div class="blogRow-kPt4Cj" data-font-interactive="true"><h3 data-font-text="true">Diagnosing and Mitigating Tool-Call Repetition in MiMo-V2.6</h3></div></div></body></html>`,
  // A redesign that moved the list elsewhere.
  "/redesigned/": (cdn) => `<html><head><script defer src="${cdn}static/js/lib-react.a6be410a.js"></script></head><body><a href="/go/desktop">MiMo Desktop</a></body></html>`,
  // The Verge's feed: a teaser that ends in "Read the full story", next to a post whose feed carries it whole.
  "/verge.xml": () =>
    `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">` +
    `<entry><title>AMD is acquiring World Labs</title><link rel="alternate" href="https://example.org/amd-world-labs"/><published>2026-09-28T17:31:35-04:00</published>` +
    `<summary type="html">AMD announced today that it's acquiring World Labs.</summary>` +
    `<content type="html"><![CDATA[<p>${"AMD announced today that it is acquiring World Labs in an all-stock deal. ".repeat(8)}</p><p>Read the full story at The Verge.</p>]]></content></entry>` +
    `<entry><title>A whole post</title><link rel="alternate" href="https://example.org/whole"/><published>2026-09-28T10:00:00Z</published>` +
    `<content type="html"><![CDATA[<p>${"The feed carries this post whole, paragraph after paragraph. ".repeat(30)}</p>]]></content></entry></feed>`,
  "/abstract.xml": () => `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Research</title><item><title>Clinical study</title><link>https://example.org/study</link><content:encoded><![CDATA[<p>${ABSTRACT}</p>]]></content:encoded></item></channel></rss>`,
  "/abstract.rdf": () => `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:content="http://purl.org/rss/1.0/modules/content/"><item><title>Clinical study</title><link>https://example.org/study</link><content:encoded><![CDATA[<p>${ABSTRACT}</p>]]></content:encoded></item></rdf:RDF>`,
  "/abstract.atom": () => `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Clinical study</title><link href="https://example.org/study"/><content type="html"><![CDATA[<p>${ABSTRACT}</p>]]></content></entry></feed>`,
  "/nested/mixed.xml": () => `<rss><channel><item><title>Broken</title><link>http://[</link></item>
    <item><title>Relative</title><link>posts/valid</link><guid isPermaLink="false">0001</guid><enclosure type="image/png"/></item></channel></rss>`,
  "/nested/mixed.atom": () => `<feed><entry><title>Broken</title><link href="http://["/></entry>
    <entry><title>Relative</title><link href="posts/valid"/><id>0001</id><content type="html"><![CDATA[<img src="image.jpg">]]></content></entry></feed>`,
  "/nested/feed.json": () => JSON.stringify({ version: "https://jsonfeed.org/version/1.1", items: [
    null, { id: "opaque", url: "mailto:invalid@example.org" },
    { id: "0001", url: "posts/valid", title: "Relative", content_text: ABSTRACT, tags: ["research"], authors: [{ name: "Writer" }], date_published: "2026-10-01T10:00:00Z" },
  ] }),
  // A list API that gives calendar days as yyyymmdd.
  "/days.json": () => JSON.stringify({ data: { list: [{ seq: 695, ttl: "MCFlow", day: "20260922" }, { seq: 1, ttl: "Bad day", day: "20260230" }] } }),
  // Google Developers Blog: no date in the feed or in meta tags, only in JSON-LD.
  "/ld-post": () =>
    `<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Blog"},` +
    `{"@type":"BlogPosting","headline":"Turn REST APIs into MCP tools","datePublished":"2026-09-24"}]}</script></head><body><p>Post</p></body></html>`,
  "/ld-z": () =>
    `<html><head><script type="application/ld+json">{"datePublished":"2026-09-24T10:30:00Z"}</script></head><body><p>Post</p></body></html>`,
  "/ld-offset": () =>
    `<html><head><script type="application/ld+json">{"datePublished":"2026-09-24T10:30:00+05:30"}</script></head><body><p>Post</p></body></html>`,
  // Representative native fields used by government and court pages.
  "/gov-post": () => `<html><head><meta name="pubdate" content="2026-09-24"></head><body><p>Notice</p></body></html>`,
  "/court-post": () => `<html><body><time datetime="2026年9月24日 10:30">2026年9月24日 10:30</time></body></html>`,
  "/changelog.html": () => `<article><h2 id="release">Release 2026-09-24</h2><p>Release details.</p></article>`,
  "/cdn/static/js/lib-react.a6be410a.js": () => '"use strict";(self.webpackChunk=self.webpackChunk||[]).push([["lib-react"],{}]);',
  "/cdn/static/js/index.c5195ace.js": (cdn) =>
    '(()=>{var e={},a={};function t(d){return a[d]}t.u=e=>"static/js/async/"+e+"."+({6159:"4efb0769",7298:"a1b2c3d4",8557:"2d420be2"})[e]+".js",' +
    `t.miniCssF=e=>""+e+".css",t.p="${cdn}",t.rv=()=>"1.3.12"})();`,
  "/cdn/static/js/4752.2908c99e.js": () =>
    '(self.webpackChunk=self.webpackChunk||[]).push([["4752"],{1:function(e,a,t){let r=[{path:"/",element:o.createElement(S),filePath:"en/index.mdx",' +
    'preload:async()=>(await S.preload(),Promise.all([t.e("7298"),t.e("6159"),t.e("8557")]).then(t.bind(t,57573))),lang:"en",version:""},' +
    '{path:"/blog/mimo-v2-6-tool-call-repetition",element:o.createElement(k),filePath:"en/blog/mimo-v2-6-tool-call-repetition.mdx",' +
    'preload:async()=>(await k.preload(),Promise.all([t.e("7298"),t.e("3583"),t.e("8421")]).then(t.bind(t,1105))),lang:"en",version:""}]}}]);',
  "/cdn/static/js/async/7298.a1b2c3d4.js": () => '(self.webpackChunk=self.webpackChunk||[]).push([["7298"],{2:function(){}}]);',
  "/cdn/static/js/async/6159.4efb0769.js": () => '(self.webpackChunk=self.webpackChunk||[]).push([["6159"],{3:function(e,i,t){t.d(i,{H:()=>n})}}]);',
  "/cdn/static/js/async/8557.2d420be2.js": () =>
    '(self.webpackChunk=self.webpackChunk||[]).push([["8557"],{57573:function(e,i,t){function h(e){return(0,n.jsxs)(a.Me,{children:[' +
    '(0,n.jsx)(m.H,{models:[{name:"Xiaomi MiMo-V2.6-Series",desc:"Frontier intelligence, all the modalities, built in public.",imageKey:"mimo-v2-5-pro",link:"/mimo-v2-6"}]}),' +
    '(0,n.jsx)(d.z,{sectionTitle:"Build with MiMo",experiences:[{title:"MiMo Gallery",link:"/mimo-gallery/",desc:"Step into the world created by MiMo-V2.6"}]}),' +
    '(0,n.jsx)(r.K,{sectionId:"paper",sectionTitle:"Paper",blogs:l.G.slice().reverse().map(e=>({title:e.title,link:`/paper/${e.slug}`,desc:(0,l.V)(e.date,!1)}))}),' +
    '(0,n.jsx)(r.K,{sectionTitle:"Blog",initialVisibleCount:8,blogs:[' +
    '{title:"Diagnosing and Mitigating Tool-Call Repetition in MiMo-V2.6",link:"/blog/mimo-v2-6-tool-call-repetition",desc:"A lesson from scaling RL: the reward blind spot in optimizing for correctness."},' +
    '{title:"Introducing MiMo-V2.6 series",link:"/mimo-v2-6",desc:"Frontier intelligence, all the modalities, built in public."},' +
    '{title:"How Xiaomi MiMo-V2.6-Pro Boosts Productivity in New Materials R\\u0026D",link:"/blog/mimo-v2-6-material-research",desc:"From literature review to \\"dry-lab\\" experiments."},' +
    '{title:"Xiaomi MiMo-V2.5-Pro",link:"/mimo-v2-5-pro/index.html",desc:"A leap in agentic and long horizon coherence."},' +
    '{title:"MiMo Humanities and Social Sciences Capability Assessment",link:"/blog/mimo-v2-flash-hss",desc:"MiMo Humanities and Social Sciences Capability Assessment"}]}),' +
    '(0,n.jsx)(c.Q,{sectionTitle:"Join Us",positions:[{title:"Research Scientist - Pre-training",link:"joinUs/pre-training"}],contactEmail:"mimo@xiaomi.com"})]})}}}]);',
};
const server = http.createServer((req, res) => {
  const path = req.url ?? "";
  const found = Object.hasOwn(pages, path);
  res.writeHead(found ? 200 : 404, { "content-type": path.endsWith(".js") ? "application/javascript" : "text/html; charset=utf-8" });
  res.end(found ? pages[path]!(`${site}/cdn/`) : "");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
config.allowPrivateNetworkFetch = true;
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

test("Jina card links become posts with their own titles", () => {
  const md = [
    "[Skip to main content](http://example.org/blog/#main)",
    "[![Image 1: hero](https://cdn.example.org/a.jpg) ##### 智元发布GE-Act 2.0 新闻资讯 | 2026-09-20](https://example.org/blog/220.html \"智元发布GE-Act 2.0\")",
    "[![Image 2](https://cdn.example.org/b.png) ##### 小米18 Pro Max 测评 尾巴视频](http://example.org/blog/784.html)",
    "[![Image 3](https://cdn.example.org/c.png)](https://example.org/blog/carousel.html)",
    "# [Introducing v6](http://example.org/blog/introducing-v6)",
    "[2026](http://example.org/blog/2026) [Algorithms & Theory](http://example.org/blog/label/algorithms) [Next page](http://example.org/blog/page/2)",
  ].join("\n\n");
  const out = fromMarkdown(md, "https://example.org", source({ url: "https://r.jina.ai/http://example.org/blog/", allowUrlPrefixes: ["https://example.org/blog/"] }));
  assert.deepEqual(out, [
    { url: "https://example.org/blog/220.html", title: "智元发布GE-Act 2.0" },
    { url: "https://example.org/blog/784.html", title: "小米18 Pro Max 测评 尾巴视频" },
    { url: "https://example.org/blog/introducing-v6", title: "Introducing v6" },
  ]);
});

test("anchors into the listing page itself are navigation, not posts", () => {
  // mimo.xiaomi.com links its own sections (#paper, #blog, #join): all one address once the fragment goes.
  const html = [
    '<a href="/#paper">Paper</a>', '<a href="/#blog">Blog</a>', '<a href="https://example.org/#join">Join Us</a>',
    '<a href="/">Home</a>', '<a href="/blog/mimo-v2-6-tool-call">Diagnosing Tool-Call Repetition</a>',
  ].join("");
  const out = fromHtml(html, "https://example.org/", source({ url: "https://example.org/" }));
  assert.deepEqual(out.map((c) => c.url), ["https://example.org/blog/mimo-v2-6-tool-call"]);
});

test("promotions a feed rotates inside its posts are left out of the body", () => {
  // Microsoft Research's feed puts a different podcast or product promotion into each post on every load.
  const promo = (label: string, name: string) =>
    `<div class="border-bottom border-top mt-5 mb-5 msr-promo text-center alignwide" data-bi-aN="promo">` +
    `<p class="msr-promo__label text-uppercase"><span>${label}</span></p><div class="row"><div class="msr-promo__content">` +
    `<h2 class="h4">${name}</h2><p>Join Microsoft researchers.</p><a href="https://example.org/podcast">Listen now</a></div></div></div>`;
  const post = (p: string) => `<p>Skala is now available in the tools scientists use.</p>${p}<p>From community release to native integration.</p>`;
  const a = sanitizeBody(post(promo("PODCAST SERIES", "Ideas")), "https://example.org/post");
  const b = sanitizeBody(post(promo("", "Foundry Labs")), "https://example.org/post");
  assert.equal(a, b, "the same post whichever promotion it carried");
  assert.ok(!/PODCAST SERIES|Ideas|Foundry Labs|Listen now/.test(a));
  assert.ok(a.includes("native integration"), "the post's own text stays");
});

test("the MiMo homepage lists its posts and model pages, not its menu", async () => {
  const out = await fetchWebList(source({ url: `${site}/`, adapter: "mimo_home" }));
  assert.deepEqual(out, [
    { url: `${site}/blog/mimo-v2-6-tool-call-repetition`, title: "Diagnosing and Mitigating Tool-Call Repetition in MiMo-V2.6", excerpt: "A lesson from scaling RL: the reward blind spot in optimizing for correctness." },
    { url: `${site}/mimo-v2-6`, title: "Introducing MiMo-V2.6 series", excerpt: "Frontier intelligence, all the modalities, built in public." },
    { url: `${site}/blog/mimo-v2-6-material-research`, title: "How Xiaomi MiMo-V2.6-Pro Boosts Productivity in New Materials R&D", excerpt: 'From literature review to "dry-lab" experiments.' },
    { url: `${site}/mimo-v2-5-pro/index.html`, title: "Xiaomi MiMo-V2.5-Pro", excerpt: "A leap in agentic and long horizon coherence." },
    { url: `${site}/blog/mimo-v2-flash-hss`, title: "MiMo Humanities and Social Sciences Capability Assessment", excerpt: null },
  ]);
});

test("a MiMo homepage without the list fails the fetch instead of listing its menu", async () => {
  await assert.rejects(fetchWebList(source({ url: `${site}/redesigned/`, adapter: "mimo_home" })), /mimo_home/);
});

test("config entries a source kind does not implement are named, not ignored", () => {
  // Configs naming adapters or rules a collector does not implement used to fall back to the generic parse.
  assert.deepEqual(
    unsupportedConfig("web_list", { url: "https://example.org/", adapter: "site_cards", detail: { maxFetches: 5, titleFoo: "h1" }, contentPublic: false }),
    ["adapter=site_cards", "detail.titleFoo", "contentPublic"],
  );
  assert.deepEqual(unsupportedConfig("rss", { feedUrl: "https://example.org/feed", denyUrlPrefixes: ["https://example.org/business/"] }), []);
  assert.deepEqual(unsupportedConfig("x_search", { query: "from:a", allowUrlPrefixes: ["https://example.org/"] }), ["allowUrlPrefixes"], "X shards apply no URL rules");
});

test("a listing that links other articles in its teasers takes only the links that begin a line", () => {
  // Axios Technology through Jina: each headline stands on its own line; its teaser links older stories inline.
  const md = [
    "### [Amodei critics target Trump with hit piece before White House dinner](https://example.org/2026/09/27/amodei)",
    "[![Image 3: Scoop](https://example.org/a.jpg)](https://example.org/2026/09/27/dinner)",
    "[Scoop: Anthropic's Dario Amodei to have White House dinner](https://example.org/2026/09/27/dinner)",
    "[How Ed Sheeran's U.S. tour went off the rails in 3 weeks](https://example.org/2026/09/25/sheeran)[![Image 12: Ed Sheeran](https://example.org/b.jpg)](https://example.org/2026/09/25/sheeran)",
    "Ed Sheeran's two Gillette Stadium shows were canceled Friday, capping a [chaotic three weeks](https://example.org/2026/09/15/sheeran-loop).",
    "**Why it matters:** AI is energy-hungry. [Political divides](https://example.org/2026/09/24/climate-politics) can slow progress.",
    "[Go deeper (3 min. read)](https://example.org/2026/09/25/sheeran)",
  ].join("\n\n");
  const config = { url: "https://r.jina.ai/https://example.org/technology", allowUrlPrefixes: ["https://example.org/2"], linksStartLine: true };
  assert.deepEqual(fromMarkdown(md, "https://example.org", source(config)).map((c) => c.title), [
    "Amodei critics target Trump with hit piece before White House dinner",
    "Scoop: Anthropic's Dario Amodei to have White House dinner",
    "How Ed Sheeran's U.S. tour went off the rails in 3 weeks",
  ]);
  assert.equal(fromMarkdown(md, "https://example.org", source({ ...config, linksStartLine: undefined })).length, 5, "without the option prose links count");
});

test("feed abstracts await the page, while complete content remains available", async () => {
  const read = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/verge.xml` }, participation_mode: "editorial", cursor: null } as never, { force: true });
  const [teaser, whole] = read.candidates;
  assert.equal(teaser!.bodyStatus, "pending");
  assert.equal(teaser!.bodyText, null);
  assert.equal(teaser!.excerpt, "AMD announced today that it's acquiring World Labs.");
  assert.equal(whole!.bodyStatus, "ok");
  assert.ok(whole!.bodyText);
  // Discussion sources only need what the feed says.
  const signal = await fetchRss({ id: "test-feed", config: { feedUrl: `${site}/verge.xml` }, participation_mode: "hot_signal", cursor: null } as never, { force: true });
  assert.equal(signal.candidates[0]!.bodyStatus, "ok");
  // An encoded content field can also contain only the abstract, without a description or teaser mark.
  for (const path of ["/abstract.xml", "/abstract.rdf", "/abstract.atom"]) {
    const config = { feedUrl: `${site}${path}`, contentIsBody: false };
    const summary = await fetchRss({ id: "test-abstract", config, participation_mode: "editorial", cursor: null } as never, { force: true });
    assert.deepEqual(
      [summary.candidates[0]!.excerpt, summary.candidates[0]!.bodyHtml, summary.candidates[0]!.bodyText, summary.candidates[0]!.bodyStatus],
      [ABSTRACT, null, null, "pending"],
      path,
    );
    assert.deepEqual(unsupportedConfig("rss", config), []);
    const defaultRead = await fetchRss({ id: "test-default", config: { feedUrl: config.feedUrl }, participation_mode: "editorial", cursor: null } as never, { force: true });
    assert.equal(defaultRead.candidates[0]!.bodyStatus, "ok", "omitting the content rule retains the existing encoded-content behavior");
  }
});

test("mixed RSS, Atom and JSON feeds skip invalid entries and resolve links before extracting content", async () => {
  const read = async (path: string) => (await fetchRss(source({ feedUrl: `${site}/nested/${path}` }))).candidates;
  const [rss, atom, json] = await Promise.all([read("mixed.xml"), read("mixed.atom"), read("feed.json")]);
  for (const candidates of [rss, atom, json]) {
    assert.deepEqual(candidates.map((c) => [c.url, c.title, c.feedEntryId]), [[`${site}/nested/posts/valid`, "Relative", "0001"]]);
  }
  assert.deepEqual(rss[0]!.media, [], "an image enclosure without a URL is not media");
  assert.deepEqual(atom[0]!.media, [{ kind: "image", url: `${site}/nested/posts/image.jpg` }]);
  assert.deepEqual([json[0]!.bodyText, json[0]!.author, json[0]!.categories, json[0]!.publishedAt?.toISOString()],
    [ABSTRACT, "Writer", ["research"], "2026-10-01T10:00:00.000Z"]);
});

test("hidden page parts are dropped whole, and a news page's closing blocks are trimmed", () => {
  // microsoft.ai posts carry <template> blocks of base64 that became 330,000 characters of "body".
  const html = sanitizeBody(
    `<p>MAI-Transcribe-2 is our most capable transcription model.</p><template><div><p>${"QUFB".repeat(500)}</p></div></template>` +
      `<svg><text>chart label</text></svg><p>Energy <math><mi>E</mi><annotation encoding="application/x-tex">E=mc^2</annotation></math> matters.</p>`,
    "https://example.org/post",
  );
  assert.ok(!/QUFB|chart label|mc\^2/.test(html), html);
  assert.ok(html.includes("most capable transcription model") && html.includes("Energy E matters"));
  // A linked chart in a paragraph of its own survives, also when a translation is cleaned again.
  const chart = '<p><a href="https://example.org/chart.png"><img src="https://example.org/chart.png" alt="B200 prices"></a></p>';
  assert.ok(sanitizeBody(sanitizeBody(`<p>Prices doubled.</p>${chart}<p> </p>`)).includes('alt="B200 prices"'));
  assert.equal(sanitizeBody("<p>Text.</p><p> <br></p><p><a href=\"https://example.org/\"></a></p>"), "<p>Text.</p>");
  // TechCrunch ends every article the same way.
  const article = "<p>MongoDB’s shares dropped by more than 17%.</p><h2>Topics</h2><p>More on the deal.</p><p>Subscribe to our plan to get the API.</p>";
  assert.equal(trimTrailingChrome(`${article}<p>Topics</p><p>Subscribe for the industry’s biggest tech news</p><h2>Latest in AI</h2>`), article);
  assert.equal(trimTrailingChrome(article), article);
});

test("noise words match whatever their case", () => {
  // 笔记本 is noise, but the lower-case exemption agent keeps a post about an Agent product.
  const source = { config: { ingestNoiseFilter: { dropMarkers: ["笔记本", "iphone"], keepIfMatches: ["agent"] } } } as never;
  const c = (title: string, excerpt: string) => ({ url: "https://example.org/a", title, excerpt }) as never;
  assert.equal(noiseFiltered(c("Manus：正组建团队开发面向国内市场的产品", "与笔记本厂商合作的 Agent 产品"), source), false);
  assert.equal(noiseFiltered(c("新款笔记本开售", "首发价 4999 元"), source), true);
  assert.equal(noiseFiltered(c("iPhone 18 开售", ""), source), true);
});

test("date-only and timezone-less clocks use the configured offset; zoned timestamps remain instants", () => {
  const iso = (value: string, offset?: string) => parseLooseDate(value, offset)?.toISOString() ?? null;
  assert.deepEqual([
    iso("2026-09-24"),
    iso("2026-09-24", "+00:00"),
    iso("2026/9/24", "+08:00"),
    iso("2026/9/24 10:30"),
    iso("2026年9月24日", "+00:00"),
    iso("2026年9月24日 10:30", "+00:00"),
    iso("发布时间：2026年9月24日", "+00:00"),
    iso("2026-09-24T10:30:00", "+08:00"),
    iso("2026/9/24 10:30:00.125", "+08:00"),
    iso("2026/9/24 10:30:00.123456", "+08:00"),
    iso("2026-09-24T10:30:00Z", "+08:00"),
    iso("2026-09-24T10:30:00+05:30", "+08:00"),
    iso("2026-09-24 10:30:00 UTC", "+08:00"),
    iso("2026/09/24 10:30:00 GMT", "+08:00"),
    iso("2026/09/24 10:30:00 GMT+0530", "+08:00"),
    iso("2026/09/24 10:30:00 PST", "+08:00"),
    iso("2026-09-24 UTC", "+08:00"),
    iso("2026/09/24 UTC 10:30", "+08:00"),
    iso("10:30 UTC 2026/09/24", "+08:00"),
    iso("Release 2026-09-24", "+08:00"),
    iso("2026-09-24 12:30 AM", "+00:00"),
    iso("Wed 2026-09-24 10:30", "+00:00"),
    iso("2026-09-24 10:30 (UTC)", "+00:00"),
    iso("Release 2026-09-30 — new features", "+08:00"),
    iso("2026年9月30日发布", "+08:00"),
  ], [
    "2026-09-23T16:00:00.000Z",
    "2026-09-24T00:00:00.000Z",
    "2026-09-23T16:00:00.000Z",
    "2026-09-24T02:30:00.000Z",
    "2026-09-24T00:00:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T00:00:00.000Z",
    "2026-09-24T02:30:00.000Z",
    "2026-09-24T02:30:00.125Z",
    "2026-09-24T02:30:00.123Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T05:00:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T05:00:00.000Z",
    "2026-09-24T18:30:00.000Z",
    "2026-09-24T00:00:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-23T16:00:00.000Z",
    "2026-09-24T00:30:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-29T16:00:00.000Z",
    "2026-09-29T16:00:00.000Z",
  ]);
});

test("dates in yyyymmdd, JSON-LD and native detail fields honor the source offset", async () => {
  const days = await fetchJsonList({ id: "test-json", config: { url: `${site}/days.json`, itemsPath: "data.list", titlePaths: ["ttl"], urlTemplate: "https://example.org/blog/view?seq={seq}", publishedAtPath: "day", publishedAtUnit: "yyyymmdd" } } as never);
  assert.deepEqual(days.map((c) => c.publishedAt?.toISOString() ?? null), ["2026-09-22T00:00:00.000Z", null], "February 30 is no date");
  const changelog = await fetchWebList(source({ url: `${site}/changelog.html`, parseMode: "docusaurus_changelog", publishedAtUtcOffset: "+00:00" }));
  assert.deepEqual(changelog.map((c) => c.publishedAt?.toISOString() ?? null), ["2026-09-24T00:00:00.000Z"]);
  const fetchDate = async (path: string, offset?: string) => (await fetchDetail(
    `${site}/${path}`,
    source({ detail: { maxFetches: 20, publishedAtUtcOffset: offset } }),
    { date: true, title: false, summary: false, body: false },
  )).publishedAt?.toISOString() ?? null;
  assert.deepEqual([
    await fetchDate("ld-post"),
    await fetchDate("ld-post", "+00:00"),
    await fetchDate("ld-z", "+08:00"),
    await fetchDate("ld-offset", "+08:00"),
    await fetchDate("gov-post", "+08:00"),
    await fetchDate("court-post", "+00:00"),
  ], [
    "2026-09-23T16:00:00.000Z",
    "2026-09-24T00:00:00.000Z",
    "2026-09-24T10:30:00.000Z",
    "2026-09-24T05:00:00.000Z",
    "2026-09-23T16:00:00.000Z",
    "2026-09-24T10:30:00.000Z",
  ]);
});

test("Anthropic News yields one headline per article without navigation or summaries", () => {
  const news = industry.sources.find((entry) => entry.id === "web-anthropic-news");
  assert.ok(news?.config.url);
  const html = `<nav><a href="/news/features"><h3>Features</h3></a></nav>
    <main>
      <a href="/news/announcements" title="Announcements">Announcements</a>
      <a href="/research/report"><h3>Research report</h3></a>
      <a href="/news/update"><h3>Risk update</h3><p>Report summary</p></a>
      <a href="/news/update"><span><h3>Risk update</h3></span></a>
      <a href="/news/launch"><span><h3>Product launch</h3></span></a>
      <a tabindex="-1" href="/news/launch"><h3>Product launch</h3></a>
    </main>`;
  const items = fromHtml(html, news.config.url, source(news.config));
  assert.deepEqual(items.map(({ url, title }) => [url, title]), [
    ["https://www.anthropic.com/news/update", "Risk update"],
    ["https://www.anthropic.com/news/launch", "Product launch"],
  ]);
});

test("government and court listing dates from native HTML fields use their source offsets", () => {
  const government = fromHtml(
    `<ul><li><a href="/notices/policy">Government policy notice</a><span class="publish-date">2026年9月24日 10:30</span></li></ul>`,
    `${site}/gov-list`,
    source({ url: `${site}/gov-list`, itemSelector: "li", linkSelector: "a", titleSelector: "a", publishedAtSelector: ".publish-date", publishedAtUtcOffset: "+08:00" }),
  );
  const court = fromHtml(
    `<ul><li><a href="/judgments/case">Court judgment notice</a><time datetime="2026-09-24T10:30">2026-09-24 10:30</time></li></ul>`,
    `${site}/court-list`,
    source({ url: `${site}/court-list`, itemSelector: "li", linkSelector: "a", titleSelector: "a", publishedAtSelector: "time", publishedAtUtcOffset: "+00:00" }),
  );
  assert.deepEqual([government[0]?.publishedAt?.toISOString(), court[0]?.publishedAt?.toISOString()], [
    "2026-09-24T02:30:00.000Z",
    "2026-09-24T10:30:00.000Z",
  ]);
});
