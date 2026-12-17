import { z } from "zod";

/** Zod schema for the subset of the Admin GraphQL Order we request (see query.ts). */
const money = z.object({ shopMoney: z.object({ amount: z.string(), currencyCode: z.string() }) });
const attr = z.object({ key: z.string(), value: z.string().nullable() });

export const rawLineItem = z.object({
  id: z.string(),
  sku: z.string().nullable(),
  name: z.string(),
  quantity: z.number().int(),
  currentQuantity: z.number().int(),
  unfulfilledQuantity: z.number().int(),
  requiresShipping: z.boolean(),
  /** No longer requested (LineItem.variant needs read_products); kept optional for old fixtures. */
  variant: z.object({ id: z.string() }).nullable().optional(),
  originalUnitPriceSet: money.nullable().optional(),
  sellingPlan: z.object({ name: z.string() }).nullable().optional(),
  customAttributes: z.array(attr).default([]),
  lineItemGroup: z.object({ variantSku: z.string().nullable() }).nullable().optional(),
});

export const rawOrder = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  processedAt: z.string().nullable(),
  test: z.boolean(),
  cancelledAt: z.string().nullable(),
  cancelReason: z.string().nullable(),
  displayFinancialStatus: z.string().nullable(),
  displayFulfillmentStatus: z.string().nullable(),
  paymentGatewayNames: z.array(z.string()),
  tags: z.array(z.string()),
  customAttributes: z.array(attr).default([]),
  shippingAddress: z
    .object({
      countryCodeV2: z.string().nullable(),
      city: z.string().nullable(),
      address1: z.string().nullable(),
      phone: z.string().nullable(),
    })
    .nullable(),
  transactions: z.array(z.object({ kind: z.string(), status: z.string(), processedAt: z.string().nullable() })).default([]),
  lineItems: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean() }),
    nodes: z.array(rawLineItem),
  }),
  refunds: z
    .array(
      z.object({
        createdAt: z.string().nullable(),
        refundLineItems: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean() }).optional(),
          nodes: z.array(z.object({ quantity: z.number().int(), restockType: z.string(), lineItem: z.object({ id: z.string() }) })),
        }),
      }),
    )
    .default([]),
  fulfillments: z
    .array(
      z.object({
        id: z.string(),
        status: z.string().nullable(),
        createdAt: z.string().nullable(),
        /** Fulfillment.displayStatus (FulfillmentDisplayStatus enum, e.g. IN_TRANSIT); optional for old fixtures. */
        displayStatus: z.string().nullable().optional(),
        inTransitAt: z.string().nullable().optional(),
        deliveredAt: z.string().nullable().optional(),
        estimatedDeliveryAt: z.string().nullable().optional(),
        trackingInfo: z.array(z.object({ company: z.string().nullable(), number: z.string().nullable() })).default([]),
        fulfillmentLineItems: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean() }).optional(),
          nodes: z.array(z.object({ quantity: z.number().int(), lineItem: z.object({ id: z.string() }) })),
        }),
      }),
    )
    .default([]),
});

/** True when any nested connection of the order has more items than were read. */
export function rawOrderTruncated(o: RawOrder): boolean {
  return o.lineItems.pageInfo.hasNextPage || o.refunds.some((r) => !!r.refundLineItems.pageInfo?.hasNextPage) || o.fulfillments.some((f) => !!f.fulfillmentLineItems.pageInfo?.hasNextPage);
}
export type RawOrder = z.infer<typeof rawOrder>;

export const ordersResponse = z.object({
  data: z
    .object({
      orders: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        edges: z.array(z.object({ cursor: z.string(), node: z.unknown() })),
      }),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.record(z.string(), z.unknown()).optional() })).optional(),
  extensions: z
    .object({
      cost: z
        .object({
          requestedQueryCost: z.number().nullable(),
          throttleStatus: z.object({ maximumAvailable: z.number(), currentlyAvailable: z.number(), restoreRate: z.number() }),
        })
        .partial()
        .optional(),
    })
    .partial()
    .optional(),
});

const costExtensions = z
  .object({
    cost: z
      .object({
        requestedQueryCost: z.number().nullable(),
        actualQueryCost: z.number().nullable(),
        throttleStatus: z.object({ maximumAvailable: z.number(), currentlyAvailable: z.number(), restoreRate: z.number() }),
      })
      .partial()
      .optional(),
  })
  .partial()
  .optional();

export const nodesResponse = z.object({
  data: z.object({ nodes: z.array(z.unknown().nullable()) }).nullable().optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.record(z.string(), z.unknown()).optional() })).optional(),
  extensions: costExtensions,
});

export const orderResponse = z.object({
  data: z.object({ order: z.unknown().nullable() }).nullable().optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.record(z.string(), z.unknown()).optional() })).optional(),
  extensions: costExtensions,
});

export const identityResponse = z.object({
  data: z
    .object({
      shop: z.object({ name: z.string(), myshopifyDomain: z.string(), currencyCode: z.string(), ianaTimezone: z.string().optional() }),
      currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

// ---------------------------------------------------------------- tracking writer (tracking-write.ts)

const gqlErrors = z
  .array(z.object({ message: z.string().default(""), extensions: z.record(z.string(), z.unknown()).optional() }))
  .optional();
const gqlExtensions = z
  .object({
    cost: z
      .object({
        requestedQueryCost: z.number().optional(),
        actualQueryCost: z.number().nullable().optional(),
        throttleStatus: z.object({ maximumAvailable: z.number(), currentlyAvailable: z.number(), restoreRate: z.number() }).partial().optional(),
      })
      .partial()
      .optional(),
  })
  .partial()
  .optional();
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable().optional() });
const trackingInfo = z.object({ company: z.string().nullable().optional(), number: z.string().nullable().optional(), url: z.string().nullable().optional() });

export const foLineNode = z.object({
  id: z.string(),
  remainingQuantity: z.number().int(),
  totalQuantity: z.number().int(),
  requiresShipping: z.boolean(),
  sku: z.string().nullable().optional(),
  lineItem: z.object({ id: z.string() }).nullable().optional(),
});
export const foLinesConnection = z.object({ pageInfo, nodes: z.array(foLineNode) });
export const foNode = z.object({
  id: z.string(),
  status: z.string(),
  requestStatus: z.string().nullable().optional(),
  fulfillAt: z.string().nullable().optional(),
  assignedLocation: z.object({ name: z.string().nullable().optional(), location: z.object({ id: z.string() }).nullable().optional() }).nullable().optional(),
  deliveryMethod: z.object({ methodType: z.string().nullable().optional() }).nullable().optional(),
  fulfillmentHolds: z.array(z.object({ id: z.string().nullable().optional(), reason: z.string().nullable().optional(), displayReason: z.string().nullable().optional() })).default([]),
  supportedActions: z.array(z.object({ action: z.string() })).default([]),
  lineItems: foLinesConnection,
});
export const fulfillmentNode = z.object({
  id: z.string(),
  status: z.string(),
  createdAt: z.string().nullable().optional(),
  location: z.object({ id: z.string() }).nullable().optional(),
  trackingInfo: z.array(trackingInfo).default([]),
});

export const FulfillmentStateSchema = z.object({
  data: z
    .object({
      order: z
        .object({
          id: z.string(),
          name: z.string(),
          test: z.boolean(),
          cancelledAt: z.string().nullable(),
          closed: z.boolean(),
          fulfillmentOrders: z.object({ pageInfo, nodes: z.array(foNode) }),
          fulfillments: z.array(fulfillmentNode).default([]),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: gqlErrors,
  extensions: gqlExtensions,
});

export const FulfillmentOrdersPageSchema = z.object({
  data: z.object({ order: z.object({ fulfillmentOrders: z.object({ pageInfo, nodes: z.array(foNode) }) }).nullable() }).nullable().optional(),
  errors: gqlErrors,
  extensions: gqlExtensions,
});
export const FulfillmentOrderLinesPageSchema = z.object({
  data: z.object({ fulfillmentOrder: z.object({ lineItems: foLinesConnection }).nullable() }).nullable().optional(),
  errors: gqlErrors,
  extensions: gqlExtensions,
});

const userErrors = z.array(z.object({ field: z.array(z.string()).nullable().optional(), message: z.string().default("") })).default([]);
export const mutationFulfillment = z.object({
  id: z.string(),
  status: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  trackingInfo: z.array(trackingInfo).default([]),
  fulfillmentLineItems: z.object({ nodes: z.array(z.object({ quantity: z.number().int(), lineItem: z.object({ id: z.string() }) })) }).optional(),
});
const payload = z.object({
  fulfillment: mutationFulfillment.nullable().optional(),
  fulfillmentOrder: z.object({ id: z.string(), status: z.string().nullable().optional() }).nullable().optional(),
  userErrors,
});
export const MutationOutcomeSchema = z.object({
  data: z.record(z.string(), payload.nullable()).nullable().optional(),
  errors: gqlErrors,
  extensions: gqlExtensions,
});
