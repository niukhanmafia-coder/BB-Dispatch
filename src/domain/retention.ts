/**
 * Privacy retention for what ALEX sends back (docs/PIVOT.md): recipient details of a task card,
 * and the files uploaded for a task card or an order hand-off item (AWB labels carry the
 * recipient's name, phone and address), are kept for 30 days after the work is over.
 *
 * Pure rules, used by the upload checks (src/services/documents.ts). The prune job applies the
 * same rules in SQL (purgeTaskRecipients / purgeExpiredDocuments in src/services/ops-tasks.ts).
 */
import { opsWindowStart } from "./window";

/** Days personal data from a task or hand-off item is kept once the work is over. */
export const PII_RETENTION_DAYS = 30;
const DAY = 86_400_000;

export const retentionCutoff = (now: Date) => new Date(now.getTime() - PII_RETENTION_DAYS * DAY);

/** Hand-off item statuses after which nothing more happens on the item. */
export const CLOSED_ITEM_STATUSES = ["processed", "failed", "cancelled", "expired"] as const;

/**
 * True once a task card's retention period is over: closed (done / cancelled) 30+ days ago,
 * its parcel delivered 30+ days ago, created before the operations window, or already purged.
 */
export function taskRetentionOver(
  t: { stage: string; closedAt: Date | null; createdAt: Date; piiPurgedAt: Date | null; deliveredAt?: Date | null },
  now: Date,
): boolean {
  if (t.piiPurgedAt) return true;
  const cutoff = retentionCutoff(now);
  if ((t.stage === "done" || t.stage === "cancelled") && t.closedAt && t.closedAt < cutoff) return true;
  if (t.deliveredAt && t.deliveredAt < cutoff) return true;
  return t.createdAt < opsWindowStart(now);
}

/** True once a hand-off item's retention period is over: closed 30+ days ago, or created before the window. */
export function itemRetentionOver(i: { status: string; updatedAt: Date; createdAt: Date }, now: Date): boolean {
  if ((CLOSED_ITEM_STATUSES as readonly string[]).includes(i.status) && i.updatedAt < retentionCutoff(now)) return true;
  return i.createdAt < opsWindowStart(now);
}
