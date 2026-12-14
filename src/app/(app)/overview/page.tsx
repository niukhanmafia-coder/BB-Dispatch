import Link from "next/link";
import { storeScopeText } from "@/lib/store-scope";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { overview } from "@/services/queries";
import { alexStatus } from "@/alex/alex";
import { briefAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Markdown } from "@/components/markdown";
import { Avatar, Badge, Card, FreshPill, PageHeader, StatTile, Time, btn } from "@/components/ui";
import { WASHER_BUCKET_LABEL, type WasherBucket } from "@/domain/washers";
import { formatInZone } from "@/domain/time";

export const metadata = { title: "Dispatch overview (advanced)" };

export default async function DispatchOverviewPage() {
  const { user, actor } = await requireActor();
  const store = await currentStore();
  const db = getDb();
  const o = await overview(db, actor, store);
  const c = o.counts;
  const q = (b: string) => `/queue?bucket=${b}`;
  const sub = (x: { lines: number; orders: number; units: number }) => `${x.units} units · ${x.orders} orders · ${x.lines} lines`;
  const ai = alexStatus();
  const washerOrder: WasherBucket[] = ["release_needed", "booked_no_pickup", "held", "needs_review", "handed_over"];

  return (
    <>
      <PageHeader
        title="Dispatch overview (advanced)"
        subtitle={
          <>
            What still needs to leave the warehouse, line by line · {store === "all" ? `${storeScopeText(store, user.storeIds)} combined` : `${store.toUpperCase()} only`} · as of {formatInZone(o.now)} · deadlines in Asia/Dubai time
          </>
        }
        actions={
          <Link href="/queue" className={btn.primary}>
            Open dispatch queue
          </Link>
        }
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        <StatTile label="Overdue" value={c.overdue.units} sub={sub(c.overdue)} href={q("overdue")} tone="red" />
        <StatTile label="Due today" value={c.due_today.units} sub={sub(c.due_today)} href={q("due_today")} tone="amber" />
        <StatTile label="Booked, no pickup" value={c.booked_no_pickup.units} sub={sub(c.booked_no_pickup)} href={q("booked_no_pickup")} tone="amber" hint="Label ≠ shipped" />
        <StatTile label="Ready — due later" value={c.due_later.units} sub={sub(c.due_later)} href={q("due_later")} tone="teal" />
        <StatTile label="Handed over today" value={c.handed_over_today.units} sub={`${c.handed_over_today.lines} lines with verified scan/proof`} href={q("handed_over_today")} tone="green" />
        <StatTile label="Needs review" value={c.needs_review.lines} sub={`${c.needs_review.units} units blocked by a case`} href={q("needs_review")} tone="red" />
        <StatTile label="Blocked" value={c.blocked.units} sub={sub(c.blocked)} href={q("blocked")} />
        <StatTile label="On hold" value={c.on_hold.units} sub={sub(c.on_hold)} href={q("on_hold")} tone="violet" />
        <StatTile label="Carrier exception" value={c.carrier_exception.lines} sub="After pickup — not owed" href={q("carrier_exception")} />
        <StatTile label="Preorders" value={c.preorder.units} sub="Separate queue, not in SLA" href="/preorders" tone="violet" />
      </div>

      <div className="mt-6 grid gap-4 xl:grid-cols-3">
        <div className="min-w-0 space-y-4 xl:col-span-2">
          <Card title="Today's carrier runs" actions={<Link href="/batches" className={btn.small}>Runs &amp; documents</Link>}>
            {o.runs.length === 0 ? (
              <p className="text-sm text-muted">No eligible items assigned to a run today.</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {o.runs.map((r) => (
                  <li key={`${r.account}-${r.slot}`} className="rounded-lg border border-line bg-pane p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[13px] font-semibold text-ink">{r.account}</span>
                      <Badge tone={r.slot === "carry-over" ? "red" : "teal"}>{r.slot === "carry-over" ? "Carry-over (missed run)" : `${r.slot} run`}</Badge>
                    </div>
                    <div className="tabular mt-1.5 text-sm text-muted">
                      {r.ready} unit(s) to pack · {r.booked} booked awaiting pickup
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Bottle Washer Pro recovery" actions={<Link href="/washers" className={btn.small}>Open</Link>}>
            <p className="mb-4 text-sm text-muted">
              <strong className="tabular font-semibold text-ink">{o.washers.owedUnits}</strong> washer unit(s) still owed (<span className="font-mono text-[12.5px]">BRZ0103</span> White / <span className="font-mono text-[12.5px]">BRZ0190</span> Black), from Shopify lines, bundles and verified carrier evidence — not from the ledger.
            </p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              {washerOrder.map((b) => (
                <Link key={b} href={`/washers#${b}`} className="rounded-lg border border-line bg-surface p-3 transition-colors hover:border-zinc-300 hover:bg-pane">
                  <div className="text-xs text-muted">{WASHER_BUCKET_LABEL[b]}</div>
                  <div className="tabular mt-1 font-display text-[28px] font-medium leading-none text-ink">{o.washers.buckets[b].units}</div>
                  <div className="tabular mt-1.5 text-[11px] text-muted">
                    {o.washers.buckets[b].white} W · {o.washers.buckets[b].black} B
                  </div>
                </Link>
              ))}
            </div>
          </Card>

          <Card title="Data sources" actions={<Link href="/sources" className={btn.small}>Carrier health</Link>} flush>
            <ul className="divide-y divide-line-2 text-sm">
              {o.sources.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
                  <span className="font-medium text-ink">{s.label}</span>
                  <span className="flex items-center gap-2 text-xs text-muted">
                    last good <Time d={s.lastSuccessAt} />
                    <FreshPill label={s.fresh.label} />
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>

        {/* The whole brief (heading link, AI badge, button) only for roles with the assistant; never Logistics. */}
        {can(user.role, "alex.use") && (
        <section aria-label="Alex brief" className="selected-wash min-w-0 self-start rounded-xl p-5">
          <div className="mb-4 flex items-start gap-3">
            <Avatar text="A" size={36} />
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold leading-tight text-ink">
                <Link href="/alex" className="hover:underline">
                  Alex · latest brief
                </Link>
              </h2>
              {o.brief && (
                <div className="mt-1 text-xs text-muted">
                  {o.brief.runSlot} · <Time d={o.brief.generatedAt} /> · {o.brief.mode === "ai" ? `AI (${o.brief.model})` : "deterministic"}
                </div>
              )}
              <div className="mt-2">
                <Badge tone={ai.aiEnabled ? "violet" : "neutral"}>{ai.aiEnabled ? "AI on" : "AI off — deterministic"}</Badge>
              </div>
            </div>
          </div>
          {o.brief ? (
            <Markdown text={o.brief.summary} className="quiet-scroll max-h-[560px] overflow-y-auto pr-1 text-sm leading-relaxed text-ink-3" />
          ) : (
            <p className="text-sm text-muted">No brief yet. Briefs run at 09:30 and 14:30 GST.</p>
          )}
          {can(user.role, "alex.use") && (
            <div className="mt-4 flex flex-wrap items-start gap-2 border-t border-accent-line/60 pt-4">
              <ActionForm action={briefAction} submit="Generate brief now" submitClassName={btn.primary}>
                <input type="hidden" name="store" value={store} />
              </ActionForm>
              <Link href="/alex" className={`${btn.secondary} mt-2`}>
                Ask Alex
              </Link>
            </div>
          )}
        </section>
        )}
      </div>
    </>
  );
}
