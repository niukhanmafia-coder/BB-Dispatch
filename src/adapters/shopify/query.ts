/**
 * Admin GraphQL queries. Field names were checked against the Admin GraphQL schema
 * (Order, LineItem, Refund/RefundLineItem, Fulfillment, AppInstallation). Customer name,
 * email and full address are not requested; address1/phone are read only to compute a
 * "shipping details present" boolean and are never stored.
 */
export const IDENTITY_QUERY = /* GraphQL */ `
  query Identity {
    shop { name myshopifyDomain currencyCode ianaTimezone }
    currentAppInstallation { accessScopes { handle } }
  }
`;

export const ORDERS_QUERY = /* GraphQL */ `
  query Orders($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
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
        lineItems(first: 50) {
          pageInfo { hasNextPage }
          nodes {
            id
            sku
            name
            quantity
            currentQuantity
            unfulfilledQuantity
            requiresShipping
            variant { id }
            originalUnitPriceSet { shopMoney { amount currencyCode } }
            sellingPlan { name }
            customAttributes { key value }
            lineItemGroup { variantSku }
          }
        }
        refunds {
          createdAt
          refundLineItems(first: 50) { nodes { quantity restockType lineItem { id } } }
        }
        fulfillments {
          id
          status
          createdAt
          trackingInfo { company number }
          fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } }
        }
      }
    }
  }
`;
