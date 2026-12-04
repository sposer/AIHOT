import { SITE } from "@aihot/industry/site";
import { data, useLoaderData } from "react-router";
import type { Route } from "./+types/report-detail";
import type { ReportDetail, ReportNavigationEntry, ReportKind } from "@aihot/contracts/site";
import { apiGet, loadOr404, queryString, routeHeaders } from "../lib/api.server";
import { pageMeta, scopedTitle, titled } from "../lib/seo";
import { beijingDate } from "../lib/format";
import { ReportLayout } from "../features/report/ReportLayout";
import { ReportPaper } from "../features/report/ReportPaper";
import { kindFromPath, detailScope, reportPath, reportTitle } from "../features/report/format";

const PATTERN: Record<ReportKind, RegExp> = {
  daily: /^\d{4}-\d{2}-\d{2}$/,
  weekly: /^\d{4}-W\d{2}$/,
  monthly: /^\d{4}-\d{2}$/,
};

export async function loader({ request, params }: Route.LoaderArgs) {
  const kind = kindFromPath(new URL(request.url).pathname);
  const scope = detailScope(params.scope);
  const key = params.key ?? "";
  if (!PATTERN[kind].test(key)) throw data({ message: "not_found" }, { status: 404 });
  const query = queryString({ domain: scope === "all" ? null : scope });
  const [report, { items: index }] = await Promise.all([
    loadOr404<ReportDetail>(`/api/site/reports/${kind}/${key}${query}`, { signal: request.signal }),
    apiGet<{ items: ReportNavigationEntry[] }>(`/api/site/reports/${kind}/navigation/${key}${query}`, { signal: request.signal }),
  ]);
  return { report, index, today: beijingDate(Date.now()) };
}

export function meta({ loaderData }: Route.MetaArgs) {
  if (!loaderData) return [{ title: titled("报告不存在") }, { name: "robots", content: "noindex" }];
  const r = loaderData.report;
  const edition = scopedTitle(reportTitle(r.kind), r.scope);
  const title = `${edition} ${r.key}`;
  return pageMeta({
    title,
    description: `${title}：${r.lead?.leadParagraph || r.overview?.slice(0, 150) || `${SITE.name} 本期要闻与事件回顾。`}`,
    path: reportPath(r.kind, r.scope, r.key),
    image: `/og/reports/${r.kind}/${r.scope}/${r.key}.png`,
    article: {
      "@type": "NewsArticle", headline: r.lead?.title || title,
      datePublished: r.generatedAt, dateModified: r.generatedAt, articleSection: edition,
      author: { "@type": "Organization", name: SITE.organization.name },
    },
  });
}

export function headers({ errorHeaders }: Route.HeadersArgs) {
  return routeHeaders({ "Cache-Control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=600" }, errorHeaders);
}

export default function ReportDetailPage() {
  const { report, index, today } = useLoaderData<typeof loader>();
  return (
    <ReportLayout kind={report.kind} scope={report.scope} index={index} current={report.key} today={today}>
      <ReportPaper report={report} index={index} />
    </ReportLayout>
  );
}
