import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { preorderRows } from "@/services/queries";
import { localDate } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, PageHeader, StatTile, StoreTag, Time, btn, input } from "@/components/ui";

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
    <>
      <PageHeader
        title="Preorders"
        subtitle="Preorders are kept out of the SLA queue until released. Releasing starts the dispatch clock; the original customer ETA is always kept."
        actions={<Link href="/washers" className={btn.secondary}>← Washers</Link>}
      />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Open preorders" value={open.reduce((a, r) => a + r.p.units, 0)} sub={`${open.length} lines`} tone="violet" />
        <StatTile label="Missing ETA" value={missing.length} tone={missing.length ? "red" : "neutral"} hint="Customer Service must set a promised date" />
        <StatTile label="ETA passed" value={pastDue.length} tone={pastDue.length ? "amber" : "neutral"} />
        <StatTile label="ETA slipped" value={slipped.length} sub="current later than original" tone={slipped.length ? "amber" : "neutral"} />
      </div>

      <Card title={`Waiting (${open.length})`} className="mt-4">
        {open.length === 0 ? <Empty>No open preorders.</Empty> : (
          <ul className="divide-y divide-slate-100">
            {open.map(({ p, ob, orderNumber, orderId, storeId, createdAt, ownerName }) => (
              <li key={p.id} className="grid gap-2 py-3 text-sm md:grid-cols-[1fr_auto]">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/orders/${orderId}`} className="font-semibold text-teal hover:underline">{orderNumber}</Link>
                    <StoreTag storeId={storeId} />
                    <span className="font-mono text-xs">{ob.componentSku}</span> × {p.units}
                    <Badge tone={p.reservationStatus === "reserved" || p.reservationStatus === "allocated" ? "green" : "neutral"}>{p.reservationStatus}</Badge>
                    {!p.currentPromisedDate && <Badge tone="red">ETA missing</Badge>}
                    {p.currentPromisedDate && p.currentPromisedDate < today && <Badge tone="amber">ETA passed</Badge>}
                  </div>
                  <div className="mt-1 text-xs text-slate">
                    Ordered <Time d={createdAt} /> · original ETA <strong className="text-ink">{p.originalPromisedDate ?? "—"}</strong> · current ETA <strong className="text-ink">{p.currentPromisedDate ?? "—"}</strong>
                    {p.reason && <> · {p.reason}</>} · next review <Time d={p.nextReviewAt} /> · owner {ownerName ?? "unassigned"}
                  </div>
                </div>
                <div className="flex flex-wrap items-start gap-2">
                  {perm("preorder.eta") && (
                    <details>
                      <summary className="cursor-pointer text-xs font-medium text-teal">Update ETA</summary>
                      <ActionForm action={act.preorderEtaAction} submit="Save" className="mt-2 w-64 space-y-2">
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

      <Card title={`Released (${released.length})`} className="mt-4">
        {released.length === 0 ? <Empty>None released yet.</Empty> : (
          <ul className="divide-y divide-slate-100 text-sm">
            {released.map(({ p, ob, orderNumber, orderId, storeId }) => (
              <li key={p.id} className="flex flex-wrap justify-between gap-2 py-2">
                <span><Link href={`/orders/${orderId}`} className="font-medium text-teal hover:underline">{orderNumber}</Link> <StoreTag storeId={storeId} /> <span className="font-mono text-xs">{ob.componentSku}</span> × {p.units}</span>
                <span className="text-xs text-slate">released <Time d={p.releasedAt} /> · original ETA {p.originalPromisedDate ?? "—"} · now {ob.status.replace(/_/g, " ")}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
