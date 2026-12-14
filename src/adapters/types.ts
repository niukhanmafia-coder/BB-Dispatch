/**
 * Adapter contracts. Every source (Shopify ME, Shopify KSA, SMSA, GeoHaul) has its own
 * adapter with: identity/permission check, schema-validated responses, and normalized
 * output. Adapters are READ-ONLY: no AWB creation/cancellation. The app's one Shopify write
 * (tracking on fulfilment, docs/ROLES_AND_TRACKING.md) lives only in
 * src/adapters/shopify/tracking-write.ts.
 */
import type { ConsigneeIdStatus } from "@/db/schema";

export interface ConnectionCheck {
  ok: boolean;
  status: "connected" | "not_connected" | "coverage_incomplete" | "error";
  identity?: Record<string, unknown>;
  scopes?: string[];
  missingScopes?: string[];
  /** Shopify only: whether the token can add tracking (write_merchant_managed_fulfillment_orders). */
  trackingUpdates?: "allowed" | "missing";
  coverageNotes: string[];
  endpointVerified: boolean;
  error?: string;
}

export interface NormalizedOrderLine {
  shopifyLineId: string;
  variantId: string | null;
  sku: string | null;
  title: string;
  quantity: number;
  currentQuantity: number;
  unfulfilledQuantity: number;
  requiresShipping: boolean;
  isPreorder: boolean;
  unitPrice: string | null;
  currency: string | null;
  lineGroupSku: string | null;
}

export interface NormalizedOrder {
  storeId: string;
  shopifyOrderId: string;
  orderNumber: string;
  createdAt: Date;
  updatedAt: Date;
  processedAt: Date | null;
  test: boolean;
  cancelledAt: Date | null;
  cancelReason: string | null;
  financialStatus: string | null;
  paymentClearedAt: Date | null;
  paymentGateways: string[];
  isCod: boolean;
  codApproved: boolean;
  displayFulfillmentStatus: string | null;
  shippingCountry: string | null;
  shippingCity: string | null;
  shippingValid: boolean;
  shippingIssue: string | null;
  /** Derived inside the adapter; the raw consignee ID never leaves it. */
  consigneeIdStatus: ConsigneeIdStatus;
  tags: string[];
  preorderMeta: Record<string, string> | null;
  lines: NormalizedOrderLine[];
  refunds: { createdAt: Date | null; lines: { shopifyLineId: string; quantity: number; restockType: string }[] }[];
  fulfillments: {
    shopifyFulfillmentId: string;
    status: string | null;
    createdAt: Date | null;
    trackingCompany: string | null;
    trackingNumbers: string[];
    lines: { shopifyLineId: string; quantity: number }[];
  }[];
  /** True when nested connections were truncated (e.g. >50 lines) — record is incomplete. */
  truncated: boolean;
}

export interface OrdersPage {
  orders: NormalizedOrder[];
  nextCursor: string | null;
  hasNextPage: boolean;
  rejected: { id: string; reason: string }[];
  throttle?: { available: number; restoreRate: number };
}

export interface ShopifySource {
  readonly storeId: string;
  readonly mode: "live" | "demo";
  checkConnection(): Promise<ConnectionCheck>;
  /** Orders updated at or after `updatedSince`, ascending by updatedAt. */
  fetchOrdersPage(args: { updatedSince: Date | null; cursor: string | null; pageSize: number }): Promise<OrdersPage>;
}

export interface NormalizedEvent {
  awb: string;
  pieceId: string;
  rawCode: string;
  rawDescription: string | null;
  occurredAt: Date;
  sourceTimezone: string | null;
  sourceLocalTime: string | null;
  tzAssumed: boolean;
  location: string | null;
  sourceEventId: string | null;
}

export interface NormalizedShipment {
  awb: string;
  pieceId: string; // '' for shipment level
  parentAwb: string | null;
  reference: string | null;
  pieceCount: number | null;
  bookedAt: Date | null;
  destinationCountry: string | null;
  declaredValue: string | null;
  declaredCurrency: string | null;
  events: NormalizedEvent[];
}

export interface TrackResult {
  shipments: NormalizedShipment[];
  notFound: string[];
  errors: { awb: string; error: string }[];
}

export interface CarrierSource {
  readonly connectionId: string;
  readonly carrierAccountId: string;
  readonly carrier: "smsa" | "geohaul";
  readonly mode: "live" | "demo";
  readonly capabilities: { trackByAwb: boolean; listByDate: boolean; trackByReference: boolean };
  checkConnection(): Promise<ConnectionCheck>;
  trackAwbs(awbs: string[]): Promise<TrackResult>;
  listShipments?(args: { since: Date; cursor: string | null }): Promise<{ shipments: NormalizedShipment[]; nextCursor: string | null }>;
}

export class NotConnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConnectedError";
  }
}
