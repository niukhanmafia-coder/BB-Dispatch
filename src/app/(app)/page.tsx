import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { overview } from "@/services/queries";
import { alexStatus } from "@/alex/alex";
import { briefAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Markdown } from "@/components/markdown";
import { Badge, Card, FreshPill, PageHeader, StatTile, Time, btn } from "@/components/ui";
import { WASHER_BUCKET_LABEL, type WasherBucket } from "@/domain/washers";
import { formatInZone } from "@/domain/time";

export const metadata = { title: "Overview" };

export default async function OverviewPage() {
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
        title="What still needs to leave the warehouse"
        subtitle={
          <>
            {store === "all" ? "ME + KSA combined" : `${store.toUpperCase()} only`} · as of {formatInZone(o.now)} · deadlines in Asia/Dubai time
          </>
        }
        actions={
          <Link href="/queue" className={btn.primary}>
            Open dispatch queue
          </Link>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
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
        <div className="space-y-4 xl:col-span-2">
          <Card title="Today's carrier runs" actions={<Link href="/batches" className={btn.small}>Runs &amp; documents</Link>}>
            {o.runs.length === 0 ? (
              <p className="text-sm text-slate">No eligible items assigned to a run today.</p>
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2">
                {o.runs.map((r) => (
                  <li key={`${r.account}-${r.slot}`} className="rounded-lg border border-slate-200 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold">{r.account}</span>
                      <Badge tone={r.slot === "carry-over" ? "red" : "teal"}>{r.slot === "carry-over" ? "Carry-over (missed run)" : `${r.slot} run`}</Badge>
                    </div>
                    <div className="tabular mt-1 text-sm text-slate">
                      {r.ready} unit(s) to pack · {r.booked} booked awaiting pickup
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Bottle Washer Pro recovery" actions={<Link href="/washers" className={btn.small}>Open</Link>}>
            <p className="mb-3 text-sm text-slate">
              <strong className="text-ink">{o.washers.owedUnits}</strong> washer unit(s) still owed (BRZ0103 White / BRZ0190 Black), from Shopify lines, bundles and verified carrier evidence — not from the ledger.
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {washerOrder.map((b) => (
                <Link key={b} href={`/washers#${b}`} className="rounded-lg border border-slate-200 p-3 hover:border-teal">
                  <div className="text-xs text-slate">{WASHER_BUCKET_LABEL[b]}</div>
                  <div className="tabular text-xl font-semibold">{o.washers.buckets[b].units}</div>
                  <div className="tabular text-[11px] text-slate">
                    {o.washers.buckets[b].white} W · {o.washers.buckets[b].black} B
                  </div>
                </Link>
              ))}
            </div>
          </Card>

          <Card title="Data sources" actions={<Link href="/sources" className={btn.small}>Carrier health</Link>}>
            <ul className="divide-y divide-slate-100 text-sm">
              {o.sources.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="font-medium">{s.label}</span>
                  <span className="flex items-center gap-2 text-xs text-slate">
                    last good <Time d={s.lastSuccessAt} />
                    <FreshPill label={s.fresh.label} />
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>

        <section aria-label="Alex brief" className="min-w-0 rounded-xl bg-ink p-4 text-white shadow-sm">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              <span aria-hidden="true" className="text-teal">✦</span> Alex · latest brief
            </h2>
            <Badge tone={ai.aiEnabled ? "teal" : "neutral"}>{ai.aiEnabled ? "AI on" : "AI off — deterministic"}</Badge>
          </div>
          {o.brief ? (
            <>
              <div className="mb-2 text-xs text-mist">
                {o.brief.runSlot} · <Time d={o.brief.generatedAt} /> · {o.brief.mode === "ai" ? `AI (${o.brief.model})` : "deterministic"}
              </div>
              <Markdown text={o.brief.summary} className="max-h-[560px] overflow-y-auto pr-1 text-sm leading-relaxed text-slate-100 [&_a]:text-cyan-300" />
            </>
          ) : (
            <p className="text-sm text-mist">No brief yet. Briefs run at 09:30 and 14:30 GST.</p>
          )}
          {can(user.role, "alex.use") && (
            <div className="mt-3 flex flex-wrap gap-2 border-t border-ink-3 pt-3">
              <ActionForm action={briefAction} submit="Generate brief now" submitClassName="rounded-lg bg-teal px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-dark">
                <input type="hidden" name="store" value={store} />
              </ActionForm>
              <Link href="/alex" className="self-start rounded-lg px-3 py-1.5 text-xs font-semibold text-mist ring-1 ring-ink-3 hover:text-white">
                Ask Alex
              </Link>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
