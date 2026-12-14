import Link from "next/link";
import { listStores } from "@/services/stores";
import { CircleCheck, PauseCircle } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { actionCards, orderBoard, requestNow } from "@/services/board";
import { listOpenClawRequests } from "@/services/openclaw";
import { STAGE_META } from "@/domain/order-stage";
import { Card, PageHeader, cx, link } from "@/components/ui";
import { AlexPill, AllRequestsLink } from "@/components/orders/alex-status";
import { BoardBanners, FreshnessLine } from "@/components/orders/board-banners";
import { NeedsActionList } from "@/components/orders/needs-action-list";
import { OrdersFilters, StoreSwitch } from "@/components/orders/orders-filters";
import { OrdersTable, Pagination } from "@/components/orders/orders-table";
import { boardHref, readParams, toFilters } from "@/components/orders/params";
import { RecentRequests } from "@/components/orders/recent-requests";
import { OpenClawProvider, SendPendingButton } from "@/components/orders/send-to-openclaw";
import { StageLegend } from "@/components/orders/stage-legend";
import { StageTiles } from "@/components/orders/stage-tiles";
import { STAGE_ICONS, TONE_SOFT } from "@/components/orders/stage-badge";
import { opsWindowNote, opsWindowText } from "@/domain/window";

export const metadata = { title: "Orders" };
/** "Send to ALEX" runs as a server action on this route (one notify attempt, 20 s timeout). */
export const maxDuration = 60;

const niceDate = (d: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One of the three big "what do we need to do" cards (§K). */
function ActionCard({
  title,
  n,
  explain,
  href,
  icon,
  tone,
  lines,
}: {
  title: string;
  n: number;
  explain: string;
  href: string;
  icon: keyof typeof STAGE_ICONS;
  tone: keyof typeof TONE_SOFT;
  lines: React.ReactNode[];
}) {
  const Icon = STAGE_ICONS[icon];
  return (
    <div className="flex min-w-0 flex-col rounded-2xl border border-line bg-surface p-4 sm:p-5">
      <Link href={href} className="group block min-w-0 rounded-lg" aria-label={`${title}: ${n} orders. ${explain} Show these orders`}>
        <span className="flex items-center gap-2">
          <span aria-hidden="true" className={cx("inline-flex size-8 shrink-0 items-center justify-center rounded-lg", TONE_SOFT[tone])}>
            <Icon className="size-[18px]" strokeWidth={2} />
          </span>
          <span className="text-[15px] font-semibold text-ink group-hover:underline">{title}</span>
        </span>
        <span className="tabular mt-3 block font-display text-[48px] font-medium leading-none text-ink">{n}</span>
        <span className="mt-2 block text-[13px] leading-snug text-ink-3">{explain}</span>
      </Link>
      {lines.filter(Boolean).length > 0 && <div className="mt-2.5 space-y-0.5 border-t border-line-2 pt-2.5 text-[13px]">{lines.filter(Boolean)}</div>}
    </div>
  );
}

export default async function OrdersHome({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const p = readParams(sp);
  const { user, actor } = await requireActor();
  const store = await currentStore(p.store);
  const db = getDb();
  const now = requestNow();
  const filters = toFilters(p, store);
  const canSend = can(user.role, "openclaw.send");
  const canView = can(user.role, "openclaw.view");
  const canTrack = can(user.role, "tracking.update");
  // Open orders are derived once per request (shared with the sidebar badge and this list).
  const [board, needs, recent, storeMeta] = await Promise.all([
    orderBoard(db, actor, filters, now),
    orderBoard(db, actor, { store, needsAction: true, pageSize: 8 }, now),
    canView ? listOpenClawRequests(db, actor, { pageSize: 5 }) : Promise.resolve(null),
    listStores(db),
  ]);
  // "ME (UAE)" / "KSA (Saudi)" from the stores table.
  const storeTitle = (id: string | undefined) => {
    const m = storeMeta.find((x) => x.id === id);
    return m ? (m.countryLabel ? `${m.code} (${m.countryLabel})` : m.code) : (id ?? "").toUpperCase();
  };
  const href = (over: Parameters<typeof boardHref>[2]) => boardHref("/", p, over);
  const range = board.range;
  const active = filters.stage ?? "all";
  const cards = actionCards(board);
  const filtered = !!(p.q || (canView && p.alex) || p.late);
  const sendFilters = { store, q: filters.q, from: filters.from, to: filters.to, withOpenClaw: filters.withOpenClaw, alexState: filters.alexState };
  const showSplit = store === "all" && user.storeIds.length > 1;
  const red = "font-semibold text-[#a1231f]";

  const body = (
    <>
      <PageHeader
        title="Orders"
        subtitle={user.storeIds.length > 1 ? `Every ${user.storeIds.map((x) => x.toUpperCase()).join(" and ")} order and where it is right now.` : `Every ${storeTitle(user.storeIds[0])} order and where it is right now.`}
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

      <div className="space-y-5">
        <BoardBanners banners={board.banners} capped={board.capped} />

        {/* 1. One status sentence */}
        <section aria-labelledby="status-h" className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {needs.total > 0 ? (
              <h2 id="status-h" className="font-display text-[30px] font-medium leading-tight tracking-tight text-[#a1231f] sm:text-[34px]">
                {plural(needs.total, "order")} need{needs.total === 1 ? "s" : ""} attention
              </h2>
            ) : (
              <h2 id="status-h" className="inline-flex items-center gap-2 font-display text-[30px] font-medium leading-tight tracking-tight text-[#17663a] sm:text-[34px]">
                All clear – every order is moving <CircleCheck aria-hidden="true" className="size-7" />
              </h2>
            )}
            <StoreSwitch store={store} storeIds={user.storeIds} />
          </div>
          <FreshnessLine items={board.banners.freshness} now={now} />
        </section>

        {/* 2. Exactly three action cards */}
        <section aria-label="What needs doing" className="space-y-2">
          {filtered && <p className="text-xs text-muted">These numbers follow your filters below. <Link href={store === "all" ? "/" : `/?store=${store}`} className={link}>Show all orders</Link></p>}
          <div className="grid gap-3 sm:grid-cols-3">
            <ActionCard
              title="Not processed"
              n={cards.notProcessed.n}
              explain={canView ? "Paid orders with no AWB yet. Send them to ALEX or create the AWB." : "Paid orders with no AWB yet. Add the AWB on the order once it exists."}
              href={href({ stage: "new", alex: undefined, late: undefined })}
              icon="Inbox"
              tone="amber"
              lines={[
                cards.notProcessed.late > 0 && (
                  <Link key="l" href={href({ stage: "new", late: "1", alex: undefined })} className={cx("block hover:underline", red)}>
                    {cards.notProcessed.late} late
                  </Link>
                ),
                canView && cards.notProcessed.n > 0 && (
                  <span key="a" className="tabular flex flex-wrap gap-x-1 text-ink-3">
                    <Link href={href({ stage: "new", alex: "with", late: undefined })} className="hover:underline">
                      {cards.notProcessed.withAlex} with ALEX
                    </Link>
                    ·
                    <Link href={href({ stage: "new", alex: "none", late: undefined })} className={cx("hover:underline", cards.notProcessed.notSent > 0 && "font-semibold text-[#8a5300]")}>
                      {cards.notProcessed.notSent} not sent yet
                    </Link>
                  </span>
                ),
              ]}
            />
            <ActionCard
              title="Waiting for pickup"
              n={cards.waitingPickup.n}
              explain="Label made but the carrier hasn't collected it."
              href={href({ stage: "awb_created", alex: undefined, late: undefined })}
              icon="Tag"
              tone="violet"
              lines={[
                cards.waitingPickup.late > 0 && (
                  <Link key="l" href={href({ stage: "awb_created", late: "1", alex: undefined })} className={cx("block hover:underline", red)}>
                    {cards.waitingPickup.late} late – pickup missed
                  </Link>
                ),
              ]}
            />
            <ActionCard
              title="Not delivered yet"
              n={cards.notDelivered.n}
              explain="Shipped but not delivered. Check tracking."
              href={href({ stage: "not_delivered", alex: undefined, late: undefined })}
              icon="Truck"
              tone="blue"
              lines={[
                cards.notDelivered.problem > 0 && (
                  <Link key="p" href={href({ stage: "problem", alex: undefined, late: undefined })} className={cx("block hover:underline", red)}>
                    {cards.notDelivered.problem} with a problem
                  </Link>
                ),
                cards.notDelivered.late > 0 && (
                  <span key="l" className="block text-ink-3">
                    {cards.notDelivered.late} late (slow delivery or a problem)
                  </span>
                ),
              ]}
            />
          </div>
          <p className="flex items-start gap-1.5 text-[13px] text-ink-3">
            <PauseCircle aria-hidden="true" className="mt-[2px] size-4 shrink-0 text-subtle" />
            <span className="min-w-0">
              <Link href={href({ stage: "waiting", alex: undefined, late: undefined })} className="hover:underline">
                {plural(cards.waiting, "order")} on hold / pre-order / out of stock – not counted as late
              </Link>
              <span className="text-subtle"> · {plural(cards.openTotal, "open order")} in total ({opsWindowText()})</span>
            </span>
          </p>
        </section>

        {/* 3. Do this now */}
        <Card
          title={
            <span className="inline-flex items-center gap-2">
              Do this now
              {needs.total > 0 && <span className="tabular rounded-full bg-[#fdecec] px-2 text-xs font-semibold leading-5 text-[#a1231f]">{needs.total}</span>}
            </span>
          }
          actions={
            needs.total > needs.rows.length ? (
              <Link href="/needs-action" className="text-sm font-medium text-link hover:underline">
                See all {needs.total} →
              </Link>
            ) : undefined
          }
          flush
        >
          <p className="border-b border-line-2 px-5 py-2 text-xs text-muted">{canView ? "Late orders first, then problems, then orders nobody has sent to ALEX or processed yet. Oldest first." : "Late orders first, then problems, then New orders with no AWB yet. Oldest first."}</p>
          <NeedsActionList rows={needs.rows} now={now} canSend={canSend} canView={canView} canTrack={canTrack} />
        </Card>

        {/* 4. Secondary: every stage and the full list */}
        <section aria-labelledby="stages-h" className="space-y-3 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="stages-h" className="text-[15px] font-semibold text-ink">
              Every stage {active !== "all" && <span className="font-normal text-muted">· showing {active === "open" ? "all open" : active === "not_delivered" ? "not delivered yet" : STAGE_META[active].label}</span>}
            </h2>
          </div>
          <StageLegend />
          <StageTiles counts={board.stageCounts} active={active} showSplit={showSplit} storeIds={user.storeIds} hrefFor={(st) => href({ stage: st })} newAlex={canView ? board.newAlex : undefined} alexHref={canView ? (a) => href({ stage: "new", alex: a }) : undefined} />
          <p className="text-xs text-muted">
            {opsWindowNote()}{" "}
            {range ? (
              <>
                Open orders: all of them. Delivered and cancelled: {niceDate(range.from)} – {niceDate(range.to)}.{" "}
                {range.clamped && <>The start date was moved to {niceDate(board.window.startDate)} because older orders are not shown. </>}
              </>
            ) : (
              <>Search results are from the {opsWindowText()} too. </>
            )}
            <Link href={href({ stage: "cancelled" })} className={link}>
              {board.stageCounts.cancelled.all} cancelled
            </Link>
          </p>
        </section>

        <section aria-labelledby="all-h" className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <h2 id="all-h" className="text-[15px] font-semibold text-ink">
              All orders <span className="tabular font-normal text-muted">· {board.total}</span>
            </h2>
            {canSend && <p className="text-xs text-muted">Tick New orders to send only those to ALEX, or use “Send New orders to ALEX” for all of them.</p>}
          </div>
          <OrdersFilters base="/" p={p} defaults={range ?? { from: "", to: "" }} minDate={board.window.startDate} alex={canView} />
          <OrdersTable rows={board.rows} now={now} canSend={canSend} canView={canView} canTrack={canTrack} empty="No orders match these filters." caption="Orders" />
          {board.total > 0 && <Pagination total={board.total} page={board.page} pageSize={board.pageSize} hrefFor={(n) => href({ page: String(n) })} />}
        </section>

        {recent && (
          <Card title="Recent requests to ALEX" actions={<AllRequestsLink />} flush>
            <RecentRequests requests={recent.requests} storeIds={user.storeIds} />
          </Card>
        )}
      </div>
    </>
  );
  // Send to ALEX (selection, dialog) exists only for roles that may send.
  if (!canSend) return body;
  return (
    <OpenClawProvider canSend={canSend} filters={sendFilters} scopeNote={`Every New order from the ${opsWindowText()} that matches your filters and that ALEX does not have yet, oldest first.`}>
      {body}
    </OpenClawProvider>
  );
}
