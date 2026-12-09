/**
 * Quantity rules for one component obligation.
 *
 *   ordered      = line.quantity × qtyPerUnit
 *   canceled     = (line.quantity − line.currentQuantity) × qtyPerUnit
 *                  Shopify's currentQuantity already reflects cancellations, edits and
 *                  refunds-with-removal, so refunds are NOT subtracted a second time.
 *                  A money-only partial refund leaves currentQuantity unchanged and the
 *                  units remain legitimately owed.
 *   demand       = ordered − canceled − closedByEvidence (lead-reviewed closures)
 *   packed       = units bound to parcels by trusted packing evidence (deduplicated)
 *   handedOver   = packed units whose exact parcel has verified handover
 *   stillOwed    = max(0, demand − handedOver)        (unknown is never treated as 0)
 *
 * Master/piece dedup: allocations are grouped per (obligation, AWB). If piece-level
 * allocations exist they are authoritative and a master-level allocation for the same
 * AWB is ignored for counting (and flagged), so a box is never counted twice.
 */

export interface ParcelRef {
  id: string;
  awb: string;
  pieceId: string; // '' for master/shipment record
  parentParcelId: string | null;
  referenceOnly: boolean;
  handoverAt: Date | null;
  deliveredAt: Date | null;
  exceptionOpen: boolean;
  hasOwnEvents: boolean;
}

export interface AllocationFact {
  id: string;
  parcelId: string;
  qty: number;
  status: "active" | "voided";
  manifestLineRef: string;
  confirmedAt: Date;
}

export interface QuantityInput {
  qtyPerUnit: number;
  lineQuantity: number;
  lineCurrentQuantity: number;
  closedByEvidenceUnits?: number;
  allocations: AllocationFact[];
  parcels: Map<string, ParcelRef>;
}

export interface QuantityResult {
  ordered: number;
  canceled: number;
  closedByEvidence: number;
  demand: number;
  packed: number;
  booked: number;
  handedOver: number;
  delivered: number;
  stillOwed: number;
  overShipped: boolean;
  /** Earliest time at which cumulative handed-over units covered demand. */
  fullyHandedOverAt: Date | null;
  exceptionOnAllocatedParcel: boolean;
  duplicateMasterPieceAllocation: boolean;
  countedAllocations: { allocationId: string; parcelId: string; qty: number; handedOver: boolean; handoverAt: Date | null }[];
}

/** Handover for the exact box an allocation points at. */
export function allocationHandover(parcel: ParcelRef, all: Map<string, ParcelRef>): Date | null {
  if (parcel.handoverAt) return parcel.handoverAt;
  if (parcel.pieceId && parcel.parentParcelId) {
    // Piece without its own tracking events: master acceptance covers it.
    const master = all.get(parcel.parentParcelId);
    if (master?.handoverAt && !parcel.hasOwnEvents) return master.handoverAt;
    return null;
  }
  // Master-level allocation: master scan, or every child piece verified.
  const pieces = [...all.values()].filter((p) => p.parentParcelId === parcel.id);
  if (pieces.length && pieces.every((p) => p.handoverAt)) {
    return new Date(Math.max(...pieces.map((p) => p.handoverAt!.getTime())));
  }
  return null;
}

export function computeQuantities(input: QuantityInput): QuantityResult {
  const per = Math.max(1, input.qtyPerUnit);
  const ordered = input.lineQuantity * per;
  const canceled = Math.max(0, input.lineQuantity - input.lineCurrentQuantity) * per;
  const closedByEvidence = Math.max(0, input.closedByEvidenceUnits ?? 0);
  const demand = Math.max(0, ordered - canceled - closedByEvidence);

  // Active, non-reference allocations; one per manifest line (latest wins).
  const byRef = new Map<string, AllocationFact>();
  for (const a of input.allocations) {
    if (a.status !== "active") continue;
    const p = input.parcels.get(a.parcelId);
    if (!p || p.referenceOnly) continue;
    const prev = byRef.get(a.manifestLineRef);
    if (!prev || prev.confirmedAt < a.confirmedAt) byRef.set(a.manifestLineRef, a);
  }

  // Group by AWB; piece-level wins over master-level for the same AWB.
  const byAwb = new Map<string, AllocationFact[]>();
  for (const a of byRef.values()) {
    const p = input.parcels.get(a.parcelId)!;
    const list = byAwb.get(p.awb) ?? [];
    list.push(a);
    byAwb.set(p.awb, list);
  }
  let duplicateMasterPieceAllocation = false;
  const counted: QuantityResult["countedAllocations"] = [];
  for (const list of byAwb.values()) {
    const pieceLevel = list.filter((a) => input.parcels.get(a.parcelId)!.pieceId !== "");
    const masterLevel = list.filter((a) => input.parcels.get(a.parcelId)!.pieceId === "");
    let use = list;
    if (pieceLevel.length && masterLevel.length) {
      duplicateMasterPieceAllocation = true;
      use = pieceLevel;
    }
    // One allocation per exact parcel record (a re-sent manifest for the same box replaces, not adds).
    const perParcel = new Map<string, AllocationFact>();
    for (const a of use) {
      const prev = perParcel.get(a.parcelId);
      if (!prev || prev.confirmedAt < a.confirmedAt) perParcel.set(a.parcelId, a);
    }
    for (const a of perParcel.values()) {
      const p = input.parcels.get(a.parcelId)!;
      const h = allocationHandover(p, input.parcels);
      counted.push({ allocationId: a.id, parcelId: a.parcelId, qty: a.qty, handedOver: !!h, handoverAt: h });
    }
  }

  const packed = counted.reduce((s, c) => s + c.qty, 0);
  const handedOver = counted.filter((c) => c.handedOver).reduce((s, c) => s + c.qty, 0);
  const delivered = counted
    .filter((c) => c.handedOver && input.parcels.get(c.parcelId)?.deliveredAt)
    .reduce((s, c) => s + c.qty, 0);
  const booked = packed - handedOver;
  const stillOwed = Math.max(0, demand - handedOver);

  let fullyHandedOverAt: Date | null = null;
  if (demand > 0 && handedOver >= demand) {
    let cum = 0;
    for (const c of counted.filter((x) => x.handedOver).sort((a, b) => a.handoverAt!.getTime() - b.handoverAt!.getTime())) {
      cum += c.qty;
      if (cum >= demand) {
        fullyHandedOverAt = c.handoverAt;
        break;
      }
    }
  }

  return {
    ordered,
    canceled,
    closedByEvidence,
    demand,
    packed,
    booked,
    handedOver,
    delivered,
    stillOwed,
    overShipped: handedOver > demand,
    fullyHandedOverAt,
    exceptionOnAllocatedParcel: counted.some((c) => input.parcels.get(c.parcelId)?.exceptionOpen),
    duplicateMasterPieceAllocation,
    countedAllocations: counted,
  };
}
