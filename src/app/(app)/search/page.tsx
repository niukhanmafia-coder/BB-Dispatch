import Link from "next/link";
import { redirect } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { countOrdersBeforeWindow, findOrders } from "@/services/queries";
import { requestNow } from "@/services/board";
import { opsWindowNote, tooOldMessage } from "@/domain/window";
import { Card, Empty, PageHeader, StoreTag, link } from "@/components/ui";

export const metadata = { title: "Find order" };

export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { q = "" } = await searchParams;
  const { actor } = await requireActor();
  const term = q.slice(0, 60);
  const db = getDb();
  const now = requestNow();
  const hits = term ? await findOrders(db, actor, term, now) : [];
  if (hits.length === 1) redirect(`/orders/${hits[0].id}`);
  // Nothing in the window: say so when the order exists but is older (a count only, no data).
  const tooOld = term && !hits.length ? (await countOrdersBeforeWindow(db, actor, term, now)) > 0 : false;
  return (
    <>
      <PageHeader title="Find an order" subtitle={`Search by order number (e.g. 1003 or #1003) or by AWB. The same order number can exist in both stores — they never merge. ${opsWindowNote()}`} />
      <Card>
        {!term ? <Empty>Type an order number or AWB in the search box.</Empty> : hits.length === 0 ? <Empty>{tooOld ? tooOldMessage() : <>No order or AWB “{term}” in your stores.</>}</Empty> : (
          <ul className="-my-2 divide-y divide-line-2 text-sm">
            {hits.map((h) => <li key={h.id} className="flex items-center gap-2 py-2.5"><StoreTag storeId={h.storeId} /> <Link href={`/orders/${h.id}`} className={`${link} font-mono`}>{h.orderNumber}</Link></li>)}
          </ul>
        )}
      </Card>
    </>
  );
}
