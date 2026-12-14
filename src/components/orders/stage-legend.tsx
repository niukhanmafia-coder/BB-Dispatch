import { STAGE_META, STAGE_ORDER } from "@/domain/order-stage";
import { GLOSSARY } from "@/lib/glossary";
import { StageBadge } from "./stage-badge";

/** "How to read this page": every stage in one sentence, plus what Late means. */
export function StageLegend() {
  return (
    <details className="group rounded-xl border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium text-ink [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="inline-flex size-5 items-center justify-center rounded-full bg-chip text-[11px] font-semibold text-ink-3">
          ?
        </span>
        How to read this page
        <span className="ml-auto text-xs font-normal text-muted group-open:hidden">Show</span>
        <span className="ml-auto hidden text-xs font-normal text-muted group-open:inline">Hide</span>
      </summary>
      <div className="border-t border-line-2 px-4 py-4">
        <p className="mb-3 text-sm text-ink-3">Every order is in exactly one stage. Orders normally move from left to right:</p>
        <ol className="grid gap-x-6 gap-y-2.5 md:grid-cols-2">
          {STAGE_ORDER.map((s) => (
            <li key={s} className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:gap-3">
              <span className="shrink-0 sm:w-[12.5rem]">
                <StageBadge stage={s} long />
              </span>
              <span className="text-[13px] leading-snug text-muted">{STAGE_META[s].explain}</span>
            </li>
          ))}
        </ol>
        <div className="mt-4 grid gap-3 border-t border-line-2 pt-3 text-[13px] leading-snug text-muted md:grid-cols-2">
          <p>
            <strong className="text-ink">Late:</strong> {GLOSSARY.late.text}
          </p>
          <p>
            <strong className="text-ink">AWB:</strong> {GLOSSARY.awb.text} <strong className="text-ink">Delivered</strong> only counts when the carrier confirms it – “fulfilled” in Shopify does not mean shipped.
          </p>
        </div>
      </div>
    </details>
  );
}
