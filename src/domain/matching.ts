/**
 * Store-aware parcel → order matching. Exact identifiers only:
 *   1. AWB present in exactly one order's Shopify fulfillment tracking (within the
 *      carrier account's stores), and/or
 *   2. Exact order reference: a store-prefixed reference, or a bare order number that
 *      exists in exactly one of the stores the carrier account serves.
 * Never by customer name, date similarity, partial order number, or SKU alone.
 * Disagreement or multiplicity → review with full candidate details retained.
 */
import { trackingKey } from "./awb";

export interface OrderCandidate {
  orderId: string;
  storeId: string;
  orderNumber: string;
}

export interface MatchIndex {
  /** storeId → normalized order number → candidates (normally 1) */
  byNumber: Map<string, Map<string, OrderCandidate[]>>;
  /** awb → candidates found in Shopify fulfillment tracking numbers */
  byTracking: Map<string, OrderCandidate[]>;
}

export interface MatchInput {
  awb: string;
  reference: string | null;
  accountStoreIds: string[];
  referencePrefixes: Record<string, string>; // storeId → prefix e.g. "ME-"
}

export interface MatchResult {
  status: "matched" | "unmatched" | "ambiguous" | "conflict";
  orderId: string | null;
  storeId: string | null;
  basis: string;
  candidates: OrderCandidate[];
}

/** "#1001", "1001", " 1001 " → "1001". Anything with non-digits after the prefix stays as-is (exact). */
export function normalizeOrderNumber(raw: string): string {
  return raw.trim().replace(/^#/, "").toUpperCase();
}

export function parseReference(ref: string, accountStoreIds: string[], prefixes: Record<string, string>): { storeId: string | null; number: string } {
  const r = ref.trim().toUpperCase();
  // Longest prefix first so "KSA-" is not mistaken for another store's shorter prefix.
  const entries = Object.entries(prefixes)
    .filter(([s]) => accountStoreIds.includes(s))
    .sort((a, b) => b[1].length - a[1].length);
  for (const [storeId, prefix] of entries) {
    const p = prefix.toUpperCase();
    if (p && r.startsWith(p)) return { storeId, number: normalizeOrderNumber(r.slice(p.length)) };
  }
  return { storeId: null, number: normalizeOrderNumber(r) };
}

export function matchParcel(input: MatchInput, index: MatchIndex): MatchResult {
  const tracking = (index.byTracking.get(trackingKey(input.awb)) ?? []).filter((c) => input.accountStoreIds.includes(c.storeId));
  let refCandidates: OrderCandidate[] = [];
  if (input.reference && input.reference.trim()) {
    const { storeId, number } = parseReference(input.reference, input.accountStoreIds, input.referencePrefixes);
    const stores = storeId ? [storeId] : input.accountStoreIds;
    for (const s of stores) refCandidates.push(...(index.byNumber.get(s)?.get(number) ?? []));
  }
  refCandidates = dedupe(refCandidates);
  const trackingU = dedupe(tracking);

  if (trackingU.length > 1) return { status: "ambiguous", orderId: null, storeId: null, basis: "AWB appears on several Shopify orders", candidates: trackingU };
  if (trackingU.length === 1) {
    const t = trackingU[0];
    if (refCandidates.length && !refCandidates.some((c) => c.orderId === t.orderId)) {
      return { status: "conflict", orderId: null, storeId: null, basis: "Carrier reference and Shopify tracking point to different orders", candidates: dedupe([t, ...refCandidates]) };
    }
    return { status: "matched", orderId: t.orderId, storeId: t.storeId, basis: refCandidates.length ? "reference+shopify_tracking" : "shopify_tracking", candidates: [t] };
  }
  if (refCandidates.length === 1) {
    const c = refCandidates[0];
    return { status: "matched", orderId: c.orderId, storeId: c.storeId, basis: "exact_reference", candidates: [c] };
  }
  if (refCandidates.length > 1) {
    return { status: "ambiguous", orderId: null, storeId: null, basis: "Reference matches orders in more than one store", candidates: refCandidates };
  }
  return { status: "unmatched", orderId: null, storeId: null, basis: input.reference ? "No order with this exact reference" : "No reference on AWB", candidates: [] };
}

function dedupe(list: OrderCandidate[]) {
  const seen = new Map<string, OrderCandidate>();
  for (const c of list) seen.set(c.orderId, c);
  return [...seen.values()];
}

export function buildMatchIndex(
  ordersList: { id: string; storeId: string; orderNumber: string }[],
  fulfillments: { orderId: string; trackingNumbers: string[] }[],
): MatchIndex {
  const byNumber = new Map<string, Map<string, OrderCandidate[]>>();
  const byId = new Map<string, OrderCandidate>();
  for (const o of ordersList) {
    const c = { orderId: o.id, storeId: o.storeId, orderNumber: o.orderNumber };
    byId.set(o.id, c);
    const m = byNumber.get(o.storeId) ?? new Map<string, OrderCandidate[]>();
    const k = normalizeOrderNumber(o.orderNumber);
    m.set(k, [...(m.get(k) ?? []), c]);
    byNumber.set(o.storeId, m);
  }
  const byTracking = new Map<string, OrderCandidate[]>();
  for (const f of fulfillments) {
    const c = byId.get(f.orderId);
    if (!c) continue;
    for (const t of f.trackingNumbers) {
      // The same cleaning as the parcel's AWB (src/domain/awb.ts), so "2312 3456 7890" matches.
      const k = trackingKey(t);
      const list = byTracking.get(k) ?? [];
      if (!list.some((x) => x.orderId === c.orderId)) byTracking.set(k, [...list, c]);
    }
  }
  return { byNumber, byTracking };
}
