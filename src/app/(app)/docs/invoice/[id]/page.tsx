import { notFound } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { Forbidden } from "@/components/ui";
import { getDb } from "@/db/client";
import { kuwaitInvoice } from "@/exports/documents";
import { ValidationError } from "@/services/actor";
import { formatInZone } from "@/domain/time";
import { PrintButton } from "@/components/print-button";

export const metadata = { title: "Kuwait commercial invoice" };

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { user, actor } = await requireActor();
  if (!can(user.role, "docs.download")) return <Forbidden what="download dispatch documents" />;
  let inv;
  try {
    inv = await kuwaitInvoice(getDb(), actor, id);
  } catch (e) {
    if (e instanceof ValidationError) return <p className="rounded-lg bg-amber-50 p-4 text-sm text-amber-900">{e.message}</p>;
    throw e;
  }
  if (!inv) notFound();
  return (
    <article className="mx-auto max-w-4xl rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 print:shadow-none print:ring-0">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h1 className="text-xl font-bold">Commercial invoice</h1>
          <p className="text-sm text-slate">Baby Brezza {inv.order.storeId.toUpperCase()} · order {inv.order.orderNumber} · destination Kuwait · AWB {inv.awbs.join(", ") || "to be assigned"}</p>
          <p className="text-xs text-slate">Generated {formatInZone(inv.generatedAt)} GST · currency KWD (3 decimals) · {inv.basis === "shipment" ? "items in this shipment" : "all order items"}</p>
        </div>
        <PrintButton />
      </header>
      {inv.missing.length > 0 && <p role="alert" className="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800 ring-1 ring-red-200">Missing catalog data — fix in Admin before printing: {inv.missing.join("; ")}</p>}
      <table className="mt-4 w-full text-left text-sm">
        <caption className="sr-only">Invoice lines</caption>
        <thead className="border-b border-slate-300 text-xs uppercase text-slate"><tr><th className="py-1 pr-2">SKU</th><th className="pr-2">Description</th><th className="pr-2">HS code</th><th className="pr-2">Origin</th><th className="pr-2 text-right">Qty</th><th className="pr-2 text-right">Unit (KWD)</th><th className="text-right">Total (KWD)</th></tr></thead>
        <tbody className="divide-y divide-slate-100">
          {inv.lines.map((l) => (
            <tr key={l.sku}><td className="py-1 pr-2 font-mono text-xs">{l.sku}</td><td className="pr-2">{l.description}</td><td className="pr-2 font-mono text-xs">{l.hsCode || "—"}</td><td className="pr-2">{l.origin}</td><td className="tabular pr-2 text-right">{l.qty}</td><td className="tabular pr-2 text-right">{l.unitKwd}</td><td className="tabular text-right">{l.totalKwd}</td></tr>
          ))}
        </tbody>
        <tfoot><tr className="border-t border-slate-300 font-semibold"><td colSpan={6} className="py-1 pr-2 text-right">Total declared value</td><td className="tabular text-right">{inv.total} KWD</td></tr></tfoot>
      </table>
      {inv.heldBack.length > 0 && <p className="mt-2 text-xs text-slate">Not in this shipment (owed later, declared on its own AWB): {inv.heldBack.join(", ")}.</p>}
      <p className="mt-6 text-xs text-slate">Values are standalone declared values per SKU. Consignee details are taken from the carrier AWB; this document deliberately carries no personal data.</p>
    </article>
  );
}
