/** Human labels shared by pages, the agent API and exports. */
export const CASE_TYPE_LABEL: Record<string, string> = {
  ambiguous_reference: "Ambiguous reference",
  orphan_parcel: "Orphan parcel",
  awb_order_conflict: "AWB/order conflict",
  duplicate_awb: "Duplicate AWB",
  unmapped_status: "Unmapped carrier status",
  packing_conflict: "Packing conflict",
  refunded_but_booked: "Refunded but booked",
  shopify_fulfilled_washer_owed: "Shopify fulfilled, washer owed",
  bundle_fulfilled_without_exception: "Bundle fulfilled without exception",
  declared_value_mismatch: "Declared value mismatch",
  booked_no_pickup: "Booked, no pickup",
  missed_handover: "Missed handover",
  delivery_exception: "Carrier exception",
  consignee_id: "Consignee ID",
  preorder_eta: "Preorder ETA",
  ledger_mismatch: "Ledger mismatch",
  over_shipped: "Over-shipped",
};

/**
 * Plain-English wording for an item's first "blocked" reason (from the eligibility rules),
 * for the logistics team's dashboard. Unknown reasons fall back to "Blocked: <reason>".
 */
export function plainBlockedReason(reason: string | undefined): string {
  const r = (reason ?? "").trim();
  if (!r) return "Blocked – the lead must check";
  if (r.startsWith("COD not approved")) return "Cash on delivery not approved yet";
  if (r.startsWith("Payment not cleared")) return "Payment not received yet";
  if (r.startsWith("Consignee ID missing")) return "Customer ID number missing (the carrier needs it)";
  if (r.startsWith("Consignee ID invalid")) return "Customer ID number is not valid (the carrier needs it)";
  if (r.startsWith("Shipping details")) return "Address problem – check the shipping details";
  if (r.startsWith("No carrier lane")) return "No carrier set up for this destination";
  if (r.startsWith("Awaiting stock")) return "Out of stock – ships when stock arrives";
  if (r.startsWith("Hold: ")) return `On hold: ${r.slice(6)}`;
  return `Blocked: ${r}`;
}
