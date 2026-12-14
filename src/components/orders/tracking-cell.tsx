import type { TrackingInfo } from "@/services/board";
import { cx } from "@/components/ui";
import { ageWords } from "@/domain/order-stage";
import { TrackLink } from "./what-to-do";

/**
 * AWB + plain tracking words + "updated 2 h ago", and the carrier's public tracking page
 * ("Track on GeoHaul ↗") when there is one. The carrier's own text is shown in quotes, as
 * escaped data, when the status mapping is not confirmed.
 */
export function TrackingCell({ t, now, compact = false }: { t: TrackingInfo; now: Date; compact?: boolean }) {
  if (!t.awb) return <span className="text-xs text-muted">No AWB yet</span>;
  const carrier = t.carrier === "smsa" ? "SMSA" : t.carrier === "geohaul" ? "GeoHaul" : null;
  return (
    <div className={cx("min-w-0 text-xs", !compact && "max-w-[16rem]")}>
      <div className="flex flex-wrap items-center gap-x-1.5">
        <span className="break-all font-mono font-semibold text-ink">{t.awb}</span>
        {t.moreAwbs > 0 && <span className="whitespace-nowrap text-muted">+{t.moreAwbs} more</span>}
        {carrier && <span className="text-subtle">· {carrier}</span>}
      </div>
      <div className="mt-0.5 font-medium text-ink-3">{t.words}</div>
      {t.unconfirmed && t.carrierText && (
        <div className="mt-0.5 break-words text-muted">
          Carrier says: “{t.carrierText.slice(0, 140)}” <span className="text-subtle">(not yet confirmed)</span>
        </div>
      )}
      {t.updatedAt && <div className="mt-0.5 text-subtle">updated {ageWords(now.getTime() - t.updatedAt.getTime())} ago</div>}
      {t.link && (
        <div className="mt-1" title={t.link.carrier === "GeoHaul" ? "KSA parcels travel with GeoHaul. Click 'Track on GeoHaul' to see the latest status on GeoHaul's website." : undefined}>
          <TrackLink link={t.link} awb={t.awb} />
        </div>
      )}
    </div>
  );
}
