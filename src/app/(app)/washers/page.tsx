import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { ledgerComparison, restockState, washerRows, washerSummary } from "@/services/queries";
import { WASHER_BUCKET_LABEL, type WasherBucket } from "@/domain/washers";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, DueBadge, Empty, PageHeader, StatTile, StatusBadge, StoreTag, Time, btn, input, label } from "@/components/ui";

export const metadata = { title: "Washers" };

const MAIN: WasherBucket[] = ["release_needed", "booked_no_pickup", "held", "needs_review", "handed_over"];
const OTHER: WasherBucket[] = ["blocked", "preorder", "closed"];
const SKU_NAME: Record<string, string> = { BRZ0103: "White", BRZ0190: "Black" };

export default async function WashersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const now = new Date();
  const [summary, rows, ledger, restock] = await Promise.all([washerSummary(db, actor, store), washerRows(db, actor, store), ledgerComparison(db, actor, store), restockState(db, actor)]);
  const perm = (p: Parameters<typeof can>[1]) => can(user.role, p);
  const openNotices = restock.notices.filter((n) => n.active);
  const pending = restock.proposals.filter((p) => p.p.status === "proposed" && p.p.outcome === "propose_release");

  return (
    <>
      <PageHeader
        title="Washer recovery"
        subtitle={<>Owed washers (BRZ0103 White, BRZ0190 Black) by verified state. <strong className="text-ink">{summary.owedUnits}</strong> units still owed outside the preorder queue. The washer sheet is reference only.</>}
        actions={<Link href="/preorders" className={btn.secondary}>Preorders →</Link>}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {MAIN.map((b) => (
          <StatTile key={b} label={WASHER_BUCKET_LABEL[b]} value={summary.buckets[b].units} sub={`${summary.buckets[b].lines} lines · W ${summary.buckets[b].white} / B ${summary.buckets[b].black}`} href={`#${b}`} tone={b === "release_needed" ? "amber" : b === "needs_review" ? "red" : b === "handed_over" ? "green" : b === "held" ? "violet" : "teal"} />
        ))}
      </div>
      <p className="mt-2 text-xs text-slate">
        Also tracked: {OTHER.map((b) => `${WASHER_BUCKET_LABEL[b]} ${summary.buckets[b].units}`).join(" · ")}. “Release needed” includes units waiting for stock; releases follow the oldest order first.
      </p>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card title="Stock notices" className="lg:col-span-1">
          {restock.notices.length === 0 ? <Empty>No stock notices.</Empty> : (
            <ul className="space-y-2 text-sm">
              {restock.notices.slice(0, 8).map((n) => (
                <li key={n.id} className="rounded-md border border-slate-200 p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={n.kind === "restock" ? "green" : "red"}>{n.kind === "restock" ? "Restock" : "Out of stock"}</Badge>
                    <span className="font-mono text-xs font-semibold">{n.sku}</span> <span className="text-xs text-slate">{SKU_NAME[n.sku] ?? ""} · {n.warehouseId}</span>
                    {!n.active && <Badge>closed</Badge>}
                  </div>
                  <div className="mt-1 text-xs text-slate">
                    {n.kind === "restock" && <>Qty {n.qtyAvailable} · </>}effective <Time d={n.effectiveAt} />{n.notes && ` · ${n.notes}`}
                  </div>
                  {n.active && (
                    <div className="mt-1 flex flex-wrap gap-2">
                      {n.kind === "restock" && perm("stock.notice") && (
                        <ActionForm action={act.proposeRestockAction} submit="Propose releases (oldest first)" submitClassName={btn.small}>
                          <input type="hidden" name="noticeId" value={n.id} />
                        </ActionForm>
                      )}
                      {perm("stock.notice") && (
                        <ActionForm action={act.closeNoticeAction} submit="Close" submitClassName={btn.small} confirm="Close this stock notice?">
                          <input type="hidden" name="noticeId" value={n.id} />
                        </ActionForm>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {perm("stock.notice") && (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-medium text-teal">Record a stock notice</summary>
              <ActionForm action={act.stockNoticeAction} submit="Record notice" className="mt-2 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div><label className={label} htmlFor="sn-kind">Kind</label><select id="sn-kind" name="kind" className={input}><option value="restock">Restock</option><option value="out_of_stock">Out of stock</option></select></div>
                  <div><label className={label} htmlFor="sn-sku">SKU</label><select id="sn-sku" name="sku" className={input}><option value="BRZ0103">BRZ0103 White</option><option value="BRZ0190">BRZ0190 Black</option></select></div>
                  <div><label className={label} htmlFor="sn-wh">Warehouse</label><select id="sn-wh" name="warehouseId" className={input}><option value="dxb">Dubai warehouse</option><option value="ruh">Riyadh warehouse</option></select></div>
                  <div><label className={label} htmlFor="sn-qty">Qty available</label><input id="sn-qty" name="qty" type="number" min={0} defaultValue={0} className={input} /></div>
                </div>
                <div><label className={label} htmlFor="sn-notes">Notes</label><input id="sn-notes" name="notes" className={input} placeholder="e.g. Alex confirmed 20 units received" /></div>
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title={`Restock proposals${openNotices.length ? "" : ""}`} className="lg:col-span-2">
          {restock.proposals.length === 0 ? <Empty>No proposals. Record a restock notice, then propose releases.</Empty> : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Restock release proposals, oldest order first</caption>
                <thead className="text-xs uppercase text-slate">
                  <tr><th className="py-1 pr-2">#</th><th className="pr-2">Order</th><th className="pr-2">SKU</th><th className="pr-2">Qty</th><th className="pr-2">Checks</th><th className="pr-2">Status</th><th></th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {restock.proposals.map(({ p, orderNumber, storeId, orderId, orderCreatedAt, sku }) => (
                    <tr key={p.id} className="align-top">
                      <td className="tabular py-2 pr-2">{p.rank}</td>
                      <td className="pr-2"><Link href={`/orders/${orderId}`} className="font-medium text-teal hover:underline">{orderNumber}</Link> <StoreTag storeId={storeId} /><div className="text-xs text-slate"><Time d={orderCreatedAt} /></div></td>
                      <td className="pr-2 font-mono text-xs">{sku}</td>
                      <td className="tabular pr-2">{p.qty}</td>
                      <td className="pr-2 text-xs">
                        {p.outcome === "skip" && <Badge tone="amber">skip</Badge>}{" "}
                        {Object.entries(p.checks).filter(([, c]) => !c.ok).map(([k, c]) => <div key={k} className="text-amber-900">✕ {c.detail}</div>)}
                        {Object.values(p.checks).every((c) => c.ok) && <span className="text-emerald-800">All checks pass</span>}
                      </td>
                      <td className="pr-2"><Badge tone={p.status === "approved" ? "green" : p.status === "rejected" ? "red" : "amber"}>{p.status}</Badge></td>
                      <td className="text-right">
                        {p.status === "proposed" && p.outcome === "propose_release" && perm("restock.decide") && (
                          <span className="inline-flex gap-1">
                            <ActionForm action={act.decideRestockAction} submit="Approve" submitClassName={btn.small}><input type="hidden" name="proposalId" value={p.id} /><input type="hidden" name="decision" value="approved" /></ActionForm>
                            <ActionForm action={act.decideRestockAction} submit="Reject" submitClassName={btn.small}><input type="hidden" name="proposalId" value={p.id} /><input type="hidden" name="decision" value="rejected" /></ActionForm>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {pending.length > 0 && !perm("restock.decide") && <p className="mt-2 text-xs text-slate">{pending.length} proposal(s) waiting for Logistics Lead approval.</p>}
        </Card>
      </div>

      {MAIN.concat(OTHER).map((b) => {
        const list = rows.filter((r) => r.bucket === b);
        if (!list.length && !MAIN.includes(b)) return null;
        return (
          <Card key={b} id={b} title={`${WASHER_BUCKET_LABEL[b]} (${list.length})`} className="mt-4 scroll-mt-20">
            {list.length === 0 ? <Empty>Nothing here.</Empty> : (
              <ul className="divide-y divide-slate-100">
                {list.slice(0, 100).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={`/orders/${r.orderId}`} className="font-semibold text-teal hover:underline">{r.orderNumber}</Link>
                        <StoreTag storeId={r.storeId} />
                        <span className="font-mono text-xs">{r.sku}</span> <span className="text-xs text-slate">{SKU_NAME[r.sku]}</span>
                        <StatusBadge status={r.status} />
                        {r.isBundleComponent && <Badge tone="violet">from {r.lineSku}</Badge>}
                      </div>
                      <div className="text-xs text-slate">
                        owed {r.stillOwed} of {r.ordered - r.canceled} · {r.reasons.join("; ") || r.nextAction}
                        {r.awbs.length > 0 && <> · AWB {r.awbs.map((a) => a.awb).join(", ")}</>}
                      </div>
                    </div>
                    <div className="text-right text-xs">
                      {b === "handed_over" ? <>Handed over <Time d={r.handedOverAt} /></> : <DueBadge dueBy={r.dueBy} now={now} />}
                      <div className="text-slate">{r.ownerName ?? "Unassigned"}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        );
      })}

      <Card title="Old washer sheet vs verified state" className="mt-4" id="ledger">
        {!ledger.batch ? (
          <Empty>No ledger imported. Upload the sheet export as CSV on the Sources page; it is compared, never trusted.</Empty>
        ) : (
          <>
            <p className="mb-2 text-xs text-slate">
              Import “{ledger.batch.filename}” · <Time d={ledger.batch.createdAt} /> · {ledger.rows.filter((r) => r.agrees).length} agree, {ledger.rows.filter((r) => !r.agrees).length} differ. Verified state always wins.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Washer ledger rows compared with verified state</caption>
                <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Row</th><th className="pr-2">Order</th><th className="pr-2">Ledger says</th><th className="pr-2">Verified</th></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {ledger.rows.map((r) => (
                    <tr key={r.entry.id} className="align-top">
                      <td className="tabular py-1.5 pr-2">{r.entry.rowNumber}</td>
                      <td className="pr-2">{r.orderId ? <Link href={`/orders/${r.orderId}`} className="text-teal hover:underline">{r.orderNumber}</Link> : r.orderNumber} <span className="font-mono text-xs">{r.entry.sku}</span></td>
                      <td className="pr-2 text-xs">{r.entry.ledgerStatus}{r.entry.ledgerAwb && <> · {r.entry.ledgerAwb}</>}</td>
                      <td className="pr-2 text-xs"><Badge tone={r.agrees ? "green" : "amber"}>{r.agrees ? "agrees" : "differs"}</Badge> {r.verdict}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate">Owed washers missing from the sheet ({ledger.notInLedger.length})</h3>
            {ledger.notInLedger.length === 0 ? <p className="text-sm text-slate">None.</p> : (
              <ul className="mt-1 flex flex-wrap gap-2 text-sm">
                {ledger.notInLedger.map((r) => (
                  <li key={r.id}><Link href={`/orders/${r.orderId}`} className="rounded-md bg-amber-50 px-2 py-1 text-amber-900 ring-1 ring-amber-200 hover:underline">{r.storeId.toUpperCase()} {r.orderNumber} · {r.sku} × {r.stillOwed}</Link></li>
                ))}
              </ul>
            )}
          </>
        )}
      </Card>
    </>
  );
}
