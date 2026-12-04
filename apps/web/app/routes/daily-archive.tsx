import { SITE } from "@aihot/industry/site";
import { Link, useLoaderData } from "react-router";
import type { ReportIndexEntry } from "@aihot/contracts/site";
import { loadOr404, queryString, routeHeaders } from "../lib/api.server";
import { pageMeta, scopedTitle } from "../lib/seo";
import { beijingDate, beijingWeekday } from "../lib/format";
import { ReportLayout } from "../features/report/ReportLayout";
import { archiveGroups, latestScope, reportPath, reportArchivePath, reportTitle } from "../features/report/format";
import { Rows, SectionPage } from "../features/report/ReportPaper";
import { Nameplate } from "../features/report/Nameplate";

export async function loader({ request, params }: { request: Request; params: { domain?: string } }) {
  const scope = latestScope(params.domain);
  const { items: index } = await loadOr404<{ items: ReportIndexEntry[] }>(`/api/site/reports/daily${queryString({ domain: scope === "all" ? null : scope })}`, { signal: request.signal });
  return { scope, index, today: beijingDate(Date.now()) };
}

export function meta({ loaderData }: { loaderData: Awaited<ReturnType<typeof loader>> | undefined }) {
  const scope = loaderData?.scope ?? "all";
  const edition = scopedTitle(reportTitle("daily"), scope);
  return pageMeta({ title: `${edition} · 历史存档`, description: `按日期浏览 ${SITE.name} 历期${edition}，查阅当日要闻。`, path: reportArchivePath(scope), image: "/og/pages/daily.png", noindex: !loaderData?.index.length });
}

export function headers({ errorHeaders }: { errorHeaders?: Headers }) {
  return routeHeaders({ "Cache-Control": "public, max-age=0, s-maxage=600, stale-while-revalidate=300" }, errorHeaders);
}

export default function DailyArchive() {
  const { scope, index, today } = useLoaderData<typeof loader>();
  const months = archiveGroups("daily", index);
  return (
    <ReportLayout kind="daily" scope={scope} index={index} current={null} today={today}>
      <div className="@container">
        <header className="pt-5 lg:pt-0">
          <div className="flex items-center justify-between gap-4 text-[12px] text-ink-4">
            <span>{SITE.name} · {reportTitle("daily")}</span>
            <span>
              共 <span className="num">{index.length}</span> 期
            </span>
          </div>
          <div className="py-6 @[880px]:py-8">
            <h1 id="report-start">
              <span className="sr-only">日报合订本</span>
              <Nameplate which="archive" className="block h-[50px] w-auto @[520px]:h-[70px] @[880px]:h-[98px]" />
            </h1>
          </div>
          <div aria-hidden="true" className="border-t border-line-strong" />
        </header>
        {months.map((m) => (
          <SectionPage key={m.id} id={`m-${m.id}`} label={m.label}>
            <Rows items={m.entries}>
              {(e, cell) => (
                <Link key={e.key} to={reportPath("daily", scope, e.key)} prefetch="intent" className={`group flex gap-4 py-4 ${cell}`}>
                  <span className="flex w-9 shrink-0 flex-col items-center">
                    <span className="num text-[24px] font-black leading-none tracking-[-0.03em] text-ink transition-colors group-hover:text-accent">{e.key.slice(8, 10)}</span>
                    <span className="mt-1.5 text-[10.5px] leading-none text-ink-4">{beijingWeekday(e.key).replace("星期", "周")}</span>
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[15px] font-bold leading-[1.55] text-ink transition-colors group-hover:text-accent">{e.title ?? `${reportTitle("daily")} ${e.key}`}</span>
                    <span className="mt-1 block text-[12px] text-ink-4">
                      <span className="num">{e.count}</span> 件大事
                    </span>
                  </span>
                </Link>
              )}
            </Rows>
          </SectionPage>
        ))}
      </div>
    </ReportLayout>
  );
}
