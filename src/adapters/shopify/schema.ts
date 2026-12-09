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
  variant: z.object({ id: z.string() }).nullable(),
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
        trackingInfo: z.array(z.object({ company: z.string().nullable(), number: z.string().nullable() })).default([]),
        fulfillmentLineItems: z.object({ nodes: z.array(z.object({ quantity: z.number().int(), lineItem: z.object({ id: z.string() }) })) }),
      }),
    )
    .default([]),
});
export type RawOrder = z.infer<typeof rawOrder>;

export const ordersResponse = z.object({
  data: z
    .object({
      orders: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        nodes: z.array(z.unknown()),
      }),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string(), extensions: z.record(z.string(), z.unknown()).optional() })).optional(),
  extensions: z
    .object({
      cost: z
        .object({
          throttleStatus: z.object({ maximumAvailable: z.number(), currentlyAvailable: z.number(), restoreRate: z.number() }),
        })
        .partial()
        .optional(),
    })
    .partial()
    .optional(),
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
