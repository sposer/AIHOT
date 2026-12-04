import { SITE } from "@aihot/industry/site";
import { useLoaderData } from "react-router";
import type { Route } from "./+types/report-latest";
import type { ReportDetail, ReportNavigationEntry } from "@aihot/contracts/site";
import { loadOr404, queryString, routeHeaders } from "../lib/api.server";
import { pageMeta, scopedTitle } from "../lib/seo";
import { beijingDate } from "../lib/format";
import { EmptyState } from "../components/ui/Page";
import { ReportLayout } from "../features/report/ReportLayout";
import { ReportPaper } from "../features/report/ReportPaper";
import { EDITION, kindFromPath, latestScope, reportPath, reportTitle } from "../features/report/format";

export async function loader({ request, params }: Route.LoaderArgs) {
  const kind = kindFromPath(new URL(request.url).pathname);
  const scope = latestScope(params.domain);
  const { index, report } = await loadOr404<{ index: ReportNavigationEntry[]; report: ReportDetail | null }>(`/api/site/reports/${kind}/latest-page${queryString({ domain: scope === "all" ? null : scope })}`, { signal: request.signal });
  return { kind, scope, report, index, today: beijingDate(Date.now()) };
}

export function meta({ loaderData }: Route.MetaArgs) {
  const kind = loaderData?.kind ?? "daily";
  const scope = loaderData?.scope ?? "all";
  const report = loaderData?.report;
  const title = scopedTitle(reportTitle(kind), scope);
  return pageMeta({
    title, description: `${SITE.name} 最新${title}，${EDITION[kind]}（北京时间），汇总本期重要事件。`,
    path: reportPath(kind, scope), noindex: !report,
    image: report ? `/og/reports/${report.kind}/${report.scope}/${report.key}.png` : `/og/pages/${kind}.png`,
  });
}

export function headers({ errorHeaders }: Route.HeadersArgs) {
  return routeHeaders({ "Cache-Control": "public, max-age=0, s-maxage=600, stale-while-revalidate=300" }, errorHeaders);
}

export default function ReportLatestPage() {
  const { kind, scope, report, index, today } = useLoaderData<typeof loader>();
  return (
    <ReportLayout kind={kind} scope={scope} index={index} current={report?.key ?? null} today={today}>
      {report ? <ReportPaper report={report} index={index} /> : (
        <EmptyState title={<h1 id="report-start">还没有发布{reportTitle(kind)}</h1>}>第一期发布后会出现在这里。</EmptyState>
      )}
    </ReportLayout>
  );
}
