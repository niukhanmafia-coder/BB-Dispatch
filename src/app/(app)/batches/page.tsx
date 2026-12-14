import Link from "next/link";
import { storeScopeText } from "@/lib/store-scope";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { requestNow } from "@/services/board";
import { currentStore } from "@/lib/view";
import { isEmbeddedDemoDb } from "@/lib/demo";
import { CsvExportButton } from "@/components/csv-export-button";
import { queueLines, todaysRuns } from "@/services/queries";
import { localDate } from "@/domain/time";
import { Badge, Card, Empty, PageHeader, StoreTag, btn, link } from "@/components/ui";

export const metadata = { title: "Runs & documents" };

export default async function BatchesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const now = requestNow();
  const today = localDate(now);
  const [runs, lines] = await Promise.all([todaysRuns(db, actor, store, now), queueLines(db, actor, { store, bucket: "open" }, now, 1000)]);
  const kw = [...new Map(lines.filter((l) => l.country === "KW").map((l) => [l.orderId, l])).values()];
  const docs = can(user.role, "docs.download");
  const accounts = [...new Set(runs.map((r) => r.account))];
  // Embedded demo database: /api/* runs in a separate Vercel function with its own in-memory
  // data (and no record of this session), so download through a server action instead.
  const embedded = isEmbeddedDemoDb();
  const csv = (bucket: string, label: React.ReactNode) =>
    embedded ? <CsvExportButton className={link} store={store} bucket={bucket}>{label}</CsvExportButton> : <a className={link} href={`/api/docs/orders?store=${store}&bucket=${bucket}`}>{label}</a>;

  return (
    <div className="space-y-6">
      <PageHeader title="Runs & documents" subtitle={<>Carrier runs for today (<span className="tabular">{today}</span>, Gulf Standard Time) and the paperwork for each. Documents are generated from verified state and leave out customer contact details.</>} />

      <Card title="Today’s runs">
        {runs.length === 0 ? <Empty>No units assigned to a run today.</Empty> : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {runs.map((r) => (
              <div key={`${r.account}-${r.slot}`} className="rounded-lg border border-line bg-pane p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[13px] font-semibold text-ink">{r.account}</span>
                  <Badge tone={r.when === "earlier" ? "red" : "teal"}>{r.slot === "carry-over" ? "Carry-over" : `${r.slot} run`}</Badge>
                </div>
                <div className="tabular mt-1.5 text-sm text-muted">{r.ready} ready to pack · {r.booked} booked, waiting for pickup</div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Link className={btn.small} href={`/queue?carrier=${r.account}&bucket=open`}>Open in queue</Link>
                  {docs && r.slot !== "carry-over" && <Link className={btn.small} href={`/docs/packing-list?account=${r.account}&date=${today}&slot=${encodeURIComponent(r.slot)}`}>Packing list</Link>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {docs && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Exports">
            <ul className="divide-y divide-line-2 text-sm">
              <li className="pb-2">{csv("open", <>Orders CSV — everything still owed ({storeScopeText(store, user.storeIds)})</>)}</li>
              <li className="py-2">{csv("due_today", "Orders CSV — due today")}</li>
              <li className="py-2">{csv("overdue", "Orders CSV — overdue")}</li>
              {(accounts.length ? accounts : ["smsa-uae", "smsa-ksa", "geohaul-ksa"]).map((a) => (
                <li key={a} className="py-2 last:pb-0"><Link className={link} href={`/docs/packing-list?account=${a}`}>Packing list — all open <span className="font-mono text-[13px]">{a}</span> units</Link></li>
              ))}
            </ul>
            <p className="mt-4 border-t border-line-2 pt-3 text-xs leading-relaxed text-muted">
              AWB label PDFs come from the carrier. This app does not create AWBs, and no verified read-only SMSA label endpoint is available yet, so labels stay in the carrier portal.
            </p>
          </Card>
          <Card title={`Kuwait invoices (${kw.length})`}>
            {kw.length === 0 ? <Empty>No open Kuwait orders.</Empty> : (
              <ul className="divide-y divide-line-2 text-sm">
                {kw.map((l) => (
                  <li key={l.orderId} className="flex flex-wrap items-center gap-2 py-2 first:pt-0 last:pb-0"><StoreTag storeId={l.storeId} /> <Link className={`${link} font-mono text-[13px]`} href={`/docs/invoice/${l.orderId}`}>{l.orderNumber}</Link> <span className="text-xs text-muted">KWD · HS codes · origin China</span></li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
      {!docs && <p className="text-sm text-muted">Your role cannot download dispatch documents.</p>}
      <div><Link href="/queue" className={btn.secondary}>← Queue</Link></div>
    </div>
  );
}
