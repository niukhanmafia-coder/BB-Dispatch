import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { Card, Forbidden, PageHeader, Time } from "@/components/ui";
import { FunnelGamePanel } from "@/components/funnel/funnel-game";
import { FunnelView } from "@/components/funnel/funnel-view";
import { funnelGame, type FunnelStageInput } from "@/domain/funnel";
import { currentStore } from "@/lib/view";
import { requestNow } from "@/services/board";
import { funnelSummary } from "@/services/kanban";
import { stageLabelFor } from "@/components/board/stage-style";

export const metadata = { title: "Funnel" };
// Same read path as the board (every open order of the window plus closed ones).
export const maxDuration = 60;

/** "2026-10-17" → "17 Oct 2026" */
function dayText(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/**
 * The 3D funnel (docs/PIVOT.md): every board card of the operations window by stage, how many
 * are stuck, and the team's score. Same numbers as the board (funnelSummary). Only plain
 * numbers and stage labels go to the browser: no order or customer data.
 */
export default async function FunnelPage() {
  const { user, actor } = await requireActor();
  if (!can(user.role, "queue.view")) return <Forbidden what="see the funnel" />;
  const store = await currentStore();
  const now = requestNow();
  const summary = await funnelSummary(getDb(), actor, { store, now });
  // Logistics (no openclaw.view) never sees ALEX named.
  const alex = can(user.role, "openclaw.view");
  const stages: FunnelStageInput[] = summary.stages.map((s) => ({ stage: s.stage, label: stageLabelFor(s.stage, s.label, alex), tone: s.tone, total: s.total, stuck: s.stuck, oldestStuckHours: s.oldestStuckHours }));
  const game = funnelGame(stages);

  return (
    <>
      <PageHeader
        title="Funnel"
        subtitle={
          <>
            Every order{alex ? " and task card" : ""} of the last {summary.window.days} days (since {dayText(summary.window.startDate)}), by stage. The goal: keep it at zero stuck. Click a stage to see its
            cards on the board.
          </>
        }
      />
      <div className="space-y-5">
        <FunnelGamePanel game={game} stages={stages} />
        <Card
          title="Where the cards are"
          actions={
            <span className="text-xs text-muted">
              {summary.totals.cards} {summary.totals.cards === 1 ? "card" : "cards"} · updated <Time d={now} withDate={false} />
            </span>
          }
        >
          <FunnelView stages={stages} />
          {summary.capped && <p className="mt-3 text-xs text-muted">Only the most recent finished orders are counted here, the same as on the board.</p>}
        </Card>
      </div>
    </>
  );
}
