"use client";
/**
 * KSA AWB check list (docs/PIVOT.md "KSA AWB check"): new GeoHaul AWBs whose contents nobody has
 * confirmed yet. Each row opens an inline form, prefilled from the Shopify fulfilment, where the
 * Logistics coordinator says which SKUs (and how many) went in the AWB, then "Confirm contents".
 * After a confirmation the row leaves the list and a success message stays at the top.
 *
 * The browser checks the rows first (awb-rules.ts); confirmAwbContentsAction checks everything
 * again on the server (permission awb.contents, store, window, quantities).
 * Only SKUs, quantities, AWBs and order numbers are shown: no customer data.
 */
import Link from "next/link";
import { useId, useRef, useState, useTransition } from "react";
import { Check, ChevronDown, Plus, X } from "lucide-react";
import { confirmAwbContentsAction } from "@/app/actions/awb-contents";
import { Badge, btn, cx, input, label } from "@/components/ui";
import { AWB_FORM_MAX_LINES, AWB_FORM_MAX_QTY, checkRows, fulfilmentStatusText, fulfilmentStatusTone, initialRows, pickableSkus, takesEverything, unitsOf, type AwbOwed, type ContentsRow } from "./awb-rules";

export interface AwbCheckRowView {
  parcelId: string;
  awb: string;
  orderId: string;
  /** "#1001" */
  orderNumber: string;
  /** When the AWB was made (booked), else when the app learned it; preformatted in GST. */
  createdText: string;
  createdIso: string;
  shopifyStatus: string | null;
  prefill: { sku: string; qty: number }[];
  prefillShared: boolean;
  owed: AwbOwed[];
  /** The order's other AWBs still waiting for a check. */
  otherAwbs: string[];
}

interface Done {
  parcelId: string;
  message: string;
}

export function AwbCheckList({ rows }: { rows: AwbCheckRowView[] }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [done, setDone] = useState<Done[]>([]);
  const statusRef = useRef<HTMLDivElement>(null);
  const hidden = new Set(done.map((d) => d.parcelId));
  const visible = rows.filter((r) => !hidden.has(r.parcelId));
  const last = done[done.length - 1];

  return (
    <div className="space-y-3">
      <div ref={statusRef} tabIndex={-1} role="status" aria-live="polite" className="outline-none">
        {last && (
          <p className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-[#e6f6ec] px-3 py-2 text-sm text-[#17663a]">
            <Check className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>
              {last.message}. {visible.length ? `${visible.length} left to check.` : ""}
            </span>
          </p>
        )}
      </div>
      {visible.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-muted">
          <span className="block font-display text-xl font-medium text-ink">All AWBs checked</span>
          New KSA AWBs show up here when Shopify reports them.
        </p>
      ) : (
        <ul className="space-y-2" aria-label="AWBs to check">
          {visible.map((r) => (
            <AwbRow
              key={r.parcelId}
              row={r}
              open={openId === r.parcelId}
              onToggle={() => setOpenId((cur) => (cur === r.parcelId ? null : r.parcelId))}
              onConfirmed={(message) => {
                setDone((d) => [...d, { parcelId: r.parcelId, message }]);
                setOpenId(null);
                requestAnimationFrame(() => statusRef.current?.focus());
              }}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function AwbRow({ row, open, onToggle, onConfirmed }: { row: AwbCheckRowView; open: boolean; onToggle: () => void; onConfirmed: (message: string) => void }) {
  const formId = useId();
  return (
    <li className={cx("rounded-xl border bg-surface", open ? "border-accent-line" : "border-line")}>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3">
        <div className="min-w-[9rem]">
          <div className="text-xs text-muted">AWB</div>
          <div className="break-all font-mono text-sm font-medium text-ink">{row.awb}</div>
        </div>
        <div className="min-w-[6rem]">
          <div className="text-xs text-muted">Order</div>
          <Link href={`/orders/${row.orderId}`} className="text-sm font-medium text-link hover:underline">
            {row.orderNumber}
          </Link>
        </div>
        <div className="min-w-[9rem]">
          <div className="text-xs text-muted">AWB created</div>
          <time dateTime={row.createdIso} className="tabular text-sm text-ink">
            {row.createdText}
          </time>
        </div>
        <div className="min-w-[8rem]">
          <div className="text-xs text-muted">Shopify status</div>
          <Badge tone={fulfilmentStatusTone(row.shopifyStatus)}>{fulfilmentStatusText(row.shopifyStatus)}</Badge>
        </div>
        <div className="ml-auto">
          <button type="button" className={open ? btn.secondary : btn.primary} aria-expanded={open} aria-controls={formId} onClick={onToggle}>
            {open ? "Close" : "Check contents"}
            <ChevronDown className={cx("size-4 motion-safe:transition-transform", open && "rotate-180")} aria-hidden="true" />
          </button>
        </div>
      </div>
      {open && (
        <div id={formId} className="border-t border-line-2 px-4 py-4">
          <ContentsForm row={row} onConfirmed={onConfirmed} />
        </div>
      )}
    </li>
  );
}

/** A field the check flagged (aria-invalid): red border, so the line with the problem is easy to find. */
const INVALID = "aria-[invalid=true]:border-red-500 aria-[invalid=true]:ring-2 aria-[invalid=true]:ring-red-500/15";

let rowSeq = 0;
const newKey = () => `n${++rowSeq}`;

function ContentsForm({ row, onConfirmed }: { row: AwbCheckRowView; onConfirmed: (message: string) => void }) {
  const base = useId();
  const [rows, setRows] = useState<ContentsRow[]>(() => initialRows(row.prefill, row.owed, (i) => `p${i}`));
  const [errors, setErrors] = useState<string[]>([]);
  const [badRows, setBadRows] = useState<string[]>([]);
  const [serverMsg, setServerMsg] = useState<string | null>(null);
  const [othersEmpty, setOthersEmpty] = useState(false);
  const [pending, start] = useTransition();
  const pickable = pickableSkus(row.owed);
  const check = checkRows(rows, row.owed);
  const others = row.otherAwbs.join(", ");
  // Everything still open in this AWB while the order has other unchecked AWBs: they would be
  // left with nothing, so the coordinator must say that nothing went in them.
  const leavesOthersEmpty = row.otherAwbs.length > 0 && takesEverything(check.lines, row.owed);

  const update = (key: string, patch: Partial<ContentsRow>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const c = checkRows(rows, row.owed);
    setErrors(c.errors);
    setBadRows(c.badRows);
    setServerMsg(null);
    const emptyOthers = row.otherAwbs.length > 0 && takesEverything(c.lines, row.owed);
    if (!c.errors.length && emptyOthers && !othersEmpty) {
      setErrors([`Nothing would be left for AWB ${others}. Keep only what is in ${row.awb}, or tick the box if nothing went in ${others}.`]);
      return;
    }
    if (c.errors.length) return;
    const fd = new FormData();
    fd.set("parcelId", row.parcelId);
    if (emptyOthers && othersEmpty) fd.set("othersEmpty", "1");
    for (const l of c.lines) {
      fd.append("sku", l.sku);
      fd.append("qty", String(l.qty));
    }
    start(async () => {
      try {
        const r = await confirmAwbContentsAction(null, fd);
        if (r?.ok) onConfirmed(r.message ?? `AWB ${row.awb} confirmed`);
        else setServerMsg(r?.message ?? "Could not confirm. Try again.");
      } catch {
        setServerMsg("Could not reach the server. Check the connection and try again.");
      }
    });
  };

  return (
    <form onSubmit={submit} noValidate aria-label={`Contents of AWB ${row.awb}`}>
      <div className="mb-3 space-y-1 text-sm text-ink-3">
        {row.prefill.length ? (
          <p>Filled in from the Shopify fulfilment. Check it against the parcel and change anything that is different.</p>
        ) : (
          <p>Shopify did not say what is in this AWB. Add the SKUs that went in it.</p>
        )}
        {row.prefillShared && (
          <p className="rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-[#6b4100]">
            This Shopify fulfilment has more than one AWB. The rows split it evenly between them: check them against the parcel and keep only what is in{" "}
            <span className="font-mono">{row.awb}</span>.
          </p>
        )}
      </div>

      <div className="mb-4 overflow-x-auto rounded-lg border border-line-2">
        <table className="w-full text-sm">
          <caption className="sr-only">What order {row.orderNumber} still needs</caption>
          <thead>
            <tr className="text-left text-xs text-muted">
              <th scope="col" className="px-3 py-2 font-medium">SKU</th>
              <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">Item</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Still owed</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Can go in this AWB</th>
            </tr>
          </thead>
          <tbody>
            {row.owed.map((o) => (
              <tr key={o.sku} className="border-t border-line-2">
                <td className="px-3 py-1.5">
                  <span className="whitespace-nowrap font-mono">{o.sku}</span>
                  {/* Small screens: the item name under the SKU instead of its own column. */}
                  <span className="block text-xs text-ink-3 sm:hidden">{o.title}</span>
                </td>
                <td className="hidden px-3 py-1.5 text-ink-3 sm:table-cell">{o.title}</td>
                <td className="tabular px-3 py-1.5 text-right">{o.stillOwed}</td>
                <td className="tabular px-3 py-1.5 text-right">{o.open}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <fieldset>
        <legend className="mb-2 text-sm font-medium text-ink">In this AWB</legend>
        <ul className="space-y-2">
          {rows.map((r, i) => {
            const o = row.owed.find((x) => x.sku.toUpperCase() === r.sku.toUpperCase());
            const invalid = badRows.includes(r.key);
            return (
              <li key={r.key} className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 basis-56">
                  <label htmlFor={`${base}-sku-${r.key}`} className={label}>
                    SKU, line {i + 1}
                  </label>
                  <select id={`${base}-sku-${r.key}`} className={cx(input, INVALID, "mt-1 font-mono")} value={r.sku} aria-invalid={invalid || undefined} onChange={(e) => update(r.key, { sku: e.target.value })}>
                    <option value="">Pick a SKU</option>
                    {pickable.map((p) => (
                      <option key={p.sku} value={p.sku}>
                        {p.sku} – {p.title}
                      </option>
                    ))}
                    {r.sku && !pickable.some((p) => p.sku === r.sku) && <option value={r.sku}>{r.sku}</option>}
                  </select>
                </div>
                <div className="w-28">
                  <label htmlFor={`${base}-qty-${r.key}`} className={label}>
                    Quantity
                  </label>
                  <input
                    id={`${base}-qty-${r.key}`}
                    className={cx(input, INVALID, "tabular mt-1")}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={o ? o.open : AWB_FORM_MAX_QTY}
                    step={1}
                    value={r.qty}
                    aria-invalid={invalid || undefined}
                    aria-describedby={o ? `${base}-max-${r.key}` : undefined}
                    onChange={(e) => update(r.key, { qty: e.target.value })}
                  />
                </div>
                <p id={`${base}-max-${r.key}`} className="tabular pb-2.5 text-xs text-muted">
                  {o ? `Up to ${o.open}` : ""}
                </p>
                <button type="button" className={cx(btn.icon, "mb-0.5")} aria-label={`Remove line ${i + 1}`} disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>
                  <X className="size-4" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
        <button type="button" className={cx(btn.small, "mt-2")} disabled={rows.length >= AWB_FORM_MAX_LINES} onClick={() => setRows((rs) => [...rs, { key: newKey(), sku: "", qty: "" }])}>
          <Plus className="size-3.5" aria-hidden="true" />
          Add a line
        </button>
      </fieldset>

      {leavesOthersEmpty && (
        <div className="mt-3 rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]">
          <p>
            This takes everything order {row.orderNumber} still needs. AWB <span className="font-mono">{others}</span> of the same order is not checked yet and would leave this
            list with nothing recorded.
          </p>
          <label className="mt-2 flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={othersEmpty} onChange={(e) => setOthersEmpty(e.target.checked)} />
            <span>
              Nothing went in <span className="font-mono">{others}</span> (an empty or spare label).
            </span>
          </label>
        </div>
      )}

      {errors.length > 0 && (
        <ul role="alert" className="mt-3 list-disc space-y-0.5 pl-5 text-sm text-red-800">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {serverMsg && (
        <p role="alert" className="mt-3 text-sm text-red-800">
          {serverMsg}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="submit" className={btn.primary} disabled={pending} aria-busy={pending}>
          <Check className="size-4" aria-hidden="true" />
          {pending ? "Saving…" : "Confirm contents"}
        </button>
        <span className="tabular text-xs text-muted">
          {unitsOf(check.lines)} unit{unitsOf(check.lines) === 1 ? "" : "s"} in {check.lines.length} SKU{check.lines.length === 1 ? "" : "s"}
        </span>
      </div>
    </form>
  );
}
