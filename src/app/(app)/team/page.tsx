import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { teamPerformance, type DurationKpi, type StoreSplit } from "@/services/team";
import { durationUnit, formatDuration, isPeriod, PERIODS, type Period } from "@/domain/team-kpi";
import { BoardBanners } from "@/components/orders/board-banners";
import { formatInZone } from "@/domain/time";
import { Card, Forbidden, PageHeader, cx, tbl } from "@/components/ui";
import { Help } from "@/components/help";
import { KpiCard } from "@/components/orders/kpi-card";
import { StoreSwitch } from "@/components/orders/orders-filters";
import { TrendBars } from "@/components/orders/trend-bars";

export const metadata = { title: "Team performance" };

export default async function TeamPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "kpi.team")) return <Forbidden what="see team performance" />;
  const store = await currentStore(sp.store);
  const period: Period = isPeriod(sp.period) ? sp.period : "7d";
  const db = getDb();
  const t = await teamPerformance(db, actor, { store, period }, new Date());
  const all = store === "all" && user.storeIds.length > 1;
  // ALEX columns only for roles that may see ALEX (never Logistics).
  const seesAlex = can(user.role, "openclaw.view");
  const ids = user.storeIds;
  const split = (x: StoreSplit) => (all ? ids.map((id) => `${id.toUpperCase()} ${x.byStore[id] ?? 0}`).join(" · ") : null);
  // Store splits use the headline's unit, so the stores compare at a glance.
  const durSplit = (d: DurationKpi) => (all && d.n ? ids.map((id) => `${id.toUpperCase()} ${formatDuration(d.byStore[id] ?? null, durationUnit(d.avgMs))}`).join(" · ") : null);
  const durFoot = (d: DurationKpi) => (d.n ? `based on ${d.n} order${d.n === 1 ? "" : "s"}` : "no data in this period");
  const periodLabel = PERIODS.find((p) => p.id === period)?.label ?? "";
  const trendLabel = period === "7d" ? "Last 7 days" : "Last 14 days";
  const qs = (p: Period) => `/team?period=${p}${sp.store ? `&store=${sp.store}` : ""}`;

  return (
    <>
      <PageHeader title="Team performance" subtitle="Are orders being processed smoothly? Numbers for the whole team, and per person." />

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Period" className="flex max-w-full overflow-x-auto rounded-lg bg-chip p-0.5">
          {PERIODS.map((p) => (
            <Link key={p.id} href={qs(p.id)} aria-current={p.id === period ? "true" : undefined} className={cx("whitespace-nowrap rounded-md px-3 py-1.5 text-[13px] font-semibold transition-colors", p.id === period ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink")}>
              {p.label}
            </Link>
          ))}
        </nav>
        <StoreSwitch store={store} storeIds={user.storeIds} />
      </div>

      <div className="space-y-6">
        <div className="space-y-2 empty:hidden">
          <BoardBanners banners={{ ...t.banners, demo: false, trackingUnverified: false }} staleWhat="Numbers" />
        </div>
        <section aria-labelledby="flow-h">
          <h2 id="flow-h" className="mb-3 text-[15px] font-semibold text-ink">
            {periodLabel}: orders through each step
          </h2>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <KpiCard title="Orders received" value={t.received.all} split={split(t.received)} meaning="New orders customers placed." tone="amber" />
            <KpiCard title="Processed (AWB created)" value={t.processed.all} split={split(t.processed)} meaning="Orders that got a shipping label." tone="violet" help="processed" />
            <KpiCard title="Shipped (picked up)" value={t.shipped.all} split={split(t.shipped)} meaning="Orders the carrier actually collected." tone="blue" help="picked_up" />
            <KpiCard title="Delivered" value={t.delivered.all} split={split(t.delivered)} meaning="Orders the carrier confirmed as delivered." tone="green" />
          </div>
        </section>

        <section aria-labelledby="now-h">
          <h2 id="now-h" className="mb-3 text-[15px] font-semibold text-ink">
            Right now
          </h2>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <KpiCard title="Not picked up yet" value={t.pendingNow.all} split={split(t.pendingNow)} meaning="New + AWB created orders the carrier has not collected." tone="amber" />
            <KpiCard title="Late now" value={t.lateNow.all} split={split(t.lateNow)} meaning="Orders past the time they should have moved." tone="red" help="late" href="/needs-action?late=1" alert={t.lateNow.all > 0} />
            <KpiCard title="Problems now" value={t.problemsNow.all} split={split(t.problemsNow)} meaning="Orders someone must fix." tone="red" href="/needs-action?stage=problem" alert={t.problemsNow.all > 0} />
            <KpiCard
              title="On-time %"
              value={t.onTime.rate == null ? "—" : `${Math.round(t.onTime.rate * 100)}%`}
              split={t.onTime.denominator ? `${t.onTime.onTime} of ${t.onTime.denominator} items handed over on time · ${t.onTime.late} left late · ${t.onTime.openOverdue} still not picked up` : null}
              meaning="Share of items (order lines) handed to the carrier before the cut-off."
              foot={t.onTime.denominator ? (t.onTime.coverageGaps ? `${t.onTime.coverageGaps} of these items come from a store whose order data is incomplete` : null) : "no data in this period"}
              tone="green"
              help="on_time"
            />
          </div>
        </section>

        <section aria-labelledby="speed-h">
          <h2 id="speed-h" className="mb-3 text-[15px] font-semibold text-ink">
            How fast ({periodLabel.toLowerCase()})
          </h2>
          <div className="grid gap-3 sm:grid-cols-3">
            <KpiCard title="Avg time to process" value={formatDuration(t.timeToProcess.avgMs)} split={durSplit(t.timeToProcess)} meaning="From order placed to AWB created (pre-orders not counted)." foot={durFoot(t.timeToProcess)} tone="violet" />
            <KpiCard title="Avg time to pickup" value={formatDuration(t.timeToPickup.avgMs)} split={durSplit(t.timeToPickup)} meaning="From AWB created to carrier pickup." foot={durFoot(t.timeToPickup)} tone="blue" />
            <KpiCard title="Avg delivery time" value={formatDuration(t.deliveryTime.avgMs)} split={durSplit(t.deliveryTime)} meaning="From pickup to delivery." foot={durFoot(t.deliveryTime)} tone="green" />
          </div>
        </section>

        <div className="space-y-4">
          <Card title="Who did what" flush>
            {t.people == null ? (
              <p className="p-5 text-sm text-muted">Team totals only. The per-person table is visible to the Operations Specialist and the Admin / Owner.</p>
            ) : t.people.length === 0 ? (
              <p className="p-5 text-sm text-muted">Nobody recorded any work in this app in this period.</p>
            ) : (
              <>
                <ul className="divide-y divide-line-2 md:hidden" aria-label={`Work per person, ${periodLabel}`}>
                  {t.people.map((r) => {
                    const items = [
                      ["AWB lines entered or uploaded", r.awbsRecorded],
                      ...(seesAlex
                        ? [
                            ["Sent to ALEX", r.sentToOpenClaw],
                            ["Processed by ALEX", r.processedByOpenClaw],
                          ]
                        : []),
                      ["Problems fixed", r.problemsFixed],
                      ["Follow-ups", r.followUps],
                      ["Holds placed", r.holdsPlaced],
                    ].filter(([, v]) => (v as number) > 0) as [string, number][];
                    return (
                      <li key={r.userId} className="px-5 py-3">
                        <div className="font-medium text-ink">{r.name}</div>
                        <div className="text-xs text-muted">{ROLE_LABEL[r.role]}</div>
                        <p className="tabular mt-1.5 text-sm text-ink-3">
                          {items.length ? items.map(([k, v]) => `${k}: ${v}`).join(" · ") : "No counted work"}
                        </p>
                        <p className="mt-0.5 text-xs text-muted">Last active {r.lastActiveAt ? formatInZone(r.lastActiveAt) : "—"}</p>
                      </li>
                    );
                  })}
                </ul>
                <div className="relative hidden overflow-x-auto md:block">
                  <table className={cx(tbl.table, "min-w-[760px]")}>
                    <caption className="sr-only">Work per person, {periodLabel}</caption>
                    <thead>
                      <tr>
                        <th scope="col" className={tbl.th}>Person</th>
                        <th scope="col" className={cx(tbl.th, "text-right")}>
                          <span className="inline-flex items-center gap-1">
                            AWB lines entered or uploaded <Help k="awb_lines" align="right" />
                          </span>
                        </th>
                        {seesAlex && <th scope="col" className={cx(tbl.th, "text-right")}>Sent to ALEX</th>}
                        {seesAlex && <th scope="col" className={cx(tbl.th, "text-right")}>Processed by ALEX</th>}
                        <th scope="col" className={cx(tbl.th, "text-right")}>Problems fixed</th>
                        <th scope="col" className={cx(tbl.th, "text-right")}>Follow-ups</th>
                        <th scope="col" className={cx(tbl.th, "text-right")}>Holds placed</th>
                        <th scope="col" className={tbl.th}>Last active</th>
                      </tr>
                    </thead>
                    <tbody>
                      {t.people.map((r) => {
                        const n = (v: number) => <td className={cx(tbl.td, "tabular text-right text-[15px]", v ? "font-semibold text-ink" : "text-subtle")}>{v}</td>;
                        return (
                          <tr key={r.userId} className="hover:bg-pane">
                            <td className={tbl.td}>
                              <div className="font-medium text-ink">{r.name}</div>
                              <div className="text-xs text-muted">{ROLE_LABEL[r.role]}</div>
                            </td>
                            {n(r.awbsRecorded)}
                            {seesAlex && n(r.sentToOpenClaw)}
                            {seesAlex && n(r.processedByOpenClaw)}
                            {n(r.problemsFixed)}
                            {n(r.followUps)}
                            {n(r.holdsPlaced)}
                            <td className={cx(tbl.td, "tabular whitespace-nowrap text-xs text-muted")}>{r.lastActiveAt ? formatInZone(r.lastActiveAt) : "—"}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="border-t border-line-2 px-5 py-3 text-xs leading-relaxed text-muted">
                  Counts come from actions done in this app. Work done directly in Shopify or the SMSA portal is not visible here, except when it shows up as an AWB on the order. Actions done through Ask Alex count for the person who confirmed them.
                </p>
              </>
            )}
          </Card>
          <Card title={`Day by day · ${trendLabel}`}>
            <TrendBars days={t.trend} />
          </Card>
        </div>
      </div>
    </>
  );
}
