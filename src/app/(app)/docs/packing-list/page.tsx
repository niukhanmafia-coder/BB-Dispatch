import { notFound } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { Forbidden } from "@/components/ui";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { packingList } from "@/exports/documents";
import { formatInZone } from "@/domain/time";
import { PrintButton } from "@/components/print-button";

export const metadata = { title: "Packing list" };

export default async function PackingListPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "docs.download")) return <Forbidden what="download dispatch documents" />;
  if (!sp.account || !/^[a-z0-9-]+$/.test(sp.account)) notFound();
  const store = await currentStore(sp.store);
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : undefined;
  const slot = sp.slot && /^\d{2}:\d{2}$/.test(sp.slot) ? sp.slot : undefined;
  const d = await packingList(getDb(), actor, { carrierAccountId: sp.account, runDate: date, runSlot: slot, store });

  return (
    <article className="mx-auto max-w-4xl rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200 print:shadow-none print:ring-0">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h1 className="text-xl font-bold">Packing list · {sp.account}</h1>
          <p className="text-sm text-slate">{date ? `${date} ${slot ?? ""} run` : "All open units"} · {store === "all" ? "ME + KSA" : store.toUpperCase()} · generated {formatInZone(d.generatedAt)} GST</p>
        </div>
        <PrintButton />
      </header>
      {d.orders.length === 0 ? <p className="mt-4 text-sm">Nothing to pack for this run.</p> : (
        <>
          <table className="mt-4 w-full text-left text-sm">
            <caption className="sr-only">Units to pack per order</caption>
            <thead className="border-b border-slate-300 text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Order</th><th className="pr-2">AWB</th><th className="pr-2">Physical SKU</th><th className="pr-2">Item</th><th className="pr-2 text-right">Qty</th><th className="pr-2">Checked</th></tr></thead>
            <tbody>
              {d.orders.map((o) =>
                o.lines.map((l, i) => (
                  <tr key={`${o.orderId}-${l.sku}`} className={i === 0 ? "border-t border-slate-200" : ""}>
                    <td className="py-1 pr-2 align-top">{i === 0 && <><strong>{o.store.toUpperCase()} {o.orderNumber}</strong><div className="text-xs text-slate">{o.country}{o.consignee === "missing" || o.consignee === "invalid" ? " · consignee ID needed" : ""}</div></>}</td>
                    <td className="pr-2 align-top font-mono text-xs">{i === 0 ? o.awbs.join(", ") || "—" : ""}</td>
                    <td className="pr-2 font-mono text-xs">{l.sku}</td>
                    <td className="pr-2">{l.title}{l.fromBundle && <span className="text-xs text-slate"> (from bundle {l.fromBundle})</span>}</td>
                    <td className="tabular pr-2 text-right font-semibold">{l.qty}</td>
                    <td className="pr-2"><span className="inline-block h-4 w-4 border border-slate-400" aria-hidden /></td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
          <h2 className="mt-6 text-sm font-semibold">Totals by SKU</h2>
          <ul className="tabular mt-1 grid grid-cols-2 gap-1 text-sm sm:grid-cols-4">
            {d.totals.map(([sku, n]) => <li key={sku}><span className="font-mono text-xs">{sku}</span> × {n}</li>)}
          </ul>
          <p className="mt-6 text-xs text-slate">Packed by ____________ · Checked by ____________ · Upload the signed manifest under Sources → Imports.</p>
        </>
      )}
    </article>
  );
}
