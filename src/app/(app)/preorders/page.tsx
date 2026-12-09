import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { preorderRows } from "@/services/queries";
import { localDate } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, PageHeader, StatTile, StoreTag, Time, btn, input, link } from "@/components/ui";

export const metadata = { title: "Preorders" };

export default async function PreordersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const rows = await preorderRows(getDb(), actor, store);
  const today = localDate(new Date());
  const open = rows.filter((r) => r.p.reservationStatus !== "released");
  const released = rows.filter((r) => r.p.reservationStatus === "released");
  const missing = open.filter((r) => !r.p.currentPromisedDate);
  const pastDue = open.filter((r) => r.p.currentPromisedDate && r.p.currentPromisedDate < today);
  const slipped = open.filter((r) => r.p.originalPromisedDate && r.p.currentPromisedDate && r.p.currentPromisedDate > r.p.originalPromisedDate);
  const perm = (p: Parameters<typeof can>[1]) => can(user.role, p);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Preorders"
        subtitle="Preorders are kept out of the SLA queue until released. Releasing starts the dispatch clock; the original customer ETA is always kept."
        actions={<Link href="/washers" className={btn.secondary}>← Washers</Link>}
      />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatTile label="Open preorders" value={open.reduce((a, r) => a + r.p.units, 0)} sub={`${open.length} lines`} tone="violet" />
        <StatTile label="Missing ETA" value={missing.length} tone={missing.length ? "red" : "neutral"} hint="Customer Service must set a promised date" />
        <StatTile label="ETA passed" value={pastDue.length} tone={pastDue.length ? "amber" : "neutral"} />
        <StatTile label="ETA slipped" value={slipped.length} sub="current later than original" tone={slipped.length ? "amber" : "neutral"} />
      </div>

      <Card title={`Waiting (${open.length})`} flush>
        {open.length === 0 ? <div className="p-5"><Empty>No open preorders.</Empty></div> : (
          <ul className="divide-y divide-line-2">
            {open.map(({ p, ob, orderNumber, orderId, storeId, createdAt, ownerName }) => (
              <li key={p.id} className="grid gap-3 px-5 py-4 text-sm md:grid-cols-[1fr_auto]">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/orders/${orderId}`} className={`${link} font-mono text-[13px] font-semibold`}>{orderNumber}</Link>
                    <StoreTag storeId={storeId} />
                    <span className="font-mono text-xs text-ink">{ob.componentSku}</span> <span className="tabular text-ink-3">× {p.units}</span>
                    <Badge tone={p.reservationStatus === "reserved" || p.reservationStatus === "allocated" ? "green" : "neutral"}>{p.reservationStatus}</Badge>
                    {!p.currentPromisedDate && <Badge tone="red">ETA missing</Badge>}
                    {p.currentPromisedDate && p.currentPromisedDate < today && <Badge tone="amber">ETA passed</Badge>}
                  </div>
                  <div className="mt-1.5 break-words text-xs leading-relaxed text-muted">
                    Ordered <Time d={createdAt} /> · original ETA <strong className="tabular font-medium text-ink">{p.originalPromisedDate ?? "—"}</strong> · current ETA <strong className="tabular font-medium text-ink">{p.currentPromisedDate ?? "—"}</strong>
                    {p.reason && <> · {p.reason}</>} · next review <Time d={p.nextReviewAt} /> · owner {ownerName ?? "unassigned"}
                  </div>
                </div>
                <div className="flex flex-wrap items-start gap-2">
                  {perm("preorder.eta") && (
                    <details className="min-w-0">
                      <summary className={`${btn.small} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>Update ETA</summary>
                      <ActionForm action={act.preorderEtaAction} submit="Save" submitClassName={btn.primary} className="mt-2 w-64 max-w-full space-y-2 rounded-lg border border-line bg-pane p-3">
                        <input type="hidden" name="obligationId" value={ob.id} />
                        <input name="currentPromisedDate" type="date" defaultValue={p.currentPromisedDate ?? ""} className={input} aria-label="Promised date" />
                        <input name="nextReviewAt" type="datetime-local" className={input} aria-label="Next review" />
                        <input name="reason" required placeholder="Reason" className={input} aria-label="Reason" />
                      </ActionForm>
                    </details>
                  )}
                  {perm("preorder.release") && (
                    <ActionForm action={act.releasePreorderAction} submit="Release" submitClassName={btn.small} confirm="Release to the dispatch queue? The SLA clock starts now.">
                      <input type="hidden" name="obligationId" value={ob.id} />
                    </ActionForm>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={`Released (${released.length})`} flush>
        {released.length === 0 ? <div className="p-5"><Empty>None released yet.</Empty></div> : (
          <ul className="divide-y divide-line-2 text-sm">
            {released.map(({ p, ob, orderNumber, orderId, storeId }) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                <span className="flex flex-wrap items-center gap-2"><Link href={`/orders/${orderId}`} className={`${link} font-mono text-[13px]`}>{orderNumber}</Link> <StoreTag storeId={storeId} /> <span className="font-mono text-xs text-ink">{ob.componentSku}</span> <span className="tabular text-ink-3">× {p.units}</span></span>
                <span className="text-xs text-muted">released <Time d={p.releasedAt} /> · original ETA <span className="tabular">{p.originalPromisedDate ?? "—"}</span> · now {ob.status.replace(/_/g, " ")}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
