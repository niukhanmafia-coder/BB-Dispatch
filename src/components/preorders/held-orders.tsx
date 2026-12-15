import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { Badge, Empty, StoreTag, btn, link, tbl } from "@/components/ui";
import { releaseHeldOrderAction } from "@/app/actions/preorders";
import type { HeldSku } from "@/services/preorder-skus";
import { localDate, OPS_TZ } from "@/domain/time";
import { dayText, daysText, plural } from "./format";

const SOURCE_TEXT = { sku: "SKU marked pre-order", shopify: "Shopify pre-order" } as const;

/**
 * Orders held as pre-order, grouped by SKU (SKU markings and Shopify pre-order lines). Order
 * numbers link to the order page. With `canRelease`, each order can be released on its own
 * (e.g. a Shopify pre-order once its stock is in): `releasableStores` are the user's stores.
 */
export function HeldOrders({ groups, canRelease, releasableStores }: { groups: HeldSku[]; canRelease: boolean; releasableStores: string[] }) {
  if (!groups.length) return <Empty>No orders are waiting as pre-order right now.</Empty>;
  return (
    <div className="space-y-5">
      {groups.map((g) => (
        <section key={g.sku} aria-labelledby={`held-${g.sku}`} className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 id={`held-${g.sku}`} className="font-mono text-[14px] font-semibold text-ink">
              {g.sku}
            </h3>
            <span className="tabular text-sm text-muted">
              {plural(g.orderCount, "order")} · {plural(g.units, "unit")} · oldest waiting {daysText(g.oldestWaitDays)}
            </span>
            <span className="tabular text-sm text-muted">ETA {g.eta ? dayText(g.eta) : "not set"}</span>
            {g.etaOverdue && <Badge tone="red">ETA passed</Badge>}
            {!g.markingIds.length && <Badge tone="amber" title="No active pre-order SKU marking: these are Shopify pre-orders or items held on their own">Not a marked SKU</Badge>}
          </div>
          <div className={tbl.wrap}>
            <table className={tbl.table}>
              <caption className="sr-only">Orders held for {g.sku}</caption>
              <thead>
                <tr>
                  <th scope="col" className={tbl.th}>
                    Order
                  </th>
                  <th scope="col" className={tbl.th}>
                    Store
                  </th>
                  <th scope="col" className={`${tbl.th} text-right`}>
                    Units
                  </th>
                  <th scope="col" className={tbl.th}>
                    Waited
                  </th>
                  <th scope="col" className={tbl.th}>
                    Why held
                  </th>
                  <th scope="col" className={tbl.th}>
                    ETA
                  </th>
                  {canRelease && (
                    <th scope="col" className={tbl.th}>
                      <span className="sr-only">Actions</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {g.orders.map((o) => (
                  <tr key={o.orderId}>
                    <th scope="row" className={`${tbl.td} text-left font-medium`}>
                      <Link href={`/orders/${o.orderId}`} className={link}>
                        {o.orderNumber}
                      </Link>
                      <div className="whitespace-nowrap text-xs font-normal text-muted">Ordered {dayText(localDate(o.orderedAt, OPS_TZ))}</div>
                    </th>
                    <td className={tbl.td}>
                      <StoreTag storeId={o.storeId} />
                    </td>
                    <td className={`${tbl.td} tabular text-right`}>{o.units}</td>
                    <td className={`${tbl.td} tabular whitespace-nowrap`}>{daysText(o.waitedDays)}</td>
                    <td className={tbl.td}>
                      <Badge tone={o.source === "sku" ? "violet" : "blue"}>{SOURCE_TEXT[o.source]}</Badge>
                    </td>
                    <td className={`${tbl.td} tabular whitespace-nowrap`}>{o.eta ? dayText(o.eta) : <span className="text-subtle">—</span>}</td>
                    {canRelease && (
                      <td className={tbl.td}>
                        {releasableStores.includes(o.storeId) && (
                          <ActionForm
                            action={releaseHeldOrderAction}
                            submit={
                              <>
                                Release order<span className="sr-only"> {o.orderNumber}</span>
                              </>
                            }
                            submitClassName={btn.small}
                            className="[&>div]:mt-0"
                            confirm={`Release ${o.orderNumber} for ${g.sku}? Only this order moves on to Ready to process; the SKU stays marked.`}
                          >
                            <input type="hidden" name="orderId" value={o.orderId} />
                            <input type="hidden" name="sku" value={g.sku} />
                          </ActionForm>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
