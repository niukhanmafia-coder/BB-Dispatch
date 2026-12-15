/**
 * Base configuration: stores, warehouses, carrier accounts, lanes, calendars, catalog,
 * bundle component map and carrier status mappings. Used by the seed for both demo and
 * live setups. SKUs other than BRZ0103/BRZ0190 are PLACEHOLDERS — replace them with the
 * real Baby Brezza SKUs, values and HS codes in Settings before the pilot.
 */
import type * as s from "@/db/schema";
import { DEFAULT_GEOHAUL_CALENDAR, DEFAULT_SMSA_CALENDAR } from "@/domain/calendar";
import { shopifyStatusMappings } from "@/domain/shopify-fulfillment-status";

export const STORES: (typeof s.stores.$inferInsert)[] = [
  // Store business rules live in these columns (and in carrier_accounts / lanes), not in code:
  // ME = UAE store shipping with SMSA from Dubai; KSA = Saudi store shipping with GeoHaul (or SMSA KSA) from Riyadh.
  { id: "me", name: "Baby Brezza ME", currency: "AED", orderPrefix: "#", country: "AE", countryLabel: "UAE", timezone: "Asia/Dubai", defaultWarehouseId: "dxb", defaultCarrierAccountId: "smsa-uae", defaultCarrier: "smsa", sortOrder: 0 },
  { id: "ksa", name: "Baby Brezza KSA", currency: "SAR", orderPrefix: "#", country: "SA", countryLabel: "Saudi", timezone: "Asia/Riyadh", defaultWarehouseId: "ruh", defaultCarrierAccountId: "geohaul-ksa", defaultCarrier: "geohaul", sortOrder: 1 },
];

export const WAREHOUSES: (typeof s.warehouses.$inferInsert)[] = [
  { id: "dxb", name: "Dubai warehouse", country: "AE", timezone: "Asia/Dubai" },
  { id: "ruh", name: "Riyadh warehouse", country: "SA", timezone: "Asia/Riyadh" },
];

export const CARRIER_ACCOUNTS: (typeof s.carrierAccounts.$inferInsert)[] = [
  { id: "smsa-uae", carrier: "smsa", label: "SMSA · UAE account", warehouseId: "dxb", storeIds: ["me"], referencePrefixes: { me: "ME-" } },
  // ME orders shipping to Saudi Arabia are dispatched from Riyadh on the KSA SMSA account.
  { id: "smsa-ksa", carrier: "smsa", label: "SMSA · KSA account", warehouseId: "ruh", storeIds: ["ksa", "me"], referencePrefixes: { ksa: "KSA-", me: "ME-" } },
  { id: "geohaul-ksa", carrier: "geohaul", label: "GeoHaul · KSA", warehouseId: "ruh", storeIds: ["ksa"], referencePrefixes: { ksa: "KSA-" } },
];

export const LANES: (typeof s.lanes.$inferInsert)[] = [
  { id: "smsa-uae:AE", carrierAccountId: "smsa-uae", warehouseId: "dxb", destinationCountry: "AE", label: "SMSA · Dubai WH → UAE" },
  { id: "smsa-uae:OM", carrierAccountId: "smsa-uae", warehouseId: "dxb", destinationCountry: "OM", label: "SMSA · Dubai WH → Oman", requiresConsigneeId: true },
  { id: "smsa-uae:KW", carrierAccountId: "smsa-uae", warehouseId: "dxb", destinationCountry: "KW", label: "SMSA · Dubai WH → Kuwait" },
  { id: "smsa-uae:BH", carrierAccountId: "smsa-uae", warehouseId: "dxb", destinationCountry: "BH", label: "SMSA · Dubai WH → Bahrain" },
  { id: "smsa-uae:QA", carrierAccountId: "smsa-uae", warehouseId: "dxb", destinationCountry: "QA", label: "SMSA · Dubai WH → Qatar" },
  { id: "smsa-ksa:SA", carrierAccountId: "smsa-ksa", warehouseId: "ruh", destinationCountry: "SA", label: "SMSA · Riyadh WH → Saudi Arabia" },
  { id: "geohaul-ksa:SA", carrierAccountId: "geohaul-ksa", warehouseId: "ruh", destinationCountry: "SA", label: "GeoHaul · Riyadh WH → Saudi Arabia" },
];

export const CALENDARS: Omit<typeof s.carrierCalendars.$inferInsert, "id">[] = [
  { carrierAccountId: "smsa-uae", warehouseId: "dxb", version: 1, effectiveFrom: "2026-01-01", timezone: "Asia/Dubai", config: DEFAULT_SMSA_CALENDAR, verified: true, notes: "Current SMSA SOP: 10:00 Mon–Sat, 15:00 Mon–Fri, 16:00 cutoff, Sunday closed. Saturday cutoff time to confirm." },
  { carrierAccountId: "smsa-ksa", warehouseId: "ruh", version: 1, effectiveFrom: "2026-01-01", timezone: "Asia/Dubai", config: DEFAULT_SMSA_CALENDAR, verified: true, notes: "Dispatch operates on Dubai time per SOP. Saturday cutoff time to confirm." },
  { carrierAccountId: "geohaul-ksa", warehouseId: "ruh", version: 1, effectiveFrom: "2026-01-01", timezone: "Asia/Dubai", config: DEFAULT_GEOHAUL_CALENDAR, verified: false, notes: "PLACEHOLDER — GeoHaul pickup days/cutoff not confirmed. Verify before relying on GeoHaul deadlines." },
];

export const SKUS: (typeof s.skus.$inferInsert)[] = [
  { sku: "BRZ0103", title: "Bottle Washer Pro – White", category: "washer", hsCode: "8422.11", countryOfOrigin: "CN", standaloneValue: { AED: "1199.00", SAR: "1199.00", KWD: "99.000" } },
  { sku: "BRZ0190", title: "Bottle Washer Pro – Black", category: "washer", hsCode: "8422.11", countryOfOrigin: "CN", standaloneValue: { AED: "1199.00", SAR: "1199.00", KWD: "99.000" } },
  { sku: "FPA-0001", title: "Formula Pro Advanced (placeholder SKU)", category: "formula_maker", hsCode: "8516.79", countryOfOrigin: "CN", standaloneValue: { AED: "999.00", SAR: "999.00", KWD: "82.000" } },
  { sku: "TAB-0001", title: "Bottle Washer Pro Tablets (placeholder SKU)", category: "consumable", hsCode: "3402.20", countryOfOrigin: "CN", standaloneValue: { AED: "79.00", SAR: "79.00", KWD: "6.500" } },
  { sku: "STR-0001", title: "Sterilizer Dryer (placeholder SKU)", category: "other", hsCode: "8516.79", countryOfOrigin: "CN", standaloneValue: { AED: "599.00", SAR: "599.00", KWD: "49.000" } },
  { sku: "FDM-0001", title: "One Step Food Maker (placeholder SKU)", category: "other", hsCode: "8509.40", countryOfOrigin: "CN", standaloneValue: { AED: "549.00", SAR: "549.00", KWD: "45.000" } },
  { sku: "BND-FPA-BWP-W", title: "FPA + Bottle Washer Pro White bundle (placeholder)", category: "bundle", isPhysical: false },
  { sku: "BND-FPA-BWP-B", title: "FPA + Bottle Washer Pro Black bundle (placeholder)", category: "bundle", isPhysical: false },
  { sku: "BND-BWP-TAB-W", title: "Bottle Washer Pro White + Tablets bundle (placeholder)", category: "bundle", isPhysical: false },
  { sku: "BND-BWP-TAB-B", title: "Bottle Washer Pro Black + Tablets bundle (placeholder)", category: "bundle", isPhysical: false },
];

export const BUNDLES: Omit<typeof s.bundleComponents.$inferInsert, "id">[] = [
  { parentSku: "BND-FPA-BWP-W", componentSku: "FPA-0001", qtyPerUnit: 1, policy: "fpa_washer_split" },
  { parentSku: "BND-FPA-BWP-W", componentSku: "BRZ0103", qtyPerUnit: 1, policy: "fpa_washer_split" },
  { parentSku: "BND-FPA-BWP-B", componentSku: "FPA-0001", qtyPerUnit: 1, policy: "fpa_washer_split" },
  { parentSku: "BND-FPA-BWP-B", componentSku: "BRZ0190", qtyPerUnit: 1, policy: "fpa_washer_split" },
  { parentSku: "BND-BWP-TAB-W", componentSku: "BRZ0103", qtyPerUnit: 1, policy: "partial_release" },
  { parentSku: "BND-BWP-TAB-W", componentSku: "TAB-0001", qtyPerUnit: 1, policy: "partial_release" },
  { parentSku: "BND-BWP-TAB-B", componentSku: "BRZ0190", qtyPerUnit: 1, policy: "partial_release" },
  { parentSku: "BND-BWP-TAB-B", componentSku: "TAB-0001", qtyPerUnit: 1, policy: "partial_release" },
];

/**
 * SMSA mappings observed in third-party integrations — UNVERIFIED. The pickup/acceptance
 * code is not publicly documented and must come from SMSA's /api/track/statuslookup.
 */
export const LIVE_STATUS_MAPPINGS: Omit<typeof s.statusMappings.$inferInsert, "id">[] = [
  { carrier: "smsa", rawCode: "BLANK", mappedStatus: "label_created", verified: false, source: "Third-party SMSA client: blank ScanType = 'Shipment Is Not Received Yet From Shipper'" },
  { carrier: "smsa", rawCode: "DEX09", mappedStatus: "delivered", verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa", rawCode: "POD", mappedStatus: "delivered", verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa", rawCode: "RTO", mappedStatus: "returned", verified: false, source: "Third-party SMSA client (return in progress)" },
  { carrier: "smsa", rawCode: "DEX14", mappedStatus: "returned", verified: false, source: "Third-party SMSA client (return in progress)" },
  { carrier: "smsa", rawCode: "RTS", mappedStatus: "returned", verified: false, source: "Third-party SMSA client (return completed)" },
  { carrier: "smsa", rawCode: "SMS", mappedStatus: "notification", verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa", rawCode: "ADV", mappedStatus: "notification", verified: false, source: "Third-party SMSA client" },
  // GeoHaul has no API here: its progress is Shopify's fulfilment status (src/domain/shopify-fulfillment-status.ts).
  ...shopifyStatusMappings("geohaul"),
];

/** Demo-only codes used by the synthetic fixtures. Marked verified ONLY inside demo data. */
export const DEMO_STATUS_MAPPINGS: Omit<typeof s.statusMappings.$inferInsert, "id">[] = [
  { carrier: "smsa", rawCode: "BLANK", mappedStatus: "label_created", verified: true, source: "DEMO fixture" },
  { carrier: "smsa", rawCode: "PU", mappedStatus: "picked_up", verified: true, source: "DEMO fixture code — real pickup code must come from SMSA status lookup" },
  { carrier: "smsa", rawCode: "AF", mappedStatus: "in_transit", verified: true, source: "DEMO fixture code" },
  { carrier: "smsa", rawCode: "OFD", mappedStatus: "out_for_delivery", verified: true, source: "DEMO fixture code" },
  { carrier: "smsa", rawCode: "DEX09", mappedStatus: "delivered", verified: true, source: "DEMO fixture (third-party client meaning)" },
  { carrier: "smsa", rawCode: "DEX03", mappedStatus: "delivery_failed", verified: true, source: "DEMO fixture code" },
  { carrier: "smsa", rawCode: "RTO", mappedStatus: "returned", verified: true, source: "DEMO fixture (third-party client meaning)" },
  { carrier: "smsa", rawCode: "SMS", mappedStatus: "notification", verified: true, source: "DEMO fixture" },
  { carrier: "geohaul", rawCode: "GH-CREATED", mappedStatus: "label_created", verified: true, source: "DEMO placeholder — GeoHaul codes undocumented" },
  { carrier: "geohaul", rawCode: "GH-PICKED", mappedStatus: "picked_up", verified: true, source: "DEMO placeholder — GeoHaul codes undocumented" },
  { carrier: "geohaul", rawCode: "GH-TRANSIT", mappedStatus: "in_transit", verified: true, source: "DEMO placeholder" },
  { carrier: "geohaul", rawCode: "GH-DELIVERED", mappedStatus: "delivered", verified: true, source: "DEMO placeholder" },
  { carrier: "geohaul", rawCode: "GH-COLLECT-REQ", mappedStatus: "label_created", verified: false, source: "DEMO placeholder — unverified: consignment creation is NOT pickup" },
  ...shopifyStatusMappings("geohaul"),
];

export const CONNECTIONS: (typeof s.sourceConnections.$inferInsert)[] = [
  { id: "shopify-me", kind: "shopify", label: "Shopify · Baby Brezza ME", storeId: "me", staleAfterMinutes: 90 },
  { id: "shopify-ksa", kind: "shopify", label: "Shopify · Baby Brezza KSA", storeId: "ksa", staleAfterMinutes: 90 },
  { id: "smsa-uae", kind: "smsa", label: "SMSA · UAE account", carrierAccountId: "smsa-uae", staleAfterMinutes: 120 },
  { id: "smsa-ksa", kind: "smsa", label: "SMSA · KSA account", carrierAccountId: "smsa-ksa", staleAfterMinutes: 120 },
  { id: "geohaul-ksa", kind: "geohaul", label: "GeoHaul · KSA", carrierAccountId: "geohaul-ksa", staleAfterMinutes: 180 },
  { id: "warehouse", kind: "warehouse", label: "Warehouse records (ledger, manifests, notices)", staleAfterMinutes: 1440 },
];
