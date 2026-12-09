import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { queueLines, todaysRuns } from "@/services/queries";
import { localDate } from "@/domain/time";
import { Badge, Card, Empty, PageHeader, StoreTag, btn } from "@/components/ui";

export const metadata = { title: "Runs & documents" };

export default async function BatchesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const now = new Date();
  const today = localDate(now);
  const [runs, lines] = await Promise.all([todaysRuns(db, actor, store, now), queueLines(db, actor, { store, bucket: "open" }, now, 1000)]);
  const kw = [...new Map(lines.filter((l) => l.country === "KW").map((l) => [l.orderId, l])).values()];
  const docs = can(user.role, "docs.download");
  const accounts = [...new Set(runs.map((r) => r.account))];

  return (
    <>
      <PageHeader title="Runs & documents" subtitle={<>Carrier runs for today ({today}, Gulf Standard Time) and the paperwork for each. Documents are generated from verified state and leave out customer contact details.</>} />

      <Card title="Today’s runs">
        {runs.length === 0 ? <Empty>No units assigned to a run today.</Empty> : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {runs.map((r) => (
              <div key={`${r.account}-${r.slot}`} className="rounded-lg border border-slate-200 p-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-sm font-semibold">{r.account}</span>
                  <Badge tone={r.when === "earlier" ? "red" : "teal"}>{r.slot === "carry-over" ? "Carry-over" : `${r.slot} run`}</Badge>
                </div>
                <div className="tabular mt-1 text-sm">{r.ready} ready to pack · {r.booked} booked, waiting for pickup</div>
                <div className="mt-2 flex flex-wrap gap-2 text-xs">
                  <Link className="text-teal underline" href={`/queue?carrier=${r.account}&bucket=open`}>Open in queue</Link>
                  {docs && r.slot !== "carry-over" && <Link className="text-teal underline" href={`/docs/packing-list?account=${r.account}&date=${today}&slot=${encodeURIComponent(r.slot)}`}>Packing list</Link>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {docs && (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card title="Exports">
            <ul className="space-y-2 text-sm">
              <li><a className="text-teal underline" href={`/api/docs/orders?store=${store}&bucket=open`}>Orders CSV — everything still owed ({store === "all" ? "ME + KSA" : store.toUpperCase()})</a></li>
              <li><a className="text-teal underline" href={`/api/docs/orders?store=${store}&bucket=due_today`}>Orders CSV — due today</a></li>
              <li><a className="text-teal underline" href={`/api/docs/orders?store=${store}&bucket=overdue`}>Orders CSV — overdue</a></li>
              {(accounts.length ? accounts : ["smsa-uae", "smsa-ksa", "geohaul-ksa"]).map((a) => (
                <li key={a}><Link className="text-teal underline" href={`/docs/packing-list?account=${a}`}>Packing list — all open {a} units</Link></li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-slate">
              AWB label PDFs come from the carrier. This app does not create AWBs, and no verified read-only SMSA label endpoint is available yet, so labels stay in the carrier portal.
            </p>
          </Card>
          <Card title={`Kuwait invoices (${kw.length})`}>
            {kw.length === 0 ? <Empty>No open Kuwait orders.</Empty> : (
              <ul className="space-y-1 text-sm">
                {kw.map((l) => (
                  <li key={l.orderId} className="flex flex-wrap items-center gap-2"><StoreTag storeId={l.storeId} /> <Link className="text-teal underline" href={`/docs/invoice/${l.orderId}`}>{l.orderNumber}</Link> <span className="text-xs text-slate">KWD · HS codes · origin China</span></li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
      {!docs && <p className="mt-4 text-sm text-slate">Your role cannot download dispatch documents.</p>}
      <div className="mt-4"><Link href="/queue" className={btn.secondary}>← Queue</Link></div>
    </>
  );
}
