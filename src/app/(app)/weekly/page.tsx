import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { weeklyReview } from "@/services/queries";
import { CASE_TYPE_LABEL } from "@/lib/labels";
import { WASHER_BUCKET_LABEL } from "@/domain/washers";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, PageHeader, StatTile, btn, cx, tbl } from "@/components/ui";
import type { OnTimeKpi } from "@/domain/kpi";

export const metadata = { title: "Weekly review" };

const pct = (k: OnTimeKpi) => (k.rate == null ? "—" : `${Math.round(k.rate * 100)}%`);

function KpiBar({ k }: { k: OnTimeKpi }) {
  if (!k.denominator) return <span className="text-xs text-muted">no units due</span>;
  const w = (n: number) => `${(n / k.denominator) * 100}%`;
  return (
    <div className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full bg-chip" role="img" aria-label={`${k.onTime} on time, ${k.late} late, ${k.openOverdue} still open of ${k.denominator}`}>
      <span style={{ width: w(k.onTime) }} className="bg-emerald-600" />
      <span style={{ width: w(k.late) }} className="bg-amber-500" />
      <span style={{ width: w(k.openOverdue) }} className="bg-red-600" />
    </div>
  );
}

export default async function WeeklyPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const w = await weeklyReview(getDb(), actor, store);
  const k = w.overall;
  const gaps = w.coverage.filter((c) => c.label !== "Live" && c.label !== "Demo");

  return (
    <div className="space-y-6">
      <PageHeader title="Weekly review" subtitle={<>Units due <span className="tabular">{formatInZone(w.from)}</span> → <span className="tabular">{formatInZone(w.to)}</span> GST. On time means a verified handover at or before the due time; a Shopify fulfillment alone does not count.</>} />
      {gaps.length > 0 && (
        <p role="alert" className="rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-4 py-3 text-sm text-[#6b4100]">
          Coverage warning: {gaps.map((g) => `${g.id} is ${g.label.toLowerCase()}`).join("; ")}. Figures for those stores may be incomplete.
        </p>
      )}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        <StatTile label="On-time handover" value={pct(k)} sub={`${k.onTime} of ${k.denominator} units due`} tone="green" />
        <StatTile label="Late handover" value={k.late} tone={k.late ? "amber" : "neutral"} />
        <StatTile label="Overdue, not handed over" value={k.openOverdue} tone={k.openOverdue ? "red" : "neutral"} />
        <StatTile label="Booked, no pickup proof" value={k.missingProof} tone={k.missingProof ? "amber" : "neutral"} hint="Overdue units with an AWB but no verified pickup scan" />
        <StatTile label="Units with coverage gaps" value={k.coverageGaps} tone={k.coverageGaps ? "amber" : "neutral"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="By lane">
          {w.byLane.length === 0 ? <Empty>No units due this week.</Empty> : (
            <ul className="space-y-4 text-sm">
              {w.byLane.map((l) => (
                <li key={l.laneId}>
                  <div className="flex flex-wrap justify-between gap-2"><span className="font-mono text-xs font-semibold text-ink">{l.laneId}</span><span className="tabular text-xs text-muted"><span className="font-semibold text-ink">{pct(l.kpi)}</span> · {l.kpi.onTime}/{l.kpi.denominator}</span></div>
                  <KpiBar k={l.kpi} />
                </li>
              ))}
            </ul>
          )}
          <p className="mt-4 flex flex-wrap gap-3 border-t border-line-2 pt-3 text-xs text-muted"><span><span className="mr-1.5 inline-block size-2 rounded-full bg-emerald-600" />on time</span><span><span className="mr-1.5 inline-block size-2 rounded-full bg-amber-500" />late</span><span><span className="mr-1.5 inline-block size-2 rounded-full bg-red-600" />still open</span></p>
        </Card>
        <Card title="By store">
          <ul className="space-y-4 text-sm">
            {w.byStore.map((x) => (
              <li key={x.storeId}>
                <div className="flex flex-wrap justify-between gap-2"><span className="font-mono text-xs font-semibold text-ink">{x.storeId.toUpperCase()}</span><span className="tabular text-xs text-muted"><span className="font-semibold text-ink">{pct(x.kpi)}</span> · {x.kpi.onTime}/{x.kpi.denominator}</span></div>
                <KpiBar k={x.kpi} />
              </li>
            ))}
          </ul>
          <h3 className="mt-5 border-t border-line-2 pt-4 text-[13px] font-semibold text-ink">Washer recovery</h3>
          <ul className="tabular mt-2 grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-2">
            {(["release_needed", "booked_no_pickup", "held", "needs_review", "handed_over"] as const).map((b) => <li key={b} className="flex justify-between gap-2 text-muted">{WASHER_BUCKET_LABEL[b]}: <strong className="font-semibold text-ink">{w.washers.buckets[b].units}</strong></li>)}
          </ul>
        </Card>
      </div>

      <Card title="Exceptions by cause" flush>
        {w.casesByCause.length === 0 ? <div className="p-5"><Empty>No cases.</Empty></div> : (
          <div className="relative overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[560px]")}>
              <caption className="sr-only">Review cases by cause</caption>
              <thead><tr><th className={tbl.th}>Cause</th><th className={tbl.th}>Type</th><th className={cx(tbl.th, "text-right")}>Opened this week</th><th className={cx(tbl.th, "text-right")}>Resolved this week</th><th className={cx(tbl.th, "text-right")}>Open now</th></tr></thead>
              <tbody className="tabular">
                {w.casesByCause.map((c) => (
                  <tr key={`${c.cause}-${c.type}`} className="hover:bg-pane"><td className={cx(tbl.td, "font-mono text-xs text-ink")}>{c.cause ?? "—"}</td><td className={cx(tbl.td, "text-ink-3")}>{CASE_TYPE_LABEL[c.type] ?? c.type}</td><td className={cx(tbl.td, "text-right")}>{c.opened}</td><td className={cx(tbl.td, "text-right")}>{c.resolved}</td><td className={cx(tbl.td, "text-right font-semibold")}>{c.open}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="SOP experiments (proposed by Alex, approved by the Logistics Lead)">
        {w.experiments.length === 0 ? <Empty>No proposals yet. Alex proposes one when a cause repeats.</Empty> : (
          <ul className="space-y-3">
            {w.experiments.map((e) => (
              <li key={e.id} className="rounded-lg border border-line bg-pane p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">{e.title}</span>
                  <Badge tone={e.status === "approved" ? "green" : e.status === "rejected" ? "red" : e.status === "completed" ? "neutral" : "amber"}>{e.status}</Badge>
                </div>
                <p className="mt-1.5 text-ink-3">{e.proposedChange}</p>
                {e.rationale && <p className="mt-1 text-xs text-muted">{e.rationale}</p>}
                <p className="mt-1 text-xs text-muted">Scope: {Object.entries(e.scope).map(([k2, v]) => `${k2} ${v}`).join(", ") || "all"} · {e.exampleCaseIds.length} example case(s)</p>
                {e.status === "proposed" && can(user.role, "sop.approve") && (
                  <div className="mt-2 flex gap-2">
                    <ActionForm action={act.sopDecisionAction} submit="Approve trial" submitClassName={btn.small}><input type="hidden" name="experimentId" value={e.id} /><input type="hidden" name="decision" value="approved" /></ActionForm>
                    <ActionForm action={act.sopDecisionAction} submit="Reject" submitClassName={btn.small}><input type="hidden" name="experimentId" value={e.id} /><input type="hidden" name="decision" value="rejected" /></ActionForm>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
