import { Download } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { Card, Forbidden, PageHeader, btn } from "@/components/ui";
import { PodForm } from "@/components/pod/pod-form";
import { podPageState } from "@/components/pod/params";
import { PodEmpty, PodPreview } from "@/components/pod/pod-preview";
import { dayText, storeName } from "@/components/preorders/format";
import { opsWindowDays } from "@/domain/window";
import { currentStore } from "@/lib/view";
import { requestNow } from "@/services/board";
import { POD_MAX_ROWS, podRows } from "@/services/pod";
import { listStores } from "@/services/stores";

export const metadata = { title: "POD export" };
// The preview reads the same rows as the file (every AWB of the range).
export const maxDuration = 60;

/**
 * POD export (docs/PIVOT.md "POD export"): choose a date range inside the operations window, a
 * store and the date basis; the page previews the first rows and links to the Excel download
 * (GET /api/exports/pod, which checks everything again and audits the export). The preview is
 * not audited: it shows AWB, SKU, quantity and order number only, like the board.
 */
export default async function PodPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "docs.download")) return <Forbidden what="download the POD file" />;
  const db = getDb();
  const now = requestNow();
  const cookieStore = await currentStore(undefined, user.storeIds);
  const state = podPageState(sp, { now, storeIds: user.storeIds, defaultStore: cookieStore });
  const stores = (await listStores(db)).filter((st) => user.storeIds.includes(st.id));
  const rows = state.error ? [] : await podRows(db, { from: state.values.from, to: state.values.to, storeId: state.storeId, storeIds: actor.storeIds, basis: state.values.basis, now });
  const tooMany = rows.length > POD_MAX_ROWS;
  const units = rows.reduce((a, r) => a + r.quantity, 0);
  const awbs = new Set(rows.map((r) => r.awb)).size;

  return (
    <>
      <PageHeader
        title="POD export"
        subtitle={`An Excel file with one row per AWB and SKU: AWB, Quantity, SKU and Order ID. Any range in the last ${opsWindowDays()} days (from ${dayText(state.minDate)}).`}
      />
      <div className="space-y-5">
        <Card title="Choose the range">
          <PodForm values={state.values} minDate={state.minDate} maxDate={state.maxDate} stores={stores.map((st) => ({ id: st.id, name: storeName(st) }))} allowAll={user.storeIds.length > 1} />
        </Card>

        <Card
          title="Preview"
          actions={
            state.downloadHref && rows.length > 0 && !tooMany ? (
              <a href={state.downloadHref} download className={btn.primary}>
                <Download aria-hidden="true" className="size-4" />
                Download Excel
              </a>
            ) : undefined
          }
        >
          {state.error ? (
            <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] px-3 py-2 text-sm text-[#a1231f]">
              {state.error}
            </p>
          ) : rows.length === 0 ? (
            <PodEmpty basis={state.values.basis} from={state.values.from} to={state.values.to} />
          ) : (
            <div className="space-y-3">
              <p className="tabular text-sm text-ink-3">
                {dayText(state.values.from)} to {dayText(state.values.to)}: <strong className="font-semibold text-ink">{rows.length}</strong> {rows.length === 1 ? "row" : "rows"}, {awbs}{" "}
                {awbs === 1 ? "AWB" : "AWBs"}, {units} {units === 1 ? "unit" : "units"}.
              </p>
              {tooMany && (
                <p role="alert" className="rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]">
                  Too many rows for one file. Choose a shorter date range.
                </p>
              )}
              <PodPreview rows={rows} total={rows.length} />
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
