# 信源

信源在后台“信源”页管理：新建、试抓一次看看抓到什么、改频率、启停、看失败原因和最近的条目。首次启动时会导入 [`industry/sources.json`](../industry/sources.json) 中的配置；完整信源名单和 URL 只在该文件维护，本文不重复罗列。

## 创建时确定获取策略

`industry/sources.json` 和后台新建页使用同一套信源模型。创建时就确定：

- `kind` 和类型专属地址或查询参数
- `interval_minutes` 抓取间隔
- `config` 中的请求方法与请求头、列表解析规则、详情页补抓、`fetchPublicContent` 正文抓取、URL 允许或拒绝前缀、排序和噪声过滤
- `participation_mode`、分级、标签，以及站内和联合输出是否允许全文
- `domains`：信源覆盖领域，只作为来源上下文；不为该来源的文章分配领域，也不是文章归属的回退值。文章领域由逐篇结构化分析或人工 override 决定，见[精选与校准](selection.md)。

之后可以在后台修改、试抓和手工强制抓取。每种 `kind` 支持的 `config` 项以 `packages/backend/src/sources/config-keys.ts` 为准；不认识的配置在保存和抓取边界都会明确拒绝，不会退回通用解析。

## 六种信源

| 类型 | 适合 | 需要 |
|---|---|---|
| `rss` | 有 RSS / Atom 的博客、媒体、Substack、公众号转 RSS 服务 | 无 |
| `web_list` | 没有 RSS 的网页列表（新闻页、博客列表、更新日志） | 写选择器；抓不到时可以经 Jina Reader 渲染（按次计费） |
| `json_list` | 返回 JSON 的接口（GitHub Releases 等） | 写字段路径 |
| `x_search` | X（推特）账号 | SocialData 的 key，按请求计费 |
| `mp_account` | 微信公众号 | 极致了（Dajiala）的 key，按请求计费 |
| `external` | 你自己的脚本推送进来的内容 | `INGEST_TOKEN`，见下文 |

### rss

```json
{ "feedUrl": "https://example.com/feed.xml" }
```

RSS、RDF 的 `content:encoded` 和 Atom 的 `content` 默认作为正文候选；只给摘要的订阅设置 `contentIsBody: false`，这些字段保留为 `excerpt`，文章正文保持 pending。Nature Medicine 使用此配置：摘要先进入资料流程，随后由现有原文页面提取器取得正文并形成新 revision，再进入分析；不靠字段名或摘要长度推断全文。它的 `site_fulltext` 仍为关闭状态，公开页面继续只展示摘要和原文链接，内部取得正文不改变展示许可。

`summaryIsBody: true` 表示 RSS 的 `description` 本身就是全文，默认关闭。`fetchPublicContent: true` 请求补抓缺失正文，不会替换已经确认的完整订阅正文；它与站内、对外的全文展示许可独立。`allowCategories` / `denyCategories` 按订阅里的分类过滤。

### web_list

```json
{
  "url": "https://example.com/news",
  "itemSelector": "article",
  "linkSelector": "a",
  "titleSelector": "h2",
  "publishedAtSelector": "time"
}
```

- `parseMode`：`html`（默认，用选择器）、`markdown`（经 Jina 渲染后按 Markdown 读）、`docusaurus_changelog`。
- `detail`：列表缺日期、标题或摘要时抓详情页补齐（`publishedAtSelector`、`titleSelector`、`summarySelector` 等）。
- `allowUrlPrefixes` / `denyUrlPrefixes`：只收某些路径下的文章。
- 数值年月日格式的日期或无时区时间按 `publishedAtUtcOffset` 解释，默认 `+08:00`；带显式时区的时间戳保留其瞬时，包括 `Z`、数值 offset、`UTC` 和 `GMT`，不套用配置 offset。

### json_list

```json
{
  "url": "https://api.example.com/releases",
  "itemsPath": "items",
  "titlePaths": ["name"],
  "publishedAtPath": "published_at",
  "urlTemplate": "https://example.com/releases/{id}"
}
```

默认发 GET；需要 POST 时可设置 `method`、`headers` 和 `bodyJson`。用字段路径、过滤条件与 URL 模板把接口记录转换成条目。

### x_search

```json
{ "query": "from:SomeAccount -filter:replies" }
```

普通账号会被自动合并成一次搜索（每次最多二十几个账号），省请求数。

### mp_account

```json
{ "ghid": "gh_xxxxxxxx", "nickname": "公众号名称" }
```

公众号列表按次计费，新文章的正文一并取回。定时检查从上次成功起按当前配置的间隔计算，同时遵守失败退避；预算不足或供应商要求等待时，下一次调度可能更晚。手动检查和队列内部重试独立于定时调度，仍受回执和预算约束。

## 网络出口与复杂站点

`EGRESS_PROXY_URL` 是整个部署唯一的固定出站代理，适合解决服务器到海外公开内容的网络可达性。RSS、网页和 JSON 采集、正文与图片下载及 Jina Reader 请求共用它和现有连接池；模型 API 不经过它，SocialData 与极致了调用保持 `direct` 路由。系统不读取代理列表，也不会逐请求更换 IP。

先按下面的边界选择采集方式：

1. 有稳定 RSS、公开网页列表或 JSON 接口：直接配置对应 `kind`，让条件请求、按域名并发和退避生效
2. 公开页面必须渲染后才能得到稳定列表或详情：使用 Jina；它按请求计费并继续经过回执与预算
3. 需要站点专属登录态、浏览器交互、多步请求，或内置配置无法稳定表达：在独立采集器里完成这些步骤，再通过 `external` 接口推送规范化条目

默认不提供代理池。信源级策略、条件请求、同域名限流与 `Retry-After` 已负责降低请求量和控制重试；轮换出口会让 403、429、超时和慢请求难以归因，也不能替代 Jina、授权访问或站点专属采集逻辑。确实需要特殊网络身份的来源，应由拥有该授权的 external 采集器单独负责，不把轮换逻辑扩散到公共采集链。

## 分级、参与方式与全文

- **分级** `tier`：`T1` 官方一手（官网、官方博客、机构）、`T1_5` 官方账号与准官方创作者、`T2` 媒体与个人、`EXCLUDE_MP` 不参与精选。入选门槛按分级不同（`industry/selection.ts`）。
- **参与方式** `participation_mode`：`editorial` 进精选和全部动态；`hot_signal` 不单独展示，只作为“大家在讨论什么”的热度证据；`isolated` 不进任何公开页面。
- **一手** `first_party`：来源是当事方自己。事件页会优先展示一手报道。
- **全文**：`site_fulltext` 决定站内能不能显示全文，`syndicate_fulltext` 决定全文 RSS 能不能带正文。两者**默认都关**，只显示摘要和原文链接；来源明确允许时再打开。公众号、付费墙内容不会因为技术上抓得到就获得全文展示。

## 抓取频率

每天 04:20 按近 7 天新增的非回灌文章数调频。直接采集的编辑信源通常每 15–60 分钟检查一次。建档满一周、健康、近一周至少成功 7 次且最近一天仍有成功记录的源，列表处理完毕后按以下规则调整：

- 一周新增不超过 1 篇，每 120 分钟检查一次，减少空轮询；恢复产出后在次日调频时重新计算
- 一周内至少 7 次收到 304 的活跃源，按每篇 6 次而非 3 次估算轮询频率，最短仍为 15 分钟

Jina 列表最快每小时一次，普通付费编辑源最长 120 分钟，热度信号源最长 180 分钟。X 合并查询按分组节奏，公众号按各自配置。调频不改写已安排的下次抓取时间，也不绕过失败退避。

同一目标域名的普通请求在进程内限制并发，并在最短间隔上增加可配置的随机抖动；远端对 429 或 503 返回 `Retry-After` 时，该域名的后续请求会等待，RSS、Web、JSON 与 X 的信源调度把它作为最低等待时间且不会缩短原有连续失败退避。详情页按 `detail.maxFetches` 限制每轮总数，并用小并发读取。RSS、Web、JSON、X 和公众号的采集记录共用 HTTP 观测，显示目标域名、`direct` / `egress` 路由、是否经过固定代理、请求数、流量、状态码、排队时间、最慢请求和错误类别。DNS 检查失败或超时也会记录目标和耗时；复用付费回执而没有新网络请求时，不会产生虚构的 HTTP 记录。

直连 RSS、直连网页 GET、无请求体的 JSON GET 会保存 `ETag` / `Last-Modified`，内容未变化时远端返回 304，本轮不重复下载和解析。首次导入完成前不会保存验证器，避免首轮回灌上限导致余下条目永久漏采；Jina 和非 GET 请求不使用这套条件请求。

详情补抓先按入库使用的文章标识去重；订阅链接变更时，继续按同一信源的条目 ID 查找。已知文章不重复占用详情预算，也不会被列表标题覆盖已提取的标题。

正文提取遇到临时 HTTP 错误时，若直接请求未受限流、没有 `Retry-After` 且未进入付费回退，5 分钟后可重试；其余提取异常仍等待至少 10 分钟。由队列定期补调度，连续失败 3 次后改用已有摘要分析。分析阶段的失败次数从零开始。

抓取失败不推进位置，下次从同一处继续；连续失败的信源在后台标红，每周一会在运营群发一份信源周报（配置了飞书内部群时）。

默认超过 6 小时没有新收录时，按可调度信源数判断告警等级，窗口由 `ALERT_QUIET_MINUTES` 设置。统计排除 `COLLECT_KINDS` 和 `COLLECT_SKIP_JINA` 跳过的普通信源，计入单独调度的公众号。过半信源在窗口内最近一次抓取成功，提示当天核查；否则立即告警。等级变化立即通知，恢复收录后发送一次恢复通知。

## 规则：旧文不刷屏

首次发现时原文已经发布超过 48 小时的资料、新信源第一次导入的存量条目、标记为回灌的推送，都按原文时间归档：不进入“今天”，也不推送。这条规则所有入口共用，防止一次性导入历史内容刷屏。

## 外部推送接口

自己写脚本抓的内容，可以推进站里，走和普通采集一样的判重、精选和归组。

```
POST /api/ingest/items
Authorization: Bearer <INGEST_TOKEN>
Content-Type: application/json

{
  "sourceId": "my-crawler",
  "sourceName": "我的抓取脚本",
  "items": [
    { "title": "必填", "url": "必填", "publishedAt": "2026-10-01T08:00:00+08:00", "author": "可选" }
  ]
}
```

- `INGEST_TOKEN` 在 `.env` 里设置，至少 16 位；不设置时接口一律返回 401。
- 每次最多 50 条；每个客户端每分钟最多 10 次。
- 返回 `{"ok": true, "created": <新建条数>}`。缺标题或网址的条目会被跳过，同一请求里重复的网址只取第一条。
- `sourceId` 不存在时会自动建一个 `external` 信源，默认不进公开页面：到后台把它的参与方式改成 `editorial` 才会出现在站上。
- 条目的 `raw._aihot.backfill` 为 `true` 时按历史回灌处理（不进入“今天”、不推送）。
