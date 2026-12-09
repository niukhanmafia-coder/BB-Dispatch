import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { BUCKET_LABEL, assignableUsers, queueByOrder, queueBySku, queueCount, queueLines, type Bucket, type QueueFilters } from "@/services/queries";
import { assignAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, DueBadge, Empty, PageHeader, StatusBadge, StoreTag, btn, cx, input, label } from "@/components/ui";

export const metadata = { title: "Dispatch queue" };

const BUCKETS: Bucket[] = ["open", "overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today", "all"];
type Basis = "line" | "sku" | "order";

export default async function QueuePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const bucket = (BUCKETS.includes(sp.bucket as Bucket) ? sp.bucket : "open") as Bucket;
  const basis: Basis = sp.basis === "sku" || sp.basis === "order" ? sp.basis : "line";
  const f: QueueFilters = { store, bucket, sku: sp.sku || undefined, carrierAccountId: sp.carrier || undefined, ownerUserId: sp.owner || undefined, q: sp.q || undefined };
  const now = new Date();
  const count = await queueCount(db, actor, f, now);
  const keep = (over: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const merged = { bucket, basis, sku: sp.sku, carrier: sp.carrier, owner: sp.owner, q: sp.q, ...over };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    return `/queue?${p.toString()}`;
  };
  const users = await assignableUsers(db, store === "all" ? [] : [store]);

  return (
    <>
      <PageHeader
        title="Dispatch queue"
        subtitle={
          <>
            <strong className="text-ink">{BUCKET_LABEL[bucket]}</strong>: <span className="tabular">{count.units} units · {count.orders} orders · {count.lines} lines</span> ({store === "all" ? "ME + KSA" : store.toUpperCase()}). Bundles are expanded to physical SKUs; each row is store + order + line + SKU.
          </>
        }
      />

      <nav aria-label="Queue buckets" className="mb-3 flex flex-wrap gap-1.5">
        {BUCKETS.map((b) => (
          <Link key={b} href={keep({ bucket: b })} aria-current={b === bucket ? "page" : undefined} className={cx("rounded-full px-3 py-1 text-xs font-medium ring-1", b === bucket ? "bg-ink text-white ring-ink" : "bg-white text-ink ring-slate-300 hover:ring-teal")}>
            {BUCKET_LABEL[b]}
          </Link>
        ))}
      </nav>

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div role="group" aria-label="Reconciliation basis" className="flex rounded-lg border border-slate-300 bg-white p-0.5">
          {(["line", "sku", "order"] as Basis[]).map((b) => (
            <Link key={b} href={keep({ basis: b })} aria-current={basis === b ? "true" : undefined} className={cx("rounded-md px-3 py-1.5 text-xs font-semibold", basis === b ? "bg-teal text-white" : "text-ink hover:text-teal")}>
              {b === "line" ? "By line (SKU × order)" : b === "sku" ? "By SKU" : "By order"}
            </Link>
          ))}
        </div>
        <form className="flex flex-1 flex-wrap items-end gap-2" role="search">
          <input type="hidden" name="bucket" value={bucket} />
          <input type="hidden" name="basis" value={basis} />
          <div className="min-w-[10rem] flex-1">
            <label htmlFor="q" className={label}>Order #, AWB or SKU</label>
            <input id="q" name="q" defaultValue={sp.q ?? ""} className={input} placeholder="e.g. 1001 or 2901001000" />
          </div>
          <div>
            <label htmlFor="carrier" className={label}>Carrier account</label>
            <select id="carrier" name="carrier" defaultValue={sp.carrier ?? ""} className={input}>
              <option value="">Any</option>
              <option value="smsa-uae">SMSA UAE</option>
              <option value="smsa-ksa">SMSA KSA</option>
              <option value="geohaul-ksa">GeoHaul KSA</option>
            </select>
          </div>
          <div>
            <label htmlFor="owner" className={label}>Owner</label>
            <select id="owner" name="owner" defaultValue={sp.owner ?? ""} className={input}>
              <option value="">Anyone</option>
              <option value="none">Unassigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>
          <button className={btn.secondary}>Filter</button>
          {(sp.q || sp.carrier || sp.owner || sp.sku) && <Link href={keep({ q: undefined, carrier: undefined, owner: undefined, sku: undefined })} className="py-2 text-xs text-teal underline">Clear</Link>}
        </form>
      </div>

      {basis === "sku" ? <SkuView rows={await queueBySku(db, actor, f, now)} keep={keep} /> : basis === "order" ? <OrderView rows={await queueByOrder(db, actor, f, now)} now={now} /> : <LineView rows={await queueLines(db, actor, f, now)} now={now} users={users} canAssign={can(user.role, "queue.assign")} total={count.lines} />}
    </>
  );
}

function LineView({ rows, now, users, canAssign, total }: { rows: Awaited<ReturnType<typeof queueLines>>; now: Date; users: { id: string; name: string }[]; canAssign: boolean; total: number }) {
  if (!rows.length) return <Empty>Nothing in this queue. 🎉</Empty>;
  const body = (
    <>
      {total > rows.length && <p className="mb-2 text-xs text-amber-900">Showing first {rows.length} of {total} lines — narrow with filters.</p>}
      {/* Desktop table */}
      <div className="hidden overflow-hidden rounded-xl border border-slate-200 bg-white lg:block">
        <table className="w-full text-sm">
          <caption className="sr-only">Dispatch queue lines</caption>
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate">
            <tr>
              {canAssign && <th scope="col" className="w-8 px-3 py-2"><span className="sr-only">Select</span></th>}
              <th scope="col" className="px-3 py-2">Order</th>
              <th scope="col" className="px-3 py-2">SKU</th>
              <th scope="col" className="px-3 py-2 text-right">Owed</th>
              <th scope="col" className="px-3 py-2">Status</th>
              <th scope="col" className="px-3 py-2">Due by</th>
              <th scope="col" className="px-3 py-2">Lane / AWB</th>
              <th scope="col" className="px-3 py-2">Owner · next action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => (
              <tr key={r.id} className="align-top hover:bg-slate-50">
                {canAssign && (
                  <td className="px-3 py-2">
                    <input type="checkbox" name="obligationId" value={r.id} aria-label={`Select ${r.storeId.toUpperCase()} ${r.orderNumber} ${r.sku}`} className="h-4 w-4" />
                  </td>
                )}
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <StoreTag storeId={r.storeId} />
                    <Link href={`/orders/${r.orderId}`} className="font-semibold text-teal hover:underline">{r.orderNumber}</Link>
                  </div>
                  <div className="text-xs text-slate">→ {r.country ?? "?"}</div>
                </td>
                <td className="px-3 py-2">
                  <div className="font-mono text-xs font-semibold">{r.sku}</div>
                  <div className="max-w-[16rem] truncate text-xs text-slate" title={r.title}>{r.title}</div>
                  {r.isBundleComponent && <div className="text-[11px] text-slate">from bundle {r.lineSku}</div>}
                </td>
                <td className="tabular px-3 py-2 text-right">
                  <div className="font-semibold">{r.stillOwed}</div>
                  <div className="text-[11px] text-slate">of {r.ordered - r.canceled}</div>
                </td>
                <td className="px-3 py-2">
                  <StatusBadge status={r.status} />
                  {r.reasons.length > 0 && <div className="mt-1 max-w-[14rem] text-xs text-slate">{r.reasons.join("; ")}</div>}
                </td>
                <td className="px-3 py-2"><DueBadge dueBy={r.dueBy} now={now} />{r.runSlot && <div className="text-[11px] text-slate">run {r.runDate?.slice(5)} {r.runSlot}</div>}</td>
                <td className="px-3 py-2 text-xs">
                  <div>{r.laneId ?? <span className="text-red-800">No lane</span>}</div>
                  {r.awbs.map((a) => (
                    <div key={a.awb} className="font-mono text-slate">{a.awb} · {a.state.replace(/_/g, " ")}</div>
                  ))}
                </td>
                <td className="px-3 py-2 text-xs">
                  <div className={r.ownerName ? "font-medium" : "text-amber-900"}>{r.ownerName ?? "Unassigned"}</div>
                  <div className="text-slate">{r.nextAction}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* Mobile cards */}
      <ul className="space-y-2 lg:hidden">
        {rows.map((r) => (
          <li key={r.id} className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {canAssign && <input type="checkbox" name="obligationId" value={r.id} aria-label={`Select ${r.storeId.toUpperCase()} ${r.orderNumber} ${r.sku}`} className="h-4 w-4" />}
                <StoreTag storeId={r.storeId} />
                <Link href={`/orders/${r.orderId}`} className="font-semibold text-teal">{r.orderNumber}</Link>
                <span className="truncate font-mono text-xs">{r.sku}</span>
              </div>
              <span className="tabular text-sm font-semibold">×{r.stillOwed}</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <StatusBadge status={r.status} />
              <DueBadge dueBy={r.dueBy} now={now} />
            </div>
            <div className="mt-1 text-xs text-slate">{r.ownerName ?? "Unassigned"} · {r.nextAction}</div>
            {r.reasons.length > 0 && <div className="mt-1 text-xs text-slate">{r.reasons.join("; ")}</div>}
          </li>
        ))}
      </ul>
    </>
  );
  if (!canAssign) return body;
  return (
    <ActionForm action={assignAction} submit="Assign selected" className="space-y-3">
      <Card title="Bulk assign">
        <div className="grid gap-2 sm:grid-cols-3">
          <div>
            <label htmlFor="ownerUserId" className={label}>Owner</label>
            <select id="ownerUserId" name="ownerUserId" className={input}>
              <option value="">Unassigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="nextAction" className={label}>Next action (optional)</label>
            <input id="nextAction" name="nextAction" className={input} placeholder="e.g. Pack for 15:00 run" />
          </div>
          <div>
            <label htmlFor="nextActionDueAt" className={label}>Next action due (optional)</label>
            <input id="nextActionDueAt" name="nextActionDueAt" type="datetime-local" className={input} />
          </div>
        </div>
        <p className="mt-2 text-xs text-slate">Select rows below, then use “Assign selected”. Owners must have access to the item’s store.</p>
      </Card>
      {body}
    </ActionForm>
  );
}

function SkuView({ rows, keep }: { rows: Awaited<ReturnType<typeof queueBySku>>; keep: (o: Record<string, string | undefined>) => string }) {
  if (!rows.length) return <Empty>Nothing in this queue.</Empty>;
  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-sm">
        <caption className="sr-only">Owed units by physical SKU</caption>
        <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate">
          <tr>
            <th scope="col" className="px-3 py-2">SKU</th>
            <th scope="col" className="px-3 py-2 text-right">Still owed</th>
            <th scope="col" className="hidden px-3 py-2 text-right sm:table-cell">Overdue</th>
            <th scope="col" className="hidden px-3 py-2 text-right md:table-cell">Booked</th>
            <th scope="col" className="hidden px-3 py-2 text-right md:table-cell">Via bundles</th>
            <th scope="col" className="px-3 py-2 text-right">Orders</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r) => (
            <tr key={r.sku}>
              <td className="px-3 py-2">
                <Link href={keep({ basis: "line", sku: r.sku })} className="font-mono text-xs font-semibold text-teal hover:underline">{r.sku}</Link>
                <div className="text-xs text-slate">{r.title}</div>
              </td>
              <td className="tabular px-3 py-2 text-right font-semibold">{r.stillOwed}</td>
              <td className="tabular hidden px-3 py-2 text-right sm:table-cell">{r.overdueUnits ? <Badge tone="red">{r.overdueUnits}</Badge> : 0}</td>
              <td className="tabular hidden px-3 py-2 text-right md:table-cell">{r.booked}</td>
              <td className="tabular hidden px-3 py-2 text-right md:table-cell">{r.viaBundle}</td>
              <td className="tabular px-3 py-2 text-right">{r.orders}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t border-slate-100 px-3 py-2 text-xs text-slate">SKU basis: bundle units are counted per physical component (e.g. one FPA + washer bundle = 1 FPA + 1 washer). Refunds/cancellations are subtracted once.</p>
    </div>
  );
}

function OrderView({ rows, now }: { rows: Awaited<ReturnType<typeof queueByOrder>>; now: Date }) {
  if (!rows.length) return <Empty>Nothing in this queue.</Empty>;
  const tone = { complete: "green", partial: "amber", open: "teal", closed: "neutral", review: "red" } as const;
  return (
    <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
      {rows.map((r) => (
        <li key={r.orderId} className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <StoreTag storeId={r.storeId} />
              <Link href={`/orders/${r.orderId}`} className="font-semibold text-teal hover:underline">{r.orderNumber}</Link>
              <span className="text-xs text-slate">→ {r.country}</span>
            </div>
            <Badge tone={tone[r.state]}>{r.state === "partial" ? "Partially shipped" : r.state === "complete" ? "Complete" : r.state === "review" ? "Needs review" : r.state === "closed" ? "Closed" : "Open"}</Badge>
          </div>
          <div className="tabular mt-1 text-xs text-slate">
            {r.owed} of {r.units} unit(s) owed · {r.openComponents}/{r.components} components open
          </div>
          <ul className="mt-2 flex flex-wrap gap-1">
            {r.componentList.map((c) => (
              <li key={c.sku}>
                <Badge tone={c.owed ? "amber" : "green"}>{c.sku} {c.owed ? `×${c.owed} owed` : "✓"}</Badge>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center justify-between text-xs">
            <DueBadge dueBy={r.dueBy} now={now} />
            <span className="text-slate">{r.owner ?? "Unassigned"}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}
