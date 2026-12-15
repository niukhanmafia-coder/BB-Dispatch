import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { Card, Forbidden, PageHeader, StatTile, link } from "@/components/ui";
import { AddSkuForm } from "@/components/preorders/add-sku-form";
import { HeldOrders } from "@/components/preorders/held-orders";
import { PreorderSkuTable, type SkuTableRow } from "@/components/preorders/sku-table";
import { storeName } from "@/components/preorders/format";
import { currentStore } from "@/lib/view";
import { requestNow } from "@/services/board";
import { heldOrdersBySku, listPreorderSkus } from "@/services/preorder-skus";
import { listStores } from "@/services/stores";

export const metadata = { title: "Pre-orders" };

/**
 * Pre-orders (docs/PIVOT.md "Pre-orders"): the SKUs marked pre-order (Add / Edit ETA / Release
 * with preorder.release, read-only otherwise) and the orders held as pre-order, grouped by SKU
 * (Shopify pre-order lines included). Store scope follows the store switcher.
 */
export default async function PreordersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "queue.view")) return <Forbidden what="see pre-orders" />;
  const canManage = can(user.role, "preorder.release");
  const showReleased = sp.released === "1";
  const store = await currentStore(undefined, user.storeIds);
  const db = getDb();
  const now = requestNow();
  const [skus, held, stores] = await Promise.all([listPreorderSkus(db, actor, { store, now, includeReleased: showReleased }), heldOrdersBySku(db, actor, { store, now }), listStores(db)]);

  const myStores = stores.filter((st) => user.storeIds.includes(st.id));
  const hasEveryStore = stores.every((st) => user.storeIds.includes(st.id));
  const rows: SkuTableRow[] = skus.map((r) => ({ ...r, canEdit: canManage && (r.storeId ? user.storeIds.includes(r.storeId) : hasEveryStore) }));
  const active = skus.filter((r) => r.active);
  const heldOrders = new Set(held.flatMap((g) => g.orders.map((o) => o.orderId))).size;
  const heldUnits = held.reduce((a, g) => a + g.units, 0);
  const overdue = active.filter((r) => r.etaOverdue).length;

  return (
    <>
      <PageHeader
        title="Pre-orders"
        subtitle="Mark a SKU as pre-order and its orders wait in Pre-order hold until you release it. Held orders show as stuck in the funnel until they are released."
      />
      <div className="space-y-5">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatTile label="SKUs marked pre-order" value={active.length} tone="violet" />
          <StatTile label="Orders held" value={heldOrders} sub={`${heldUnits} ${heldUnits === 1 ? "unit" : "units"}`} tone="amber" />
          <StatTile label="ETA passed" value={overdue} tone={overdue ? "red" : "neutral"} hint={overdue ? "Update the ETA or release the SKU" : undefined} />
        </div>

        {canManage && (
          <Card title="Add SKU" id="add-sku">
            <AddSkuForm stores={myStores.map((st) => ({ id: st.id, name: storeName(st) }))} allowAll={hasEveryStore} defaultStore={store !== "all" ? store : undefined} />
          </Card>
        )}

        <Card
          title="Pre-order SKUs"
          flush
          actions={
            <Link href={showReleased ? "/preorders" : "/preorders?released=1"} className={`${link} text-sm`}>
              {showReleased ? "Hide released SKUs" : "Show released SKUs"}
            </Link>
          }
        >
          <div className="p-4 sm:p-5">
            {!canManage && <p className="mb-3 text-sm text-muted">You can see the pre-order SKUs. An Admin / Owner or an Operations Specialist can add, change or release them.</p>}
            <PreorderSkuTable rows={rows} showActions={canManage} />
          </div>
        </Card>

        <Card title="Orders held as pre-order" id="held">
          <p className="mb-4 text-sm text-muted">Grouped by SKU, including Shopify pre-order lines. These orders count as stuck in the funnel until they are released.</p>
          <HeldOrders groups={held} canRelease={canManage} releasableStores={user.storeIds} />
        </Card>
      </div>
    </>
  );
}
