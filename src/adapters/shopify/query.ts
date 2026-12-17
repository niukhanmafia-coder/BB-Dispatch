/**
 * Admin GraphQL queries. Field names were checked against the Admin GraphQL schema
 * (Order, LineItem, Refund/RefundLineItem, Fulfillment, AppInstallation). Fulfillment
 * displayStatus / inTransitAt / deliveredAt / estimatedDeliveryAt are read (queries only) so
 * delivery progress of AWBs made by a carrier app in Shopify (KSA: GeoHaul) is known. Customer name,
 * email and full address are not requested; address1/phone are read only to compute a
 * "shipping details present" boolean and are never stored.
 *
 * Query cost (./cost.ts): the list query asks for at most LIST_NESTED lines/refund lines/
 * fulfillment lines per order so a page of several orders stays under Shopify's 1,000-point
 * single-query limit. An order with more than that is re-read on its own with ORDER_QUERY
 * (up to FULL_NESTED each), so nothing is cut short in the common case.
 *
 * The list query reads `edges { cursor node }` (not `nodes`) so a page can be saved up to
 * any order inside it: when the run's time runs out while re-reading large orders, the
 * orders read so far are kept and the next run continues from the last one's cursor.
 */
import { estimateQueryCost, maxPageSizeFor, SHOPIFY_SINGLE_QUERY_LIMIT } from "./cost";

export const IDENTITY_QUERY = /* GraphQL */ `
  query Identity {
    shop { name myshopifyDomain currencyCode ianaTimezone }
    currentAppInstallation { accessScopes { handle } }
  }
`;

const orderFields = (nested: number) => /* GraphQL */ `
        id
        name
        createdAt
        updatedAt
        processedAt
        test
        cancelledAt
        cancelReason
        displayFinancialStatus
        displayFulfillmentStatus
        paymentGatewayNames
        tags
        customAttributes { key value }
        shippingAddress { countryCodeV2 city address1 phone }
        transactions { kind status processedAt }
        lineItems(first: ${nested}) {
          pageInfo { hasNextPage }
          nodes {
            id
            sku
            name
            quantity
            currentQuantity
            unfulfilledQuantity
            requiresShipping
            originalUnitPriceSet { shopMoney { amount currencyCode } }
            sellingPlan { name }
            customAttributes { key value }
            lineItemGroup { variantSku }
          }
        }
        refunds {
          createdAt
          refundLineItems(first: ${nested}) { pageInfo { hasNextPage } nodes { quantity restockType lineItem { id } } }
        }
        fulfillments {
          id
          status
          createdAt
          displayStatus
          inTransitAt
          deliveredAt
          estimatedDeliveryAt
          trackingInfo { company number }
          fulfillmentLineItems(first: ${nested}) { pageInfo { hasNextPage } nodes { quantity lineItem { id } } }
        }
`;

/**
 * Nested page size in the list query, and in the single-order re-read. Small on purpose: it
 * sets the cost of every order on a list page (about 2.3× more orders per call at 4 than at
 * 10). An order with more lines, refund lines or fulfilment lines is re-read on its own with
 * FULL_NESTED, so nothing is cut short.
 */
export const LIST_NESTED = 4;
export const FULL_NESTED = 50;

export const ORDERS_QUERY = /* GraphQL */ `
  query Orders($first: Int!, $after: String, $query: String, $reverse: Boolean) {
    orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: $reverse) {
      pageInfo { hasNextPage endCursor }
      edges {
        cursor
        node {${orderFields(LIST_NESTED)}        }
      }
    }
  }
`;

/** Several orders by ID (re-check of open orders), with the list query's nested sizes. */
export const ORDERS_BY_ID_QUERY = /* GraphQL */ `
  query OrdersById($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order {${orderFields(LIST_NESTED)}      }
    }
  }
`;

export const ORDER_QUERY = /* GraphQL */ `
  query Order($id: ID!) {
    order(id: $id) {${orderFields(FULL_NESTED)}    }
  }
`;

/** Keep a margin under the hard limit: Shopify may price some fields above the defaults. */
export const COST_TARGET = Math.floor(SHOPIFY_SINGLE_QUERY_LIMIT * 0.95);
/** Largest list page whose conservative cost estimate stays under COST_TARGET. */
export const ORDERS_PAGE_SIZE = maxPageSizeFor(ORDERS_QUERY, "first", COST_TARGET);
/** Hard cap for the adaptive page size (when Shopify reports a lower real cost). */
export const ORDERS_PAGE_SIZE_MAX = 50;
export const ORDER_QUERY_COST = estimateQueryCost(ORDER_QUERY);

/**
 * Shopify order search strings (https://shopify.dev/docs/api/usage/search-syntax and the
 * `query` argument of the Admin GraphQL `orders` query). Dates must be quoted; terms
 * separated by a space must all match (implicit AND):
 *  - placed in the operations window: created_at:>='2026-09-15T20:00:00.000Z'
 *  - changed since the watermark:     updated_at:>='2026-12-14T06:00:00.000Z'
 * Every pass is floored at the operations window (src/domain/window.ts): orders placed before
 * it are never read, so they are never imported (owner's rule: last 90 days only).
 */
export function buildOrdersSearch(args: { updatedSince: Date | null; createdSince?: Date | null }): string | null {
  const parts: string[] = [];
  if (args.createdSince) parts.push(`created_at:>='${args.createdSince.toISOString()}'`);
  if (args.updatedSince) parts.push(`updated_at:>='${args.updatedSince.toISOString()}'`);
  return parts.length ? parts.join(" ") : null;
}
