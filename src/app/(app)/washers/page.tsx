import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { requestNow } from "@/services/board";
import { currentStore } from "@/lib/view";
import { ledgerComparison, restockState, washerRows, washerSummary } from "@/services/queries";
import { WASHER_BUCKET_LABEL, type WasherBucket } from "@/domain/washers";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, DueBadge, Empty, PageHeader, StatTile, StatusBadge, StoreTag, Time, btn, input, label, link, tbl } from "@/components/ui";

export const metadata = { title: "Washers" };

const MAIN: WasherBucket[] = ["release_needed", "booked_no_pickup", "held", "needs_review", "handed_over"];
const OTHER: WasherBucket[] = ["blocked", "preorder", "closed"];
const SKU_NAME: Record<string, string> = { BRZ0103: "White", BRZ0190: "Black" };
const summaryCls = "cursor-pointer text-sm font-medium text-link hover:underline";
const subhead = "text-[13px] font-semibold text-ink";

export default async function WashersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const now = requestNow();
  const [summary, rows, ledger, restock] = await Promise.all([washerSummary(db, actor, store, now), washerRows(db, actor, store, now), ledgerComparison(db, actor, store, now), restockState(db, actor, now)]);
  const perm = (p: Parameters<typeof can>[1]) => can(user.role, p);
  const openNotices = restock.notices.filter((n) => n.active);
  const pending = restock.proposals.filter((p) => p.p.status === "proposed" && p.p.outcome === "propose_release");

  return (
    <div className="space-y-6">
      <PageHeader
        title="Washer recovery"
        subtitle={<>Owed washers (<span className="font-mono text-[13.5px]">BRZ0103</span> White, <span className="font-mono text-[13.5px]">BRZ0190</span> Black) by verified state. <strong className="tabular font-semibold text-ink">{summary.owedUnits}</strong> units still owed outside the preorder queue. The washer sheet is reference only.</>}
        actions={<Link href="/preorders" className={btn.secondary}>Preorders →</Link>}
      />

      <div>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
          {MAIN.map((b) => (
            <StatTile key={b} label={WASHER_BUCKET_LABEL[b]} value={summary.buckets[b].units} sub={`${summary.buckets[b].lines} lines · W ${summary.buckets[b].white} / B ${summary.buckets[b].black}`} href={`#${b}`} tone={b === "release_needed" ? "amber" : b === "needs_review" ? "red" : b === "handed_over" ? "green" : b === "held" ? "violet" : "teal"} />
          ))}
        </div>
        <p className="mt-3 text-xs text-muted">
          Also tracked: {OTHER.map((b) => `${WASHER_BUCKET_LABEL[b]} ${summary.buckets[b].units}`).join(" · ")}. “Release needed” includes units waiting for stock; releases follow the oldest order first.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Stock notices" className="lg:col-span-1">
          {restock.notices.length === 0 ? <Empty>No stock notices.</Empty> : (
            <ul className="space-y-2 text-sm">
              {restock.notices.slice(0, 8).map((n) => (
                <li key={n.id} className="rounded-lg border border-line bg-pane p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={n.kind === "restock" ? "green" : "red"}>{n.kind === "restock" ? "Restock" : "Out of stock"}</Badge>
                    <span className="font-mono text-xs font-semibold text-ink">{n.sku}</span> <span className="text-xs text-muted">{SKU_NAME[n.sku] ?? ""} · {n.warehouseId}</span>
                    {!n.active && <Badge>closed</Badge>}
                  </div>
                  <div className="mt-1.5 text-xs text-muted">
                    {n.kind === "restock" && <>Qty <span className="tabular">{n.qtyAvailable}</span> · </>}effective <Time d={n.effectiveAt} />{n.notes && ` · ${n.notes}`}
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
            <details className="mt-4 border-t border-line-2 pt-3">
              <summary className={summaryCls}>Record a stock notice</summary>
              <ActionForm action={act.stockNoticeAction} submit="Record notice" submitClassName={btn.primary} className="mt-3 space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1"><label className={label} htmlFor="sn-kind">Kind</label><select id="sn-kind" name="kind" className={input}><option value="restock">Restock</option><option value="out_of_stock">Out of stock</option></select></div>
                  <div className="space-y-1"><label className={label} htmlFor="sn-sku">SKU</label><select id="sn-sku" name="sku" className={input}><option value="BRZ0103">BRZ0103 White</option><option value="BRZ0190">BRZ0190 Black</option></select></div>
                  <div className="space-y-1"><label className={label} htmlFor="sn-wh">Warehouse</label><select id="sn-wh" name="warehouseId" className={input}><option value="dxb">Dubai warehouse</option><option value="ruh">Riyadh warehouse</option></select></div>
                  <div className="space-y-1"><label className={label} htmlFor="sn-qty">Qty available</label><input id="sn-qty" name="qty" type="number" min={0} defaultValue={0} className={input} /></div>
                </div>
                <div className="space-y-1"><label className={label} htmlFor="sn-notes">Notes</label><input id="sn-notes" name="notes" className={input} placeholder="e.g. Alex confirmed 20 units received" /></div>
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title={`Restock proposals${openNotices.length ? "" : ""}`} className="lg:col-span-2" flush>
          {restock.proposals.length === 0 ? <div className="p-5"><Empty>No proposals. Record a restock notice, then propose releases.</Empty></div> : (
            <div className="relative overflow-x-auto">
              <table className={tbl.table}>
                <caption className="sr-only">Restock release proposals, oldest order first</caption>
                <thead>
                  <tr><th className={tbl.th}>#</th><th className={tbl.th}>Order</th><th className={tbl.th}>SKU</th><th className={tbl.th}>Qty</th><th className={tbl.th}>Checks</th><th className={tbl.th}>Status</th><th className={tbl.th}><span className="sr-only">Decision</span></th></tr>
                </thead>
                <tbody>
                  {restock.proposals.map(({ p, orderNumber, storeId, orderId, orderCreatedAt, sku }) => (
                    <tr key={p.id} className="hover:bg-pane">
                      <td className={`${tbl.td} tabular font-mono text-xs text-muted`}>{p.rank}</td>
                      <td className={`${tbl.td} whitespace-nowrap`}><Link href={`/orders/${orderId}`} className={`${link} font-mono text-[13px]`}>{orderNumber}</Link> <StoreTag storeId={storeId} /><div className="mt-0.5 text-xs text-muted"><Time d={orderCreatedAt} /></div></td>
                      <td className={`${tbl.td} font-mono text-xs`}>{sku}</td>
                      <td className={`${tbl.td} tabular`}>{p.qty}</td>
                      <td className={`${tbl.td} min-w-[150px] text-xs`}>
                        {p.outcome === "skip" && <Badge tone="amber">skip</Badge>}{" "}
                        {Object.entries(p.checks).filter(([, c]) => !c.ok).map(([k, c]) => <div key={k} className="text-[#8a5300]">✕ {c.detail}</div>)}
                        {Object.values(p.checks).every((c) => c.ok) && <span className="text-[#17663a]">All checks pass</span>}
                      </td>
                      <td className={tbl.td}><Badge tone={p.status === "approved" ? "green" : p.status === "rejected" ? "red" : "amber"}>{p.status}</Badge></td>
                      <td className={`${tbl.td} text-right`}>
                        {p.status === "proposed" && p.outcome === "propose_release" && perm("restock.decide") && (
                          <span className="inline-flex flex-col items-end">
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
          {pending.length > 0 && !perm("restock.decide") && <p className="border-t border-line-2 px-5 py-3 text-xs text-muted">{pending.length} proposal(s) waiting for approval by the Operations Specialist or Admin / Owner.</p>}
        </Card>
      </div>

      {MAIN.concat(OTHER).map((b) => {
        const list = rows.filter((r) => r.bucket === b);
        if (!list.length && !MAIN.includes(b)) return null;
        return (
          <Card key={b} id={b} title={`${WASHER_BUCKET_LABEL[b]} (${list.length})`} className="scroll-mt-20" flush>
            {list.length === 0 ? <div className="p-5"><Empty>Nothing here.</Empty></div> : (
              <ul className="divide-y divide-line-2">
                {list.slice(0, 100).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 py-3 text-sm hover:bg-pane">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={`/orders/${r.orderId}`} className={`${link} font-mono text-[13px] font-semibold`}>{r.orderNumber}</Link>
                        <StoreTag storeId={r.storeId} />
                        <span className="font-mono text-xs text-ink">{r.sku}</span> <span className="text-xs text-muted">{SKU_NAME[r.sku]}</span>
                        <StatusBadge status={r.status} />
                        {r.isBundleComponent && <Badge tone="violet">from {r.lineSku}</Badge>}
                      </div>
                      <div className="mt-1 break-words text-xs text-muted">
                        owed <span className="tabular">{r.stillOwed}</span> of <span className="tabular">{r.ordered - r.canceled}</span> · {r.reasons.join("; ") || r.nextAction}
                        {r.awbs.length > 0 && <> · AWB <span className="font-mono">{r.awbs.map((a) => a.awb).join(", ")}</span></>}
                      </div>
                    </div>
                    <div className="text-xs text-ink-3 sm:text-right">
                      {b === "handed_over" ? <>Handed over <Time d={r.handedOverAt} /></> : <DueBadge dueBy={r.dueBy} now={now} />}
                      <div className="text-muted">{r.ownerName ?? "Unassigned"}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        );
      })}

      <Card title="Old washer sheet vs verified state" id="ledger" flush>
        {!ledger.batch ? (
          <div className="p-5"><Empty>No ledger imported. Upload the sheet export as CSV on the Sources page; it is compared, never trusted.</Empty></div>
        ) : (
          <>
            <p className="px-5 py-3 text-xs text-muted">
              Import “{ledger.batch.filename}” · <Time d={ledger.batch.createdAt} /> · {ledger.rows.filter((r) => r.agrees).length} agree, {ledger.rows.filter((r) => !r.agrees).length} differ. Verified state always wins.
            </p>
            <div className="relative overflow-x-auto">
              <table className={tbl.table}>
                <caption className="sr-only">Washer ledger rows compared with verified state</caption>
                <thead><tr><th className={tbl.th}>Row</th><th className={tbl.th}>Order</th><th className={tbl.th}>Ledger says</th><th className={tbl.th}>Verified</th></tr></thead>
                <tbody>
                  {ledger.rows.map((r) => (
                    <tr key={r.entry.id} className="hover:bg-pane">
                      <td className={`${tbl.td} tabular font-mono text-xs text-muted`}>{r.entry.rowNumber}</td>
                      <td className={`${tbl.td} whitespace-nowrap`}>{r.orderId ? <Link href={`/orders/${r.orderId}`} className={`${link} font-mono text-[13px]`}>{r.orderNumber}</Link> : <span className="font-mono text-[13px]">{r.orderNumber}</span>} <span className="font-mono text-xs text-muted">{r.entry.sku}</span></td>
                      <td className={`${tbl.td} min-w-[200px] text-xs text-ink-3`}>{r.entry.ledgerStatus}{r.entry.ledgerAwb && <> · <span className="font-mono">{r.entry.ledgerAwb}</span></>}</td>
                      <td className={`${tbl.td} min-w-[220px] text-xs text-ink-3`}><Badge tone={r.agrees ? "green" : "amber"}>{r.agrees ? "agrees" : "differs"}</Badge> {r.verdict}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="border-t border-line-2 p-5">
              <h3 className={subhead}>Owed washers missing from the sheet <span className="tabular text-muted">({ledger.notInLedger.length})</span></h3>
              {ledger.notInLedger.length === 0 ? <p className="mt-1 text-sm text-muted">None.</p> : (
                <ul className="mt-2 flex flex-wrap gap-2 text-sm">
                  {ledger.notInLedger.map((r) => (
                    <li key={r.id}><Link href={`/orders/${r.orderId}`} className="inline-flex rounded-full bg-[#fdf3dc] px-2.5 py-0.5 font-mono text-xs text-[#8a5300] hover:underline">{r.storeId.toUpperCase()} {r.orderNumber} · {r.sku} × {r.stillOwed}</Link></li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
