import { notFound } from "next/navigation";
import { storeScopeText } from "@/lib/store-scope";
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
    <article className="mx-auto max-w-4xl rounded-xl border border-line bg-white p-5 text-black sm:p-8 print:max-w-none print:rounded-none print:border-0 print:p-0">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-black pb-4">
        <div>
          <h1 className="font-display text-[30px] font-medium leading-tight tracking-tight">Packing list · {sp.account}</h1>
          <p className="text-sm text-zinc-600">{date ? `${date} ${slot ?? ""} run` : "All open units"} · {storeScopeText(store, user.storeIds)} · generated {formatInZone(d.generatedAt)} GST</p>
        </div>
        <PrintButton />
      </header>
      {d.orders.length === 0 ? <p className="mt-4 text-sm">Nothing to pack for this run.</p> : (
        <>
          <div className="relative mt-5 overflow-x-auto print:overflow-visible">
          <table className="w-full min-w-[560px] text-left text-sm print:min-w-0">
            <caption className="sr-only">Units to pack per order</caption>
            <thead className="border-b border-black text-xs font-medium text-zinc-600"><tr><th className="py-2 pr-3">Order</th><th className="py-2 pr-3">AWB</th><th className="py-2 pr-3">Physical SKU</th><th className="py-2 pr-3">Item</th><th className="py-2 pr-3 text-right">Qty</th><th className="py-2 pr-3">Checked</th></tr></thead>
            <tbody>
              {d.orders.map((o) =>
                o.lines.map((l, i) => (
                  <tr key={`${o.orderId}-${l.sku}`} className={i === 0 ? "border-t border-zinc-300" : ""}>
                    <td className="py-2 pr-3 align-top">{i === 0 && <><strong>{o.store.toUpperCase()} {o.orderNumber}</strong><div className="text-xs text-zinc-600">{o.country}{o.consignee === "missing" || o.consignee === "invalid" ? " · consignee ID needed" : ""}</div></>}</td>
                    <td className="py-2 pr-3 align-top font-mono text-xs">{i === 0 ? o.awbs.join(", ") || "—" : ""}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{l.sku}</td>
                    <td className="py-2 pr-3">{l.title}{l.fromBundle && <span className="text-xs text-zinc-600"> (from bundle {l.fromBundle})</span>}</td>
                    <td className="tabular py-2 pr-3 text-right font-semibold">{l.qty}</td>
                    <td className="py-2 pr-3"><span className="inline-block h-4 w-4 border border-zinc-500" aria-hidden /></td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
          </div>
          <h2 className="mt-6 text-sm font-semibold">Totals by SKU</h2>
          <ul className="tabular mt-1 grid grid-cols-2 gap-1 text-sm sm:grid-cols-4">
            {d.totals.map(([sku, n]) => <li key={sku}><span className="font-mono text-xs">{sku}</span> × {n}</li>)}
          </ul>
          <p className="mt-6 text-xs text-zinc-600">Packed by ____________ · Checked by ____________ · Upload the signed manifest under Sources → Imports.</p>
        </>
      )}
    </article>
  );
}
