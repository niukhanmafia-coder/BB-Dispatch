import { ActionForm } from "@/components/action-form";
import { Badge, Empty, StoreTag, btn, input, label, tbl } from "@/components/ui";
import { releasePreorderSkuAction, updatePreorderSkuEtaAction } from "@/app/actions/preorder-skus";
import { PREORDER_NOTE_MAX, type PreorderSkuRow } from "@/services/preorder-skus";
import { localDate, OPS_TZ } from "@/domain/time";
import { dayText, daysText, plural } from "./format";

export interface SkuTableRow extends PreorderSkuRow {
  /** The user may change this marking (preorder.release and its store, or every store for "All stores"). */
  canEdit: boolean;
}

function StoreCell({ storeId }: { storeId: string | null }) {
  return storeId ? <StoreTag storeId={storeId} long /> : <Badge tone="violet">All stores</Badge>;
}

function EtaCell({ r }: { r: SkuTableRow }) {
  if (!r.active) return <span className="text-muted">{dayText(r.eta)}</span>;
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="tabular whitespace-nowrap">{r.eta ? dayText(r.eta) : <span className="text-muted">No ETA</span>}</span>
      {r.etaOverdue && (
        <Badge tone="red" title="The ETA has passed and the SKU is still marked pre-order">
          ETA passed
        </Badge>
      )}
    </span>
  );
}

function RowActions({ r }: { r: SkuTableRow }) {
  if (!r.active || !r.canEdit) return null;
  const ordersLine = r.held.orders ? ` ${plural(r.held.orders, "order")} (${plural(r.held.units, "unit")}) will move on to Ready to process unless something else holds them.` : "";
  return (
    <div className="flex flex-wrap items-start gap-2">
      <details>
        <summary className={`${btn.small} cursor-pointer list-none`}>
          Edit ETA<span className="sr-only"> of {r.sku}</span>
        </summary>
        <ActionForm action={updatePreorderSkuEtaAction} submit="Save ETA" submitClassName={btn.small} className="mt-2 w-60 space-y-2 rounded-lg border border-line bg-pane p-3">
          <input type="hidden" name="id" value={r.id} />
          <div>
            <label htmlFor={`eta-${r.id}`} className={label}>
              New ETA (leave empty for none)
            </label>
            <input id={`eta-${r.id}`} name="eta" type="date" defaultValue={r.eta ?? ""} className={`${input} mt-1`} />
          </div>
          <div>
            <label htmlFor={`note-${r.id}`} className={label}>
              Note
            </label>
            <input id={`note-${r.id}`} name="note" maxLength={PREORDER_NOTE_MAX} defaultValue={r.note ?? ""} autoComplete="off" className={`${input} mt-1`} />
          </div>
        </ActionForm>
      </details>
      <ActionForm
        action={releasePreorderSkuAction}
        submit={
          <>
            Release<span className="sr-only"> {r.sku}</span>
          </>
        }
        submitClassName={btn.small}
        className="[&>div]:mt-0"
        confirm={`Release ${r.sku}? It stops being a pre-order.${ordersLine}`}
      >
        <input type="hidden" name="id" value={r.id} />
      </ActionForm>
    </div>
  );
}

/** Pre-order SKUs: store, ETA (with "ETA passed"), what each marking holds, and its note. */
export function PreorderSkuTable({ rows, showActions }: { rows: SkuTableRow[]; showActions: boolean }) {
  if (!rows.length) return <Empty>No SKUs are marked as pre-order.</Empty>;
  return (
    <div className={tbl.wrap}>
      <table className={tbl.table}>
        <caption className="sr-only">Pre-order SKUs</caption>
        <thead>
          <tr>
            <th scope="col" className={tbl.th}>
              SKU
            </th>
            <th scope="col" className={tbl.th}>
              Store
            </th>
            <th scope="col" className={tbl.th}>
              ETA
            </th>
            <th scope="col" className={`${tbl.th} text-right`}>
              Orders held
            </th>
            <th scope="col" className={`${tbl.th} text-right`}>
              Units held
            </th>
            <th scope="col" className={tbl.th}>
              Oldest wait
            </th>
            <th scope="col" className={tbl.th}>
              Note
            </th>
            {showActions && (
              <th scope="col" className={tbl.th}>
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={r.active ? undefined : "text-muted"}>
              <th scope="row" className={`${tbl.td} text-left font-mono text-[13px] font-medium`}>
                {r.sku}
                {!r.active && (
                  <span className="ml-2 align-middle">
                    <Badge>Released{r.releasedAt ? ` ${dayText(localDate(r.releasedAt, OPS_TZ))}` : ""}</Badge>
                  </span>
                )}
              </th>
              <td className={tbl.td}>
                <StoreCell storeId={r.storeId} />
              </td>
              <td className={tbl.td}>
                <EtaCell r={r} />
              </td>
              <td className={`${tbl.td} tabular text-right`}>{r.active ? r.held.orders : "—"}</td>
              <td className={`${tbl.td} tabular text-right`}>{r.active ? r.held.units : "—"}</td>
              <td className={`${tbl.td} tabular whitespace-nowrap`}>{r.active ? daysText(r.held.oldestWaitDays) : "—"}</td>
              {/* Note: team text, rendered as plain text. */}
              <td className={`${tbl.td} max-w-[16rem] break-words`}>{r.note ?? <span className="text-subtle">—</span>}</td>
              {showActions && (
                <td className={tbl.td}>
                  <RowActions r={r} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
