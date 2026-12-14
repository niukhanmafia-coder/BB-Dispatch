/**
 * Split fulfillment of a bundle line (one sold unit → several physical SKUs).
 *
 * A split records which components ship now and which remain owed. It never changes
 * quantities by itself: only packing evidence + verified handover move units. Its job is
 * to (a) record the owed component BEFORE the existing workflow touches Shopify, and
 * (b) apply the right policy:
 *   - fpa_washer_split: FPA ships alone, washer(s) stay owed, AWB must declare the
 *     standalone FPA value. Shopify bundle may then be marked fulfilled by the existing
 *     workflow; the washer obligation stays open regardless.
 *   - partial_release: available components ship first (e.g. tablets); the Shopify parent
 *     line must stay unfulfilled until the normal workflow can complete it.
 *   - lead_approved: any other bundle (or an unmapped one) needs the Admin / Owner.
 */
import type { BundlePolicy, Role } from "@/db/schema";
import { isWasherSku } from "./washers";

export interface SplitComponent {
  componentSku: string;
  owedQty: number; // still owed and not already on a label
  category: string; // washer | formula_maker | consumable | ...
  standaloneValue?: number | null;
}

export interface SplitRequest {
  policy: BundlePolicy;
  components: SplitComponent[];
  shipNow: { componentSku: string; qty: number }[];
  actorRole: Role;
  reason: string;
}

export interface SplitPlan {
  ok: boolean;
  errors: string[];
  policyApplied: "fpa_washer_split" | "partial_release" | "lead_approved";
  deferred: { componentSku: string; qty: number }[];
  needsApproval: boolean;
  requiredDeclaredValue: number | null;
  shopifyInstruction: string;
}

export function planSplit(req: SplitRequest): SplitPlan {
  const errors: string[] = [];
  const bySku = new Map(req.components.map((c) => [c.componentSku, c]));
  const ship = req.shipNow.filter((s) => s.qty > 0);

  if (!req.reason.trim()) errors.push("A reason is required");
  if (req.components.length < 2) errors.push("Split needs a bundle with at least two physical components (check the component map)");
  if (!ship.length) errors.push("Select at least one component to ship now");
  for (const s of ship) {
    const c = bySku.get(s.componentSku);
    if (!c) errors.push(`${s.componentSku} is not a component of this line`);
    else if (s.qty > c.owedQty) errors.push(`${s.componentSku}: cannot ship ${s.qty}; only ${c.owedQty} owed and unbooked`);
  }
  const deferred = req.components
    .map((c) => ({ componentSku: c.componentSku, qty: c.owedQty - (ship.find((s) => s.componentSku === c.componentSku)?.qty ?? 0) }))
    .filter((d) => d.qty > 0);
  if (!deferred.length && !errors.length) errors.push("Nothing remains owed — this is a full shipment, not a split");

  let policyApplied: SplitPlan["policyApplied"];
  let needsApproval = false;
  let requiredDeclaredValue: number | null = null;
  let shopifyInstruction: string;

  if (req.policy === "fpa_washer_split") {
    policyApplied = "fpa_washer_split";
    const shipsWasher = ship.some((s) => isWasherSku(s.componentSku));
    const shipsFpa = ship.some((s) => bySku.get(s.componentSku)?.category === "formula_maker");
    const defersWasher = deferred.some((d) => isWasherSku(d.componentSku));
    if (shipsWasher) errors.push("FPA exception: the washer cannot ship in the FPA-only parcel");
    if (!shipsFpa) errors.push("FPA exception: the FPA must be the component shipping now");
    if (!defersWasher) errors.push("FPA exception: a washer must remain owed");
    const fpa = req.components.find((c) => c.category === "formula_maker");
    requiredDeclaredValue = fpa?.standaloneValue ?? null;
    if (requiredDeclaredValue == null) errors.push("Standalone FPA value is not configured for this currency");
    shopifyInstruction = "Owed washer recorded. The existing workflow may mark the Shopify bundle fulfilled for the FPA-only dispatch; the washer stays open here until its own verified handover.";
  } else if (req.policy === "partial_release") {
    policyApplied = "partial_release";
    shopifyInstruction = "Ship the available component(s) only. Keep the Shopify parent line UNFULFILLED until the remaining component ships. The FPA exception does not apply.";
  } else {
    policyApplied = "lead_approved";
    needsApproval = req.actorRole !== "admin";
    shopifyInstruction = "No approved split policy for this bundle. The Admin / Owner must approve before release; keep the Shopify line unfulfilled.";
  }

  if (!["warehouse", "dispatch", "ops_manager", "admin"].includes(req.actorRole)) errors.push("Only Warehouse, Logistics, the Operations Specialist or the Admin / Owner can record a split");

  return { ok: errors.length === 0, errors, policyApplied, deferred, needsApproval, requiredDeclaredValue, shopifyInstruction };
}

/** Order-level rollup of component obligations (order basis reconciliation). */
export function rollupOrder(rows: { stillOwedQty: number; demand: number; handedOverQty: number; status: string }[]) {
  const units = rows.reduce((s, r) => s + r.demand, 0);
  const owed = rows.reduce((s, r) => s + r.stillOwedQty, 0);
  const handed = rows.reduce((s, r) => s + r.handedOverQty, 0);
  const review = rows.some((r) => r.status === "needs_review");
  let state: "complete" | "partial" | "open" | "closed" | "review";
  if (review) state = "review";
  else if (units === 0) state = "closed";
  else if (owed === 0) state = "complete";
  else if (handed > 0) state = "partial";
  else state = "open";
  return { units, owed, handed, components: rows.length, openComponents: rows.filter((r) => r.stillOwedQty > 0).length, state };
}
