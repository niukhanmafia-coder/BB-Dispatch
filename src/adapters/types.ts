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
    /** Shopify Fulfillment.displayStatus, upper case (IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED, FAILURE, …). */
    displayStatus?: string | null;
    inTransitAt?: Date | null;
    deliveredAt?: Date | null;
    estimatedDeliveryAt?: Date | null;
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
  /** Page size the adapter suggests for the next page (from the measured query cost). */
  suggestedPageSize?: number;
  /**
   * The run's time ran out part-way through the page (e.g. while re-reading large orders):
   * `orders`/`rejected` hold what was read, `nextCursor` points just after the last of them.
   * The caller saves them and stops; the next run continues from `nextCursor`.
   */
  budgetExhausted?: boolean;
}

export interface FetchOrdersArgs {
  /** Orders updated at or after this time (null: no time filter). */
  updatedSince: Date | null;
  /** Only orders placed at or after this instant (the operations window; null: no floor). */
  createdSince?: Date | null;
  cursor: string | null;
  pageSize: number;
  /** Epoch ms by which the call must be finished (run time budget); see SyncBudgetError. */
  deadline?: number;
  /** Most recently changed first (first imports, full re-reads); default oldest first. */
  newestFirst?: boolean;
}

/** Orders re-read by ID (src/sync/engine.ts recheckOpenOrders). */
export interface OrdersByIdResult {
  orders: NormalizedOrder[];
  /** IDs the source answered with no order (deleted, or not an order). */
  missing: string[];
  /** The run's time ran out part-way: the IDs in neither list were not read. */
  budgetExhausted?: boolean;
}

export interface CallOptions {
  /** Epoch ms by which the call must be over (run time budget); see SyncBudgetError. */
  deadline?: number;
  /**
   * Carrier checks only: the check runs before tracking (sync), not for the Settings
   * credential check. Only a refused key fails it then; any other problem with the carrier's
   * auxiliary endpoints is a coverage note, because the tracking call itself is the real test.
   */
  forTracking?: boolean;
}

export interface ShopifySource {
  readonly storeId: string;
  readonly mode: "live" | "demo";
  /** Throws SyncBudgetError (not a failed check) when the deadline leaves no time for it. */
  checkConnection(opts?: CallOptions): Promise<ConnectionCheck>;
  /** Orders matching the filters, by updatedAt (ascending, or descending with newestFirst). */
  fetchOrdersPage(args: FetchOrdersArgs): Promise<OrdersPage>;
  /** Re-read several orders by their Shopify GIDs (list-query nested sizes; large orders re-read alone). */
  fetchOrdersByIds?(ids: string[], opts?: CallOptions): Promise<OrdersByIdResult>;
  /**
   * Re-read one order by its Shopify GID with the largest nested page sizes (orders that
   * were rejected or incomplete in a list page). `order: null` = not found.
   */
  fetchOrder?(id: string, opts?: CallOptions): Promise<{ order: NormalizedOrder | null; rejected?: string }>;
}

/** The saved page cursor is no longer accepted by the source: restart that step from the beginning. */
export class InvalidCursorError extends Error {
  constructor(message = "The saved page cursor is no longer valid") {
    super(message);
    this.name = "InvalidCursorError";
  }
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
  /** `transient`: the call itself failed (network/HTTP) — ask again soon; otherwise the item was unreadable. */
  errors: { awb: string; error: string; transient?: boolean }[];
}

export interface CarrierSource {
  readonly connectionId: string;
  readonly carrierAccountId: string;
  readonly carrier: "smsa" | "geohaul";
  readonly mode: "live" | "demo";
  readonly capabilities: { trackByAwb: boolean; listByDate: boolean; trackByReference: boolean };
  /** Throws SyncBudgetError (not a failed check) when the deadline leaves no time for it. */
  checkConnection(opts?: CallOptions): Promise<ConnectionCheck>;
  /**
   * `deadline` (epoch ms): finish within the run's time budget (see SyncBudgetError).
   * `controlAwb`: an AWB of this account the carrier answered recently. When the carrier
   * refuses an AWB and nothing has worked yet, asking about it tells a refused AWB from a
   * refused request.
   */
  trackAwbs(awbs: string[], opts?: { deadline?: number; controlAwb?: string }): Promise<TrackResult>;
  /**
   * Most AWBs the carrier takes in one tracking call, as known so far in this run (it can
   * drop when the carrier refuses a batch). The sync engine sends batches of at most this
   * many, so each batch is one carrier call and its time estimate holds.
   */
  readonly bulkBatchSize?: number;
  listShipments?(args: { since: Date; cursor: string | null }): Promise<{ shipments: NormalizedShipment[]; nextCursor: string | null }>;
}

export class NotConnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConnectedError";
  }
}
