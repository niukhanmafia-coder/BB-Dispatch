/**
 * The "In this AWB" line of a parcel on the order page (docs/PIVOT.md "KSA AWB check"). Pure:
 * the page passes the order's allocations and evidence, and which of its AWBs are waiting in the
 * KSA AWB check queue (awbsInCheckQueue). SKUs, quantities and the confirming user only.
 */

export type AwbContentsView =
  /** A label copy is not a parcel: nothing to say about its contents. */
  | { kind: "none" }
  /** Nothing recorded. `checkLink`: the AWB is in the KSA AWB check list and the user may confirm it. */
  | { kind: "missing"; checkLink: boolean }
  | { kind: "lines"; lines: [sku: string, qty: number][]; confirmedAt: Date | null; confirmedBy: string | null };

export interface AwbContentsInput {
  parcel: { id: string; referenceOnly: boolean };
  /** The parcel's pieces (their allocations count for the AWB). */
  pieceIds: string[];
  allocations: { parcelId: string; obligationId: string; qty: number; status: string; source: string; confirmedAt: Date; evidenceId: string | null }[];
  /** obligation id → component SKU */
  skuOfObligation: Map<string, string>;
  /** evidence id → name of who submitted it */
  byOfEvidence: Map<string, string | null>;
  /** Parcel ids waiting in the KSA AWB check list (empty for users who cannot confirm). */
  inCheckQueue: Set<string>;
}

export function awbContentsView(x: AwbContentsInput): AwbContentsView {
  if (x.parcel.referenceOnly) return { kind: "none" };
  const ids = new Set([x.parcel.id, ...x.pieceIds]);
  const active = x.allocations.filter((a) => a.status === "active" && ids.has(a.parcelId));
  if (!active.length) return { kind: "missing", checkLink: x.inCheckQueue.has(x.parcel.id) };
  const qty = new Map<string, number>();
  for (const a of active) {
    const sku = x.skuOfObligation.get(a.obligationId) ?? "?";
    qty.set(sku, (qty.get(sku) ?? 0) + a.qty);
  }
  const confirmed = active.filter((a) => a.source === "logistics_confirmation").sort((a, b) => +b.confirmedAt - +a.confirmedAt)[0];
  return {
    kind: "lines",
    lines: [...qty.entries()].sort(([a], [b]) => a.localeCompare(b)),
    confirmedAt: confirmed?.confirmedAt ?? null,
    confirmedBy: confirmed?.evidenceId ? (x.byOfEvidence.get(confirmed.evidenceId) ?? null) : null,
  };
}
