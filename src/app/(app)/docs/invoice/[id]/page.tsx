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
    if (e instanceof ValidationError) return <p className="rounded-xl border border-[#f1d58c] bg-[#fdf3dc] p-4 text-sm text-[#6b4100]">{e.message}</p>;
    throw e;
  }
  if (!inv) notFound();
  return (
    <article className="mx-auto max-w-4xl rounded-xl border border-line bg-white p-5 text-black sm:p-8 print:max-w-none print:rounded-none print:border-0 print:p-0">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-black pb-4">
        <div>
          <h1 className="font-display text-[30px] font-medium leading-tight tracking-tight">Commercial invoice</h1>
          <p className="text-sm text-zinc-600">Baby Brezza {inv.order.storeId.toUpperCase()} · order {inv.order.orderNumber} · destination Kuwait · AWB {inv.awbs.join(", ") || "to be assigned"}</p>
          <p className="text-xs text-zinc-600">Generated {formatInZone(inv.generatedAt)} GST · currency KWD (3 decimals) · {inv.basis === "shipment" ? "items in this shipment" : "all order items"}</p>
        </div>
        <PrintButton />
      </header>
      {inv.missing.length > 0 && <p role="alert" className="mt-4 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-[#a1231f]">Missing catalog data — fix in Admin before printing: {inv.missing.join("; ")}</p>}
      <div className="relative mt-5 overflow-x-auto print:overflow-visible">
      <table className="w-full min-w-[560px] text-left text-sm print:min-w-0">
        <caption className="sr-only">Invoice lines</caption>
        <thead className="border-b border-black text-xs font-medium text-zinc-600"><tr><th className="py-2 pr-3">SKU</th><th className="py-2 pr-3">Description</th><th className="py-2 pr-3">HS code</th><th className="py-2 pr-3">Origin</th><th className="py-2 pr-3 text-right">Qty</th><th className="py-2 pr-3 text-right">Unit (KWD)</th><th className="py-2 text-right">Total (KWD)</th></tr></thead>
        <tbody className="divide-y divide-zinc-200">
          {inv.lines.map((l) => (
            <tr key={l.sku}><td className="py-2 pr-3 font-mono text-xs">{l.sku}</td><td className="py-2 pr-3">{l.description}</td><td className="py-2 pr-3 font-mono text-xs">{l.hsCode || "—"}</td><td className="py-2 pr-3">{l.origin}</td><td className="tabular py-2 pr-3 text-right">{l.qty}</td><td className="tabular py-2 pr-3 text-right">{l.unitKwd}</td><td className="tabular py-2 text-right">{l.totalKwd}</td></tr>
          ))}
        </tbody>
        <tfoot><tr className="border-t border-black font-semibold"><td colSpan={6} className="py-2 pr-3 text-right">Total declared value</td><td className="tabular py-2 text-right">{inv.total} KWD</td></tr></tfoot>
      </table>
      </div>
      {inv.heldBack.length > 0 && <p className="mt-2 text-xs text-zinc-600">Not in this shipment (owed later, declared on its own AWB): {inv.heldBack.join(", ")}.</p>}
      <p className="mt-6 text-xs text-zinc-600">Values are standalone declared values per SKU. Consignee details are taken from the carrier AWB; this document deliberately carries no personal data.</p>
    </article>
  );
}
