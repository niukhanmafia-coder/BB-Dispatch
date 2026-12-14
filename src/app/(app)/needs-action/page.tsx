import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { needsActionCount, orderBoard, requestNow } from "@/services/board";
import Link from "next/link";
import { PageHeader, cx } from "@/components/ui";
import { AlexPill } from "@/components/orders/alex-status";
import { BoardBanners } from "@/components/orders/board-banners";
import { OrdersFilters, StoreSwitch } from "@/components/orders/orders-filters";
import { OrdersTable, Pagination } from "@/components/orders/orders-table";
import { boardHref, readParams, toFilters } from "@/components/orders/params";
import { OpenClawProvider, SendPendingButton } from "@/components/orders/send-to-openclaw";
import { opsWindowText } from "@/domain/window";

export const metadata = { title: "Needs action" };
export const maxDuration = 60;

export default async function NeedsActionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const p = readParams(sp);
  const { user, actor } = await requireActor();
  const store = await currentStore(p.store);
  const db = getDb();
  const now = requestNow();
  const filters = toFilters(p, store, { needsAction: true, from: undefined, to: undefined });
  const canSend = can(user.role, "openclaw.send");
  const canView = can(user.role, "openclaw.view");
  const canTrack = can(user.role, "tracking.update");
  // Same cached open-order pass as the sidebar badge, so the heading always equals the badge.
  const [board, total] = await Promise.all([orderBoard(db, actor, filters, now), needsActionCount(db, actor, store, now)]);
  const href = (over: Parameters<typeof boardHref>[2]) => boardHref("/needs-action", p, over);
  const late = board.lateCount;
  const problems = board.stageCounts.problem.all;
  const fresh = board.stageCounts.new.all;
  const notSent = board.newAlex.notSent;

  const body = (
    <>
      <PageHeader
        title={total === 0 ? "Needs action – nothing right now" : `${total} order${total === 1 ? "" : "s"} need${total === 1 ? "s" : ""} action`}
        subtitle={`${canView ? "Orders nobody has processed or sent to ALEX yet, orders with a problem, and orders running late." : "New orders with no AWB yet, orders with a problem, and orders running late."} Oldest first. Orders from the ${opsWindowText()} only.`}
        actions={
          canView ? (
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <AlexPill mode={board.openclaw.mode} reason={canSend ? board.openclaw.reason : undefined} />
              {canSend && <SendPendingButton />}
              {!canSend && <p className="max-w-[20rem] text-xs text-muted sm:text-right">Only the Operations Specialist (or the Admin / Owner) can send orders to ALEX.</p>}
            </div>
          ) : undefined
        }
      />
      <div className="space-y-4">
        <BoardBanners banners={board.banners} capped={board.capped} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <nav className="flex flex-wrap gap-2 text-sm" aria-label="Quick filters">
            {[
              { k: "late", n: late, text: "late", on: p.late === "1", to: { late: p.late === "1" ? undefined : "1", stage: undefined }, red: true },
              { k: "problem", n: problems, text: "with a problem", on: p.stage === "problem", to: { stage: p.stage === "problem" ? undefined : "problem", late: undefined } },
              { k: "new", n: fresh, text: "not processed yet", on: p.stage === "new" && !p.alex, to: { stage: p.stage === "new" && !p.alex ? undefined : "new", late: undefined, alex: undefined } },
              ...(canView ? [{ k: "none", n: notSent, text: "not sent to ALEX yet", on: p.alex === "none", to: { alex: p.alex === "none" ? undefined : "none", stage: p.alex === "none" ? undefined : "new", late: undefined } }] : []),
            ].map((c) => (
              <Link key={c.k} href={href(c.to)} aria-current={c.on ? "true" : undefined} className={cx("rounded-lg border bg-surface px-3 py-1.5 hover:border-zinc-300", c.on ? "border-accent ring-2 ring-accent/25" : c.red ? "border-red-200" : "border-line")}>
                <span className={cx("tabular font-semibold", c.red ? "text-[#a1231f]" : "text-ink")}>{c.n}</span> <span className="text-ink-3">{c.text}</span>
              </Link>
            ))}
          </nav>
          <StoreSwitch store={store} storeIds={user.storeIds} />
        </div>
        <p className="text-xs text-muted">An order can be both late and not processed, so these numbers can add up to more than {total}. Each row says what to do next and who does it.</p>
        <OrdersFilters base="/needs-action" p={p} defaults={{ from: "", to: "" }} dates={false} alex={canView} />
        {canSend && <p className="text-xs text-muted">“Send New orders to ALEX” sends the New orders in this list that ALEX does not have yet (or only the ones you tick). Problems and late pickups need a person – see “what to do” on each row.</p>}
        <OrdersTable rows={board.rows} now={now} canSend={canSend} canView={canView} canTrack={canTrack} variant="needs" empty="Nothing needs action right now." caption="Orders that need action" />
        {board.total > 0 && <Pagination total={board.total} page={board.page} pageSize={board.pageSize} hrefFor={(n) => href({ page: String(n) })} />}
      </div>
    </>
  );
  if (!canSend) return body;
  return (
    <OpenClawProvider canSend={canSend} filters={{ store, q: filters.q, needsAction: true, withOpenClaw: filters.withOpenClaw, alexState: filters.alexState }} scopeNote={`Every New order from the ${opsWindowText()} that ALEX does not have yet, oldest first.`}>
      {body}
    </OpenClawProvider>
  );
}
