import Link from "next/link";
import { Layers } from "lucide-react";
import { opsWindowText } from "@/domain/window";
import { OPEN_STAGES, STAGE_META, WORKING_STAGES, type OrderStage } from "@/domain/order-stage";
import type { StageCounts } from "@/services/board";
import { cx } from "@/components/ui";
import { STAGE_ICONS, TONE_DOT, TONE_SOFT } from "./stage-badge";

/**
 * Seven stage tiles plus "All open". Each is a filter link (keeps the other filters). Counts
 * come from the same derivation as the rows behind the tile. The New tile also says how many
 * of those ALEX already has, so "nobody acted" and "ALEX has it" are not confused.
 */
export function StageTiles({
  counts,
  active,
  showSplit,
  storeIds,
  hrefFor,
  newAlex,
  alexHref,
}: {
  counts: StageCounts;
  active: OrderStage | "all" | "open" | "not_delivered";
  showSplit: boolean;
  /** Stores in the split, in store order (e.g. ["me", "ksa"]). */
  storeIds: string[];
  hrefFor: (stage: OrderStage | "all" | "open") => string;
  newAlex?: { withAlex: number; notSent: number };
  alexHref?: (state: "with" | "none") => string;
}) {
  const open = OPEN_STAGES.reduce(
    (a, st) => ({ all: a.all + counts[st].all, byStore: Object.fromEntries(storeIds.map((id) => [id, (a.byStore[id] ?? 0) + (counts[st].byStore[id] ?? 0)])) }),
    { all: 0, byStore: {} as Record<string, number> },
  );
  // "ME 3 · KSA 2" (visible) and "ME 3, KSA 2" (screen readers), one entry per store in scope.
  const splitText = (c: { byStore: Record<string, number> }, sep: string) => storeIds.map((id) => `${id.toUpperCase()} ${c.byStore[id] ?? 0}`).join(sep);
  const openOn = active === "open";
  return (
    <nav aria-label="Order stages" className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {WORKING_STAGES.map((st) => {
        const m = STAGE_META[st];
        const Icon = STAGE_ICONS[m.icon];
        const c = counts[st];
        const on = active === st;
        const alexLine = st === "new" && newAlex && alexHref && c.all > 0 && (
          <span className="tabular mt-1.5 flex flex-wrap gap-x-1 text-xs text-muted">
            <Link href={alexHref("with")} className="hover:text-ink hover:underline">
              {newAlex.withAlex} with ALEX
            </Link>
            ·
            <Link href={alexHref("none")} className={cx("hover:underline", newAlex.notSent ? "font-semibold text-[#8a5300]" : "hover:text-ink")}>
              {newAlex.notSent} not sent yet
            </Link>
          </span>
        );
        const tile = (
          <Link
            key={st}
            href={on ? hrefFor("all") : hrefFor(st)}
            aria-current={on ? "true" : undefined}
            title={m.explain}
            aria-label={`${m.label}: ${c.all} orders${showSplit ? ` (${splitText(c, ", ")})` : ""}. ${on ? "Showing these – press to show all stages" : "Show these orders"}`}
            className={cx(
              "group flex min-w-0 flex-col rounded-xl border bg-surface p-3.5 transition-colors hover:border-zinc-300",
              on ? "border-accent ring-2 ring-accent/25" : "border-line",
            )}
          >
            <span className="flex min-w-0 items-start gap-2">
              <span aria-hidden="true" className={cx("inline-flex size-7 shrink-0 items-center justify-center rounded-lg", TONE_SOFT[m.tone])}>
                <Icon className="size-4" strokeWidth={2} />
              </span>
              <span className="min-w-0 text-[13px] font-medium leading-tight text-ink-3">{m.label}</span>
            </span>
            <span className="mt-auto flex items-end justify-between gap-2 pt-3">
              <span className="tabular font-display text-[40px] font-medium leading-none text-ink">{c.all}</span>
              <span aria-hidden="true" className={cx("mb-1.5 size-2.5 rounded-full", TONE_DOT[m.tone])} />
            </span>
            {showSplit && (
              <span className="tabular mt-1.5 text-xs text-muted">
                {splitText(c, " · ")}
              </span>
            )}
          </Link>
        );
        if (!alexLine) return tile;
        // Links cannot be nested: the ALEX line sits under the tile's link, inside the same frame.
        return (
          <div key={st} className={cx("flex min-w-0 flex-col rounded-xl border bg-surface transition-colors hover:border-zinc-300", on ? "border-accent ring-2 ring-accent/25" : "border-line")}>
            <div className="flex min-w-0 flex-1 flex-col [&>a]:flex-1 [&>a]:rounded-b-none [&>a]:border-0 [&>a]:pb-1 [&>a]:ring-0">{tile}</div>
            <div className="px-3.5 pb-3">{alexLine}</div>
          </div>
        );
      })}
      <Link
        href={openOn ? hrefFor("all") : hrefFor("open")}
        aria-current={openOn ? "true" : undefined}
        title="Every order that is not delivered and not cancelled yet"
        aria-label={`All open orders, ${opsWindowText()} (not delivered yet): ${open.all}${showSplit ? ` (${splitText(open, ", ")})` : ""}. ${openOn ? "Showing these – press to show all stages" : "Show these orders"}`}
        className={cx("flex min-w-0 flex-col rounded-xl border border-dashed bg-pane p-3.5 transition-colors hover:border-zinc-400", openOn ? "border-accent ring-2 ring-accent/25" : "border-zinc-300")}
      >
        <span className="flex min-w-0 items-start gap-2">
          <span aria-hidden="true" className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-chip text-ink-3">
            <Layers className="size-4" strokeWidth={2} />
          </span>
          <span className="min-w-0 text-[13px] font-medium leading-tight text-ink-3">All open orders ({opsWindowText()})</span>
        </span>
        <span className="mt-auto pt-3">
          <span className="tabular font-display text-[40px] font-medium leading-none text-ink">{open.all}</span>
        </span>
        {showSplit && (
          <span className="tabular mt-1.5 text-xs text-muted">
            {splitText(open, " · ")}
          </span>
        )}
      </Link>
    </nav>
  );
}
