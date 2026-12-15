import { classifyConsigneeId } from "@/domain/eligibility";
import type { NormalizedOrder } from "../types";
import { rawOrderTruncated, type RawOrder } from "./schema";

export interface ShopifyNormalizeConfig {
  storeId: string;
  /** Payment gateway names that mean cash on delivery. */
  codGatewayPattern: RegExp;
  /** Order tag the team uses to mark an approved COD order (placeholder until confirmed). */
  codApprovedTag: string;
  /** Destination countries where the carrier requires a consignee ID (e.g. Oman). */
  consigneeIdCountries: string[];
  /** Order "Additional details" (custom attribute) keys that may hold the consignee ID. */
  consigneeIdAttributeKeys: string[];
  preorderPattern: RegExp;
}

export const DEFAULT_NORMALIZE: Omit<ShopifyNormalizeConfig, "storeId"> = {
  codGatewayPattern: /cash on delivery|\bcod\b/i,
  codApprovedTag: "cod-approved",
  consigneeIdCountries: ["OM"],
  consigneeIdAttributeKeys: ["consignee id", "civil id", "national id", "id number", "resident card"],
  preorderPattern: /pre-?order/i,
};

const d = (s: string | null | undefined) => (s ? new Date(s) : null);
/** A date Shopify sent, or null when absent or unreadable (never an Invalid Date). */
const validDate = (s: string | null | undefined) => {
  const v = d(s);
  return v && !isNaN(v.getTime()) ? v : null;
};

export function normalizeShopifyOrder(raw: RawOrder, cfg: ShopifyNormalizeConfig): NormalizedOrder {
  const country = raw.shippingAddress?.countryCodeV2?.toUpperCase() ?? null;
  const requiresShipping = raw.lineItems.nodes.some((l) => l.requiresShipping);
  let shippingValid = true;
  let shippingIssue: string | null = null;
  if (requiresShipping) {
    if (!raw.shippingAddress) [shippingValid, shippingIssue] = [false, "no shipping address"];
    else if (!country) [shippingValid, shippingIssue] = [false, "missing country"];
    else if (!raw.shippingAddress.city?.trim()) [shippingValid, shippingIssue] = [false, "missing city"];
    else if (!raw.shippingAddress.address1?.trim()) [shippingValid, shippingIssue] = [false, "missing street address"];
    else if (!raw.shippingAddress.phone?.trim()) [shippingValid, shippingIssue] = [false, "missing phone (carrier-required)"];
  }

  // Consignee ID: classify from Additional details; the value itself is discarded here.
  const keys = cfg.consigneeIdAttributeKeys.map((k) => k.toLowerCase());
  const idAttr = raw.customAttributes.find((a) => keys.includes(a.key.trim().toLowerCase()));
  const consigneeIdStatus = classifyConsigneeId(idAttr?.value ?? null, !!country && cfg.consigneeIdCountries.includes(country));

  const isCod = raw.paymentGatewayNames.some((g) => cfg.codGatewayPattern.test(g));
  const codApproved = isCod && raw.tags.some((t) => t.trim().toLowerCase() === cfg.codApprovedTag.toLowerCase());
  const paid = raw.transactions
    .filter((t) => (t.kind === "SALE" || t.kind === "CAPTURE") && t.status === "SUCCESS" && t.processedAt)
    .map((t) => new Date(t.processedAt!).getTime());
  const paymentClearedAt = paid.length ? new Date(Math.min(...paid)) : null;

  const preorderAttrs = raw.customAttributes.filter((a) => cfg.preorderPattern.test(a.key));
  const preorderMeta = preorderAttrs.length ? Object.fromEntries(preorderAttrs.map((a) => [a.key, a.value ?? ""])) : null;

  const fulfilledByLine = new Map<string, number>();
  for (const f of raw.fulfillments) {
    if (f.status && !["SUCCESS", "OPEN", "PENDING"].includes(f.status.toUpperCase())) continue;
    for (const fl of f.fulfillmentLineItems.nodes) fulfilledByLine.set(fl.lineItem.id, (fulfilledByLine.get(fl.lineItem.id) ?? 0) + fl.quantity);
  }

  return {
    storeId: cfg.storeId,
    shopifyOrderId: raw.id,
    orderNumber: raw.name,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
    processedAt: d(raw.processedAt),
    test: raw.test,
    cancelledAt: d(raw.cancelledAt),
    cancelReason: raw.cancelReason,
    financialStatus: raw.displayFinancialStatus,
    paymentClearedAt,
    paymentGateways: raw.paymentGatewayNames,
    isCod,
    codApproved,
    displayFulfillmentStatus: raw.displayFulfillmentStatus,
    shippingCountry: country,
    shippingCity: raw.shippingAddress?.city ?? null,
    shippingValid,
    shippingIssue,
    consigneeIdStatus,
    tags: raw.tags,
    preorderMeta,
    lines: raw.lineItems.nodes.map((l) => ({
      shopifyLineId: l.id,
      variantId: l.variant?.id ?? null,
      sku: l.sku?.trim() || null,
      title: l.name,
      quantity: l.quantity,
      currentQuantity: l.currentQuantity,
      unfulfilledQuantity: l.unfulfilledQuantity,
      requiresShipping: l.requiresShipping,
      isPreorder: !!(l.sellingPlan && cfg.preorderPattern.test(l.sellingPlan.name)) || l.customAttributes.some((a) => cfg.preorderPattern.test(a.key)),
      unitPrice: l.originalUnitPriceSet?.shopMoney.amount ?? null,
      currency: l.originalUnitPriceSet?.shopMoney.currencyCode ?? null,
      lineGroupSku: l.lineItemGroup?.variantSku ?? null,
    })),
    refunds: raw.refunds.map((r) => ({
      createdAt: d(r.createdAt),
      lines: r.refundLineItems.nodes.map((n) => ({ shopifyLineId: n.lineItem.id, quantity: n.quantity, restockType: n.restockType })),
    })),
    fulfillments: raw.fulfillments.map((f) => ({
      shopifyFulfillmentId: f.id,
      status: f.status,
      createdAt: d(f.createdAt),
      displayStatus: f.displayStatus?.trim().toUpperCase() || null,
      inTransitAt: validDate(f.inTransitAt),
      deliveredAt: validDate(f.deliveredAt),
      estimatedDeliveryAt: validDate(f.estimatedDeliveryAt),
      trackingCompany: f.trackingInfo[0]?.company ?? null,
      trackingNumbers: f.trackingInfo.map((t) => t.number).filter((n): n is string => !!n),
      lines: f.fulfillmentLineItems.nodes.map((n) => ({ shopifyLineId: n.lineItem.id, quantity: n.quantity })),
    })),
    truncated: rawOrderTruncated(raw),
  };
}
