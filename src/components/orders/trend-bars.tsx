import { cx } from "@/components/ui";
import { TONE_DOT } from "./stage-badge";

type Day = { day: string; received: number; processed: number; shipped: number; delivered: number };
const SERIES = [
  { k: "received", label: "Received", tone: "amber" },
  { k: "processed", label: "Processed (AWB)", tone: "violet" },
  { k: "shipped", label: "Picked up", tone: "blue" },
  { k: "delivered", label: "Delivered", tone: "green" },
] as const;

const dayLabel = (d: string) => {
  const dt = new Date(`${d}T12:00:00Z`);
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(dt);
};

/** Daily bars (CSS only): received / processed / picked up / delivered, numbers always visible. */
export function TrendBars({ days }: { days: Day[] }) {
  const max = Math.max(1, ...days.flatMap((d) => [d.received, d.processed, d.shipped, d.delivered]));
  return (
    <div>
      <ul className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3" aria-label="Legend">
        {SERIES.map((s) => (
          <li key={s.k} className="flex items-center gap-1.5">
            <span aria-hidden="true" className={cx("size-2.5 rounded-sm", TONE_DOT[s.tone])} />
            {s.label}
          </li>
        ))}
      </ul>
      <ol className="space-y-3">
        {days.map((d) => (
          <li key={d.day} className="grid grid-cols-[5.5rem_1fr] items-start gap-3" aria-label={`${dayLabel(d.day)}: ${d.received} received, ${d.processed} processed, ${d.shipped} picked up, ${d.delivered} delivered`}>
            <span className="tabular pt-0.5 text-xs text-muted">{dayLabel(d.day)}</span>
            <div className="min-w-0 space-y-[3px]" aria-hidden="true">
              {SERIES.map((s) => {
                const v = d[s.k];
                return (
                  <div key={s.k} className="flex items-center gap-1.5">
                    <span className={cx("h-[7px] rounded-sm", TONE_DOT[s.tone], v === 0 && "opacity-0")} style={{ width: `${(v / max) * 85}%`, minWidth: v ? 3 : 0 }} />
                    <span className="tabular text-[10.5px] leading-none text-ink-3">{v}</span>
                  </div>
                );
              })}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
