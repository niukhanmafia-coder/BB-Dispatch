import Link from "next/link";
import { storeScopeText } from "@/lib/store-scope";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { requestNow } from "@/services/board";
import { currentStore } from "@/lib/view";
import { BUCKET_LABEL, assignableUsers, queueByOrder, queueBySku, queueCount, queueLines, type Bucket, type QueueFilters } from "@/services/queries";
import { assignAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, DueBadge, Empty, PageHeader, StatusBadge, StoreTag, btn, cx, input, label, link, tbl } from "@/components/ui";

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
  const now = requestNow();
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
            <strong className="text-ink">{BUCKET_LABEL[bucket]}</strong>: <span className="tabular">{count.units} units · {count.orders} orders · {count.lines} lines</span> ({storeScopeText(store, user.storeIds)}). Bundles are expanded to physical SKUs; each row is store + order + line + SKU.
          </>
        }
      />

      <nav aria-label="Queue buckets" className="mb-4 flex flex-wrap gap-1.5">
        {BUCKETS.map((b) => (
          <Link key={b} href={keep({ bucket: b })} aria-current={b === bucket ? "page" : undefined} className={cx("rounded-full border px-3 py-1 text-xs font-medium transition-colors", b === bucket ? "border-accent-line bg-accent-soft text-accent-dark" : "border-line bg-surface text-ink-3 hover:bg-hover hover:text-ink")}>
            {BUCKET_LABEL[b]}
          </Link>
        ))}
      </nav>

      <div className="mb-6 flex flex-col gap-3 lg:flex-row lg:items-end">
        <div role="group" aria-label="Reconciliation basis" className="flex max-w-full self-start overflow-x-auto rounded-lg bg-chip p-0.5 lg:self-auto">
          {(["line", "sku", "order"] as Basis[]).map((b) => (
            <Link key={b} href={keep({ basis: b })} aria-current={basis === b ? "true" : undefined} className={cx("whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors", basis === b ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink")}>
              {b === "line" ? "By line (SKU × order)" : b === "sku" ? "By SKU" : "By order"}
            </Link>
          ))}
        </div>
        <form className="flex min-w-0 flex-1 flex-wrap items-end gap-2" role="search">
          <input type="hidden" name="bucket" value={bucket} />
          <input type="hidden" name="basis" value={basis} />
          <div className="min-w-0 basis-full sm:min-w-[12rem] sm:basis-auto sm:flex-1">
            <label htmlFor="q" className={label}>Order #, AWB or SKU</label>
            <input id="q" name="q" defaultValue={sp.q ?? ""} className={cx(input, "mt-1")} placeholder="e.g. 1001 or 2901001000" />
          </div>
          <div className="min-w-[8rem] flex-1 sm:flex-none">
            <label htmlFor="carrier" className={label}>Carrier account</label>
            <select id="carrier" name="carrier" defaultValue={sp.carrier ?? ""} className={cx(input, "mt-1")}>
              <option value="">Any</option>
              <option value="smsa-uae">SMSA UAE</option>
              <option value="smsa-ksa">SMSA KSA</option>
              <option value="geohaul-ksa">GeoHaul KSA</option>
            </select>
          </div>
          <div className="min-w-[8rem] flex-1 sm:flex-none">
            <label htmlFor="owner" className={label}>Owner</label>
            <select id="owner" name="owner" defaultValue={sp.owner ?? ""} className={cx(input, "mt-1")}>
              <option value="">Anyone</option>
              <option value="none">Unassigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>
          <button className={btn.secondary}>Filter</button>
          {(sp.q || sp.carrier || sp.owner || sp.sku) && <Link href={keep({ q: undefined, carrier: undefined, owner: undefined, sku: undefined })} className={cx(link, "py-2 text-sm")}>Clear</Link>}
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
      {total > rows.length && <p className="mb-3 text-xs text-[#8a5300]">Showing first {rows.length} of {total} lines — narrow with filters.</p>}
      {/* Desktop table */}
      <div className={cx(tbl.wrap, "hidden lg:block")}>
        <table className={tbl.table}>
          <caption className="sr-only">Dispatch queue lines</caption>
          <thead>
            <tr>
              {canAssign && <th scope="col" className={cx(tbl.th, "w-8")}><span className="sr-only">Select</span></th>}
              <th scope="col" className={tbl.th}>Order</th>
              <th scope="col" className={tbl.th}>SKU</th>
              <th scope="col" className={cx(tbl.th, "text-right")}>Owed</th>
              <th scope="col" className={tbl.th}>Status</th>
              <th scope="col" className={tbl.th}>Due by</th>
              <th scope="col" className={tbl.th}>Lane / AWB</th>
              <th scope="col" className={tbl.th}>Owner · next action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-pane">
                {canAssign && (
                  <td className={tbl.td}>
                    <input type="checkbox" name="obligationId" value={r.id} aria-label={`Select ${r.storeId.toUpperCase()} ${r.orderNumber} ${r.sku}`} className="size-4 accent-accent" />
                  </td>
                )}
                <td className={tbl.td}>
                  <div className="flex items-center gap-1.5">
                    <StoreTag storeId={r.storeId} />
                    <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono font-semibold")}>{r.orderNumber}</Link>
                  </div>
                  <div className="mt-0.5 text-xs text-muted">→ {r.country ?? "?"}</div>
                </td>
                <td className={tbl.td}>
                  <div className="font-mono text-xs font-semibold text-ink">{r.sku}</div>
                  <div className="max-w-[12rem] truncate text-xs text-muted" title={r.title}>{r.title}</div>
                  {r.isBundleComponent && <div className="text-[11px] text-subtle">from bundle <span className="font-mono">{r.lineSku}</span></div>}
                </td>
                <td className={cx(tbl.td, "tabular text-right")}>
                  <div className="font-mono font-semibold text-ink">{r.stillOwed}</div>
                  <div className="text-[11px] text-subtle">of {r.ordered - r.canceled}</div>
                </td>
                <td className={tbl.td}>
                  <StatusBadge status={r.status} />
                  {r.reasons.length > 0 && <div className="mt-1 max-w-[12rem] text-xs text-muted">{r.reasons.join("; ")}</div>}
                </td>
                <td className={cx(tbl.td, "text-xs")}><DueBadge dueBy={r.dueBy} now={now} />{r.runSlot && <div className="text-[11px] text-subtle">run {r.runDate?.slice(5)} {r.runSlot}</div>}</td>
                <td className={cx(tbl.td, "text-xs")}>
                  <div className="whitespace-nowrap font-mono">{r.laneId ?? <span className="font-sans text-[#a1231f]">No lane</span>}</div>
                  {r.awbs.map((a) => (
                    <div key={a.awb} className="font-mono text-muted"><span className="whitespace-nowrap">{a.awb}</span> · {a.state.replace(/_/g, " ")}</div>
                  ))}
                </td>
                <td className={cx(tbl.td, "text-xs")}>
                  <div className={r.ownerName ? "font-medium text-ink" : "text-[#8a5300]"}>{r.ownerName ?? "Unassigned"}</div>
                  <div className="text-muted">{r.nextAction}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {/* Mobile cards */}
      <ul className="space-y-2 lg:hidden">
        {rows.map((r) => (
          <li key={r.id} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {canAssign && <input type="checkbox" name="obligationId" value={r.id} aria-label={`Select ${r.storeId.toUpperCase()} ${r.orderNumber} ${r.sku}`} className="size-4 shrink-0 accent-accent" />}
                <StoreTag storeId={r.storeId} />
                <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono font-semibold")}>{r.orderNumber}</Link>
                <span className="truncate font-mono text-xs text-ink-3">{r.sku}</span>
              </div>
              <span className="tabular shrink-0 font-mono text-sm font-semibold text-ink">×{r.stillOwed}</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <StatusBadge status={r.status} />
              <DueBadge dueBy={r.dueBy} now={now} />
            </div>
            <div className="mt-2 text-xs text-muted">{r.ownerName ?? "Unassigned"} · {r.nextAction}</div>
            {r.reasons.length > 0 && <div className="mt-1 text-xs text-muted">{r.reasons.join("; ")}</div>}
          </li>
        ))}
      </ul>
    </>
  );
  if (!canAssign) return body;
  return (
    <ActionForm action={assignAction} submit="Assign selected" submitClassName={btn.primary} className="space-y-4">
      <Card title="Bulk assign">
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="ownerUserId" className={label}>Owner</label>
            <select id="ownerUserId" name="ownerUserId" className={cx(input, "mt-1")}>
              <option value="">Unassigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="nextAction" className={label}>Next action (optional)</label>
            <input id="nextAction" name="nextAction" className={cx(input, "mt-1")} placeholder="e.g. Pack for 15:00 run" />
          </div>
          <div>
            <label htmlFor="nextActionDueAt" className={label}>Next action due (optional)</label>
            <input id="nextActionDueAt" name="nextActionDueAt" type="datetime-local" className={cx(input, "mt-1")} />
          </div>
        </div>
        <p className="mt-3 text-xs text-muted">Select rows below, then use “Assign selected”. Owners must have access to the item’s store.</p>
      </Card>
      {body}
    </ActionForm>
  );
}

function SkuView({ rows, keep }: { rows: Awaited<ReturnType<typeof queueBySku>>; keep: (o: Record<string, string | undefined>) => string }) {
  if (!rows.length) return <Empty>Nothing in this queue.</Empty>;
  return (
    <div className={tbl.wrap}>
      <table className={tbl.table}>
        <caption className="sr-only">Owed units by physical SKU</caption>
        <thead>
          <tr>
            <th scope="col" className={tbl.th}>SKU</th>
            <th scope="col" className={cx(tbl.th, "text-right")}>Still owed</th>
            <th scope="col" className={cx(tbl.th, "hidden text-right sm:table-cell")}>Overdue</th>
            <th scope="col" className={cx(tbl.th, "hidden text-right md:table-cell")}>Booked</th>
            <th scope="col" className={cx(tbl.th, "hidden text-right md:table-cell")}>Via bundles</th>
            <th scope="col" className={cx(tbl.th, "text-right")}>Orders</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.sku} className="hover:bg-pane">
              <td className={tbl.td}>
                <Link href={keep({ basis: "line", sku: r.sku })} className={cx(link, "font-mono text-xs font-semibold")}>{r.sku}</Link>
                <div className="text-xs text-muted">{r.title}</div>
              </td>
              <td className={cx(tbl.td, "tabular text-right font-mono font-semibold text-ink")}>{r.stillOwed}</td>
              <td className={cx(tbl.td, "tabular hidden text-right font-mono sm:table-cell")}>{r.overdueUnits ? <Badge tone="red">{r.overdueUnits}</Badge> : 0}</td>
              <td className={cx(tbl.td, "tabular hidden text-right font-mono md:table-cell")}>{r.booked}</td>
              <td className={cx(tbl.td, "tabular hidden text-right font-mono md:table-cell")}>{r.viaBundle}</td>
              <td className={cx(tbl.td, "tabular text-right font-mono")}>{r.orders}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t border-line-2 px-4 py-3 text-xs text-muted">SKU basis: bundle units are counted per physical component (e.g. one FPA + washer bundle = 1 FPA + 1 washer). Refunds/cancellations are subtracted once.</p>
    </div>
  );
}

function OrderView({ rows, now }: { rows: Awaited<ReturnType<typeof queueByOrder>>; now: Date }) {
  if (!rows.length) return <Empty>Nothing in this queue.</Empty>;
  const tone = { complete: "green", partial: "amber", open: "teal", closed: "neutral", review: "red" } as const;
  return (
    <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {rows.map((r) => (
        <li key={r.orderId} className="min-w-0 rounded-xl border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <StoreTag storeId={r.storeId} />
              <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono font-semibold")}>{r.orderNumber}</Link>
              <span className="text-xs text-muted">→ {r.country}</span>
            </div>
            <Badge tone={tone[r.state]}>{r.state === "partial" ? "Partially shipped" : r.state === "complete" ? "Complete" : r.state === "review" ? "Needs review" : r.state === "closed" ? "Closed" : "Open"}</Badge>
          </div>
          <div className="tabular mt-2 text-xs text-muted">
            {r.owed} of {r.units} unit(s) owed · {r.openComponents}/{r.components} components open
          </div>
          <ul className="mt-3 flex flex-wrap gap-1">
            {r.componentList.map((c) => (
              <li key={c.sku}>
                <Badge tone={c.owed ? "amber" : "green"}><span className="font-mono">{c.sku}</span> {c.owed ? `×${c.owed} owed` : "✓"}</Badge>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-line-2 pt-3 text-xs">
            <DueBadge dueBy={r.dueBy} now={now} />
            <span className="text-muted">{r.owner ?? "Unassigned"}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}
