import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import * as s from "@/db/schema";
import { formatInZone } from "@/domain/time";
import { currentStore } from "@/lib/view";
import { boardBanners, requestNow } from "@/services/board";
import { storeScope } from "@/services/queries";
import { documentsOf } from "@/services/documents";
import { loadKanban } from "@/services/kanban";
import { listStores, storeLabel } from "@/services/stores";
import { Empty, Forbidden, PageHeader } from "@/components/ui";
import { OpenClawProvider } from "@/components/orders/send-to-openclaw";
import { BoardBanners, FreshnessLine } from "@/components/orders/board-banners";
import { AutoRefresh } from "@/components/board/auto-refresh";
import { BoardColumns, BoardFilters, ScoreStrip, type CardDoc } from "@/components/board/board";
import { boardForRole, filterBoard, readBoardParams, scoreStrip } from "@/components/board/board-view";
import { funnelGame } from "@/domain/funnel";
import { NewTaskButton, type NewTaskStore } from "@/components/board/new-task";
import { TaskPanelProvider } from "@/components/board/task-panel";

export const metadata = { title: "Board" };
/** "Send to ALEX" and the task card actions run as server actions on this route. */
export const maxDuration = 60;

/** The loader returns every card of the window; the page decides what is rendered. */
const ALL_CARDS = 1_000_000;

/**
 * The operations board (docs/PIVOT.md "Kanban stages"): every open order and task card of the
 * operations window by stage, with stuck cards first. Cards move when Shopify, a carrier, ALEX
 * or the team records something; nothing is dragged. Refreshes itself every 30 seconds.
 */
export default async function BoardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { user, actor } = await requireActor();
  if (!can(user.role, "queue.view")) return <Forbidden what="see the board" />;
  const sp = await searchParams;
  const db = getDb();
  const now = requestNow();
  const params = readBoardParams(sp, actor.storeIds, await currentStore(null, actor.storeIds));
  const canSend = can(user.role, "openclaw.send");
  const canView = can(user.role, "openclaw.view");

  const [loaded, banners, storeRows, accounts] = await Promise.all([
    loadKanban(db, actor, { store: params.store, now, cardLimit: ALL_CARDS }),
    boardBanners(db, storeScope(actor, params.store), now),
    listStores(db),
    canSend ? db.select({ carrier: s.carrierAccounts.carrier, storeIds: s.carrierAccounts.storeIds }).from(s.carrierAccounts) : Promise.resolve([]),
  ]);
  // Logistics (no openclaw.view) never sees ALEX named: "Sent to ALEX" reads "AWB requested".
  const board = boardForRole(loaded, canView);
  const view = filterBoard(board, params);
  const score = scoreStrip(board, now);
  const game = funnelGame(board.columns);
  const myStores = storeRows.filter((x) => actor.storeIds.includes(x.id)).map((x) => ({ id: x.id, label: storeLabel(x) }));

  // Download links on the task cards (openclaw.view only; the cards are already store-scoped).
  const taskIds = board.tasksVisible ? view.columns.flatMap((c) => c.shown.filter((x) => x.type === "task").map((x) => x.id)) : [];
  const docs = new Map<string, CardDoc[]>();
  if (canView && taskIds.length) {
    for (const d of await documentsOf(db, "task", taskIds)) docs.set(d.ownerId, [...(docs.get(d.ownerId) ?? []), { id: d.id, filename: d.filename, url: d.url }]);
  }

  const newTaskStores: NewTaskStore[] = canSend
    ? myStores.map((x) => ({ id: x.id, label: x.label, carriers: (["smsa", "geohaul"] as const).filter((c) => accounts.some((a) => a.carrier === c && a.storeIds.includes(x.id))) }))
    : [];

  return (
    <OpenClawProvider canSend={canSend} filters={{ store: params.store }}>
      <TaskPanelProvider>
        <PageHeader
          title="Board"
          subtitle={
            <div className="flex flex-col gap-1">
              <span>
                Every order {board.tasksVisible ? "and task card " : ""}from the last {board.window.days} days, by stage. Cards move on their own when Shopify, the carrier{canView ? ", ALEX" : ""} or the team records something. Stuck cards come first in each column.
              </span>
              <AutoRefresh updatedAt={formatInZone(now, "Asia/Dubai", { withDate: false })} />
            </div>
          }
          actions={canSend ? <NewTaskButton stores={newTaskStores} defaultStore={params.store === "all" ? null : params.store} /> : undefined}
        />
        <div className="space-y-4">
          <BoardBanners banners={banners} />
          <ScoreStrip score={score} game={game} params={params} windowDays={board.window.days} />
          <BoardFilters params={params} stores={myStores} filtered={view.filtered} tasks={board.tasksVisible} alex={canView} />
          {view.filtered && (
            <p role="status" className="text-sm text-ink-3">
              {view.matching === 0 ? "No cards match these filters." : `${view.matching} card${view.matching === 1 ? "" : "s"} match${view.matching === 1 ? "es" : ""} these filters.`}
            </p>
          )}
          {board.totals.cards === 0 ? (
            <Empty>No orders on the board yet. They appear here once the stores sync from Shopify.</Empty>
          ) : (
            <BoardColumns columns={view.columns} filtered={view.filtered} canSend={canSend} docs={docs} hideAlexWords={!canView} />
          )}
          <FreshnessLine items={banners.freshness} now={now} />
          {board.capped && <p className="text-xs text-muted">Not every delivered order of the window is shown: the board loads the most recent ones. Open orders are always all shown.</p>}
        </div>
      </TaskPanelProvider>
    </OpenClawProvider>
  );
}
