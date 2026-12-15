import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { formatInZone } from "@/domain/time";
import { opsWindowDays } from "@/domain/window";
import { Card, Count, Forbidden, PageHeader } from "@/components/ui";
import { AwbCheckList, type AwbCheckRowView } from "@/components/awb-check/awb-check-list";
import { currentStore } from "@/lib/view";
import { listUnconfirmedAwbs } from "@/services/awb-contents";
import { requestNow } from "@/services/board";

export const metadata = { title: "KSA AWB check" };

/**
 * KSA AWB check (docs/PIVOT.md): GeoHaul makes the KSA fulfilments and AWBs in Shopify; the app
 * learns them but not which SKUs went in which AWB. The Logistics coordinator confirms SKU × qty
 * per AWB here (awb.contents). Only AWBs, order numbers, SKUs and quantities reach the browser.
 */
export default async function AwbCheckPage() {
  const { user, actor } = await requireActor();
  if (!can(user.role, "awb.contents")) return <Forbidden what="check KSA AWB contents" />;
  const store = await currentStore();
  const now = requestNow();
  const list = await listUnconfirmedAwbs(getDb(), actor, { store, now });
  const rows: AwbCheckRowView[] = list.rows.map((r) => {
    const created = r.bookedAt ?? r.learnedAt;
    return {
      parcelId: r.parcelId,
      awb: r.awb,
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      createdText: formatInZone(created, "Asia/Dubai", { withWeekday: false }),
      createdIso: created.toISOString(),
      shopifyStatus: r.shopifyStatus,
      prefill: r.prefill,
      prefillShared: r.prefillShared,
      otherAwbs: r.otherAwbs,
      owed: r.owed.map((o) => ({ sku: o.sku, title: o.title, stillOwed: o.stillOwed, open: o.open })),
    };
  });

  return (
    <>
      <PageHeader
        title="KSA AWB check"
        subtitle={
          <>
            GeoHaul creates the KSA AWBs in Shopify. For each new AWB, check which SKUs went in it and how many, then press Confirm contents. The POD export and the board use
            what you confirm. AWBs of the last {opsWindowDays()} days.
          </>
        }
        actions={
          <span className="inline-flex items-center gap-2 text-sm text-muted">
            To check <Count n={list.total} tone={list.total ? "violet" : "neutral"} label="AWBs to check" />
          </span>
        }
      />
      {list.storeIds.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">None of your stores ships with GeoHaul, so there is nothing to check here. Pick another store in the store switcher if you work on KSA.</p>
        </Card>
      ) : (
        <>
          {list.total > rows.length && (
            <p className="mb-3 text-sm text-muted">
              Showing the oldest {rows.length} of {list.total}. Confirm these first; the rest show up next.
            </p>
          )}
          <AwbCheckList rows={rows} />
        </>
      )}
    </>
  );
}
