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
import { Badge, Card, Empty, PageHeader, StatTile, btn } from "@/components/ui";
import type { OnTimeKpi } from "@/domain/kpi";

export const metadata = { title: "Weekly review" };

const pct = (k: OnTimeKpi) => (k.rate == null ? "—" : `${Math.round(k.rate * 100)}%`);

function KpiBar({ k }: { k: OnTimeKpi }) {
  if (!k.denominator) return <span className="text-xs text-slate">no units due</span>;
  const w = (n: number) => `${(n / k.denominator) * 100}%`;
  return (
    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100" role="img" aria-label={`${k.onTime} on time, ${k.late} late, ${k.openOverdue} still open of ${k.denominator}`}>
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
    <>
      <PageHeader title="Weekly review" subtitle={<>Units due {formatInZone(w.from)} → {formatInZone(w.to)} GST. On time means a verified handover at or before the due time; a Shopify fulfillment alone does not count.</>} />
      {gaps.length > 0 && (
        <p role="alert" className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">
          Coverage warning: {gaps.map((g) => `${g.id} is ${g.label.toLowerCase()}`).join("; ")}. Figures for those stores may be incomplete.
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatTile label="On-time handover" value={pct(k)} sub={`${k.onTime} of ${k.denominator} units due`} tone="green" />
        <StatTile label="Late handover" value={k.late} tone={k.late ? "amber" : "neutral"} />
        <StatTile label="Overdue, not handed over" value={k.openOverdue} tone={k.openOverdue ? "red" : "neutral"} />
        <StatTile label="Booked, no pickup proof" value={k.missingProof} tone={k.missingProof ? "amber" : "neutral"} hint="Overdue units with an AWB but no verified pickup scan" />
        <StatTile label="Units with coverage gaps" value={k.coverageGaps} tone={k.coverageGaps ? "amber" : "neutral"} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="By lane">
          {w.byLane.length === 0 ? <Empty>No units due this week.</Empty> : (
            <ul className="space-y-3 text-sm">
              {w.byLane.map((l) => (
                <li key={l.laneId}>
                  <div className="flex justify-between"><span className="font-mono text-xs">{l.laneId}</span><span className="tabular text-xs">{pct(l.kpi)} · {l.kpi.onTime}/{l.kpi.denominator}</span></div>
                  <KpiBar k={l.kpi} />
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 flex gap-3 text-xs text-slate"><span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-emerald-600" />on time</span><span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-amber-500" />late</span><span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-red-600" />still open</span></p>
        </Card>
        <Card title="By store">
          <ul className="space-y-3 text-sm">
            {w.byStore.map((x) => (
              <li key={x.storeId}>
                <div className="flex justify-between"><span>{x.storeId.toUpperCase()}</span><span className="tabular text-xs">{pct(x.kpi)} · {x.kpi.onTime}/{x.kpi.denominator}</span></div>
                <KpiBar k={x.kpi} />
              </li>
            ))}
          </ul>
          <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate">Washer recovery</h3>
          <ul className="tabular mt-1 grid grid-cols-2 gap-1 text-sm">
            {(["release_needed", "booked_no_pickup", "held", "needs_review", "handed_over"] as const).map((b) => <li key={b}>{WASHER_BUCKET_LABEL[b]}: <strong>{w.washers.buckets[b].units}</strong></li>)}
          </ul>
        </Card>
      </div>

      <Card title="Exceptions by cause" className="mt-4">
        {w.casesByCause.length === 0 ? <Empty>No cases.</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-sm">
              <caption className="sr-only">Review cases by cause</caption>
              <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Cause</th><th className="pr-2">Type</th><th className="pr-2 text-right">Opened this week</th><th className="pr-2 text-right">Resolved this week</th><th className="text-right">Open now</th></tr></thead>
              <tbody className="tabular divide-y divide-slate-100">
                {w.casesByCause.map((c) => (
                  <tr key={`${c.cause}-${c.type}`}><td className="py-1 pr-2">{c.cause ?? "—"}</td><td className="pr-2">{CASE_TYPE_LABEL[c.type] ?? c.type}</td><td className="pr-2 text-right">{c.opened}</td><td className="pr-2 text-right">{c.resolved}</td><td className="text-right">{c.open}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="SOP experiments (proposed by Alex, approved by the Logistics Lead)" className="mt-4">
        {w.experiments.length === 0 ? <Empty>No proposals yet. Alex proposes one when a cause repeats.</Empty> : (
          <ul className="space-y-3">
            {w.experiments.map((e) => (
              <li key={e.id} className="rounded-lg border border-slate-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">{e.title}</span>
                  <Badge tone={e.status === "approved" ? "green" : e.status === "rejected" ? "red" : e.status === "completed" ? "neutral" : "amber"}>{e.status}</Badge>
                </div>
                <p className="mt-1">{e.proposedChange}</p>
                {e.rationale && <p className="mt-1 text-xs text-slate">{e.rationale}</p>}
                <p className="mt-1 text-xs text-slate">Scope: {Object.entries(e.scope).map(([k2, v]) => `${k2} ${v}`).join(", ") || "all"} · {e.exampleCaseIds.length} example case(s)</p>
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
    </>
  );
}
