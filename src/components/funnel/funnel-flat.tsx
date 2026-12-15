import Link from "next/link";
import { STAGE_HEX } from "@/components/board/stage-style";
import { barWidthPct, boardHref, FLOW_STAGES, STUCK_HEX, stageSentence, stuckToneOf, TONE_HEX, type FunnelStageInput } from "@/domain/funnel";

/*
 * Flat funnel: the same numbers as the 3D funnel as centred bars, top (New) to bottom
 * (Delivered), with Exception apart. Shown when 3D is off (no WebGL, reduced motion, or the
 * person chose it) and before the page's scripts run. Server-safe: no hooks.
 */

function Row({ s, max }: { s: FunnelStageInput; max: number }) {
  const width = barWidthPct(s.total, max);
  const stuckPct = s.total > 0 ? Math.min(100, (s.stuck / s.total) * 100) : 0;
  const stuckHex = STUCK_HEX[stuckToneOf(s.stage)];
  return (
    <li>
      <Link
        href={boardHref(s.stage, s.stuck)}
        className="grid grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-pane focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:grid-cols-[11rem_minmax(0,1fr)_9rem]"
      >
        <span className="truncate text-sm font-medium text-ink">{s.label}</span>
        <span aria-hidden="true" className="flex h-7 justify-center">
          {width > 0 ? (
            <span className="relative flex h-full overflow-hidden rounded-md" style={{ width: `${width}%`, backgroundColor: `${STAGE_HEX[s.stage] ?? TONE_HEX[s.tone]}33`, boxShadow: `inset 0 0 0 1px ${STAGE_HEX[s.stage] ?? TONE_HEX[s.tone]}66` }}>
              {s.stuck > 0 && <span className="h-full" style={{ width: `${Math.max(stuckPct, 3)}%`, backgroundColor: stuckHex }} />}
            </span>
          ) : (
            <span className="h-full w-px bg-line" />
          )}
        </span>
        <span className="tabular text-right text-sm">
          <span className="font-semibold text-ink">{s.total}</span>
          {s.stuck > 0 ? <span className={stuckToneOf(s.stage) === "amber" ? "text-[#8a5300]" : "text-[#a1231f]"}> · {s.stuck} stuck</span> : <span className="text-subtle"> · 0 stuck</span>}
        </span>
        <span className="sr-only">{stageSentence(s)} Open on the board.</span>
      </Link>
    </li>
  );
}

export function FunnelFlat({ stages }: { stages: FunnelStageInput[] }) {
  const flow = FLOW_STAGES.map((st) => stages.find((s) => s.stage === st)).filter((s): s is FunnelStageInput => !!s);
  const exception = stages.find((s) => s.stage === "exception");
  const max = Math.max(0, ...stages.map((s) => s.total));
  return (
    <div>
      <ol aria-label="Funnel by stage, top to bottom" className="space-y-0.5">
        {flow.map((s) => (
          <Row key={s.stage} s={s} max={max} />
        ))}
      </ol>
      {exception && (
        <div className="mt-3 border-t border-line-2 pt-3">
          <div className="px-2 pb-1 text-xs font-medium text-muted">Outside the flow</div>
          <ol aria-label="Outside the flow" className="space-y-0.5">
            <Row s={exception} max={max} />
          </ol>
        </div>
      )}
    </div>
  );
}
