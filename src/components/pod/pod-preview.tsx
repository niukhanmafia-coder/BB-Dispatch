import { Badge, Empty, tbl } from "@/components/ui";
import { dayText } from "@/components/preorders/format";
import type { PodRow } from "@/services/pod";

export const POD_PREVIEW_ROWS = 20;

/** The file's first rows (the Excel file has AWB | Quantity | SKU | Order ID; Date and Source are shown here only). */
export function PodPreview({ rows, total }: { rows: PodRow[]; total: number }) {
  const shown = rows.slice(0, POD_PREVIEW_ROWS);
  const split = rows.some((r) => r.splitUnconfirmed);
  return (
    <div className="space-y-3">
      <div className={tbl.wrap}>
        <table className={tbl.table}>
          <caption className="sr-only">First {shown.length} rows of the POD file</caption>
          <thead>
            <tr>
              <th scope="col" className={tbl.th}>
                Date
              </th>
              <th scope="col" className={tbl.th}>
                AWB
              </th>
              <th scope="col" className={`${tbl.th} text-right`}>
                Quantity
              </th>
              <th scope="col" className={tbl.th}>
                SKU
              </th>
              <th scope="col" className={tbl.th}>
                Order ID
              </th>
              <th scope="col" className={tbl.th}>
                Contents from
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={`${r.awb}|${r.sku}|${r.orderId}|${i}`}>
                <td className={`${tbl.td} tabular whitespace-nowrap`}>{dayText(r.date)}</td>
                <td className={`${tbl.td} whitespace-nowrap font-mono text-[13px]`}>{r.awb}</td>
                <td className={`${tbl.td} tabular text-right`}>{r.quantity}</td>
                <td className={`${tbl.td} whitespace-nowrap font-mono text-[13px]`}>{r.sku}</td>
                <td className={`${tbl.td} tabular`}>{r.orderId}</td>
                <td className={tbl.td}>
                  {r.source === "confirmed" ? (
                    <Badge tone="green">Confirmed</Badge>
                  ) : r.splitUnconfirmed ? (
                    <Badge tone="amber" title="One Shopify fulfilment carries these AWBs and the split is not confirmed">
                      Shopify, split not confirmed
                    </Badge>
                  ) : (
                    <Badge tone="blue">Shopify</Badge>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="tabular text-xs text-muted">
        Showing {shown.length} of {total} {total === 1 ? "row" : "rows"}.
        {split && " AWBs that share one Shopify fulfilment are listed together (AWB1 / AWB2) until the KSA AWB check confirms what went in each."}
      </p>
    </div>
  );
}

export function PodEmpty({ basis, from, to }: { basis: "fulfilled" | "delivered"; from: string; to: string }) {
  return (
    <Empty>
      No AWBs with a {basis === "delivered" ? "delivered" : "fulfilled"} date from {dayText(from)} to {dayText(to)}.{" "}
      {basis === "delivered" ? "Try the fulfilled date, or a wider range." : "Try a wider range or another store."}
    </Empty>
  );
}
