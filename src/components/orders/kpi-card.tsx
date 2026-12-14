import Link from "next/link";
import type { GlossaryKey } from "@/lib/glossary";
import { Help } from "@/components/help";
import { cx } from "@/components/ui";
import { TONE_DOT } from "./stage-badge";
import type { StageTone } from "@/domain/order-stage";

/** One KPI: a big number, one line saying what it means, optional ME/KSA split and footnote. */
export function KpiCard({
  title,
  value,
  meaning,
  split,
  foot,
  tone = "neutral",
  help,
  href,
  alert = false,
}: {
  title: string;
  value: string | number;
  meaning: string;
  split?: string | null;
  foot?: string | null;
  tone?: StageTone;
  help?: GlossaryKey;
  href?: string;
  alert?: boolean;
}) {
  const body = (
    <>
      <div className={cx("flex items-center gap-2 text-[13px] font-medium text-ink-3", help && "pr-6")}>
        <span aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", TONE_DOT[tone])} />
        <span className="min-w-0 flex-1">{title}</span>
      </div>
      <div className={cx("tabular mt-2 font-display text-[38px] font-medium leading-none", alert ? "text-[#a1231f]" : "text-ink")}>{value}</div>
      {split && <div className="tabular mt-1.5 text-xs text-ink-3">{split}</div>}
      <p className="mt-2 text-xs leading-snug text-muted">{meaning}</p>
      {foot && <p className="mt-1 text-[11.5px] text-subtle">{foot}</p>}
    </>
  );
  return (
    <div className="relative h-full min-w-0 rounded-xl border border-line bg-surface p-4">
      {help && (
        <span className="absolute right-2.5 top-2.5">
          <Help k={help} align="right" />
        </span>
      )}
      {href ? (
        <Link href={href} className="block rounded-lg hover:opacity-90" aria-label={`${title}: ${value}. Open the list`}>
          {body}
        </Link>
      ) : (
        body
      )}
    </div>
  );
}
