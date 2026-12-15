import Link from "next/link";
import { cx } from "@/components/ui";
import { ageWords, boardHref, FLOW_STAGES, FUNNEL_LEVELS, STUCK_POINTS, stuckToneOf, type FunnelGame, type FunnelStageInput } from "@/domain/funnel";

/*
 * The funnel's game panel: the big "Stuck in the funnel" counter against the goal of zero,
 * the score and level, and one chip per stage that has stuck cards (each opens that column of
 * the board, filtered to stuck cards). Server-safe: no hooks.
 */

const CHIP = {
  red: "border-[#f5c6c4] bg-[#fdecec] text-[#a1231f] hover:border-[#e79a97]",
  amber: "border-[#f1d58c] bg-[#fdf3dc] text-[#8a5300] hover:border-[#e0b85a]",
};

function points(p: number) {
  return p === 1 ? "1 point" : `${p} points`;
}

export function FunnelGamePanel({ game, stages }: { game: FunnelGame; stages: FunnelStageInput[] }) {
  const ordered = [...FLOW_STAGES, "exception" as const].map((st) => stages.find((s) => s.stage === st)).filter((s): s is FunnelStageInput => !!s);
  const stuckStages = ordered.filter((s) => s.stuck > 0);
  const labelOf = (st: FunnelStageInput["stage"]) => stages.find((s) => s.stage === st)?.label ?? st;
  const scoreTone = game.clear ? "bg-emerald-400" : game.score >= 70 ? "bg-[#8b83f6]" : game.score >= 40 ? "bg-amber-400" : "bg-red-500";
  return (
    <section aria-labelledby="funnel-game-title" className="overflow-hidden rounded-xl border border-line bg-surface">
      <h2 id="funnel-game-title" className="sr-only">
        Stuck cards and score
      </h2>
      {/* The scoreboard: same dark band as the board's score strip. */}
      <div className="relative flex flex-wrap items-start gap-x-10 gap-y-5 overflow-hidden bg-ink p-5 text-white">
        <div aria-hidden="true" className="pointer-events-none absolute -right-20 -top-28 size-72 rounded-full bg-[radial-gradient(circle,rgba(124,116,242,0.45),transparent_65%)]" />
        <div className="relative min-w-0">
          <div className="text-[13px] font-medium text-white/70">Stuck in the funnel</div>
          <div className={cx("tabular mt-1 font-display text-[64px] font-medium leading-none", game.clear ? "text-emerald-300" : "text-[#ff8a80]")}>{game.stuck}</div>
          <div className="mt-2 text-sm text-white/85">
            Goal: <span className="font-semibold">0 stuck</span>
            {game.waitingOnStock > 0 && (
              <span className="text-white/65">
                {" "}
                · {game.waitingOnStock} {game.waitingOnStock === 1 ? "is a pre-order" : "are pre-orders"} waiting on stock
              </span>
            )}
          </div>
        </div>

        <div className="relative min-w-[220px] flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <div className="text-[13px] font-medium text-white/70">Team score</div>
            <div className="text-sm font-semibold text-white">
              Level {game.level.n} · {game.level.name}
            </div>
          </div>
          <div className="tabular mt-1 font-display text-[40px] font-medium leading-none">
            {game.score}
            <span className="text-[20px] text-white/50"> / 100</span>
          </div>
          {/* One segment per level step of 20 points. */}
          <div aria-hidden="true" className="mt-3 grid h-2.5 grid-cols-5 gap-1">
            {[0, 1, 2, 3, 4].map((i) => (
              <span key={i} className="overflow-hidden rounded-full bg-white/12">
                <span className={cx("block h-full rounded-full", scoreTone)} style={{ width: `${Math.max(0, Math.min(1, (game.score - i * 20) / 20)) * 100}%` }} />
              </span>
            ))}
          </div>
          <p className="mt-2 text-sm text-white/80">
            {game.clear
              ? "Clear funnel! Nothing is stuck. Keep it at zero."
              : game.next && game.cardsToNext
                ? `Clear ${game.cardsToNext} stuck ${game.cardsToNext === 1 ? "card" : "cards"} to reach Level ${game.next.n} · ${game.next.name}.`
                : "Clear the stuck cards to reach the next level."}
          </p>
        </div>
      </div>

      <div className="px-5 pt-4">
        <h3 className="text-[13px] font-medium text-muted">Stuck by stage</h3>
        {stuckStages.length === 0 ? (
          <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-[#e6f6ec] px-3 py-1 text-sm font-medium text-[#17663a]">
            <span aria-hidden="true">✓</span> No stuck cards in any stage
          </p>
        ) : (
          <ul className="mt-2 flex flex-wrap gap-2">
            {stuckStages.map((s) => {
              const oldest = ageWords(s.oldestStuckHours);
              return (
                <li key={s.stage}>
                  <Link
                    href={boardHref(s.stage, s.stuck)}
                    className={cx("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40", CHIP[stuckToneOf(s.stage)])}
                  >
                    <span aria-hidden="true" className={cx("size-2 rounded-full", stuckToneOf(s.stage) === "amber" ? "bg-amber-500" : "bg-red-600")} />
                    {s.label}
                    <span className="tabular font-semibold">{s.stuck} stuck</span>
                    {oldest && <span className="tabular text-xs font-normal opacity-80">· oldest {oldest}</span>}
                    <span className="sr-only">. Open these cards on the board</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <details className="px-5 pb-5 pt-4 text-sm">
        <summary className="cursor-pointer font-medium text-link hover:underline">How the score works</summary>
        <div className="mt-2 space-y-2 text-ink-3">
          <p>The score starts at 100. Each stuck card takes points off, until the card moves on:</p>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>Exception: {points(STUCK_POINTS.exception)}</li>
            <li>
              {labelOf("new")}, {labelOf("ready")}, {labelOf("sent_to_alex")}, {labelOf("awb_created")}: {points(STUCK_POINTS.ready)}
            </li>
            <li>Picked up, In transit: {points(STUCK_POINTS.in_transit)}</li>
            <li>Pre-order hold: half a point (it clears when the stock arrives)</li>
          </ul>
          <p>
            Levels:{" "}
            {FUNNEL_LEVELS.slice()
              .reverse()
              .map((l) => `${l.n} ${l.name} (${l.n === 5 ? "nothing stuck" : `${l.min}+`})`)
              .join(" · ")}
            .
          </p>
        </div>
      </details>
    </section>
  );
}
