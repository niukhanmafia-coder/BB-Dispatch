/**
 * SYNTHETIC demo dataset. No real customers, orders, AWBs or personal data. Order numbers,
 * AWBs and non-washer SKUs are invented. Data is anchored to the seed time so "due today"
 * and "overdue" queues are meaningful whenever the demo is reset.
 *
 * Shopify orders are produced in Admin GraphQL shape and SMSA shipments in SMSA tracking
 * shape, so the demo exercises the same schema validation and normalizers as live sync.
 *
 * The washer cohort mirrors the structure of the ledger snapshot in the rollout deck
 * (26 rows: 4 White / 22 Black; 23 booked, 2 declared-value holds, 1 refund hold) but every
 * row is invented. It deliberately includes discrepancies the ledger alone cannot show.
 */
import type { NormalizedShipment } from "@/adapters/types";
import { normalizeSmsaShipment, type SmsaShipment } from "@/adapters/smsa/adapter";
import { DEFAULT_SMSA_CALENDAR, isWorkingDay, type CalendarVersion } from "@/domain/calendar";
import { addDays, localDate, zonedToUtc } from "@/domain/time";

const TZ = "Asia/Dubai";
const SMSA_CAL: CalendarVersion = { id: 0, version: 1, effectiveFrom: "2000-01-01", timezone: TZ, config: DEFAULT_SMSA_CALENDAR, verified: true };

export interface ManifestRow {
  carrierAccountId: string;
  awb: string;
  pieceId: string;
  storeId: string;
  orderNumber: string;
  sku: string;
  qty: number;
  declaredValue?: string;
  declaredCurrency?: string;
  packedAt?: Date;
}
export interface DemoSplit {
  storeId: string;
  orderNumber: string;
  bundleSku: string;
  shipNow: { componentSku: string; qty: number }[];
  reason: string;
  awb: string | null;
  at: Date;
}
export interface DemoData {
  anchor: Date;
  shopify: { me: unknown[]; ksa: unknown[] };
  carriers: Record<"smsa-uae" | "smsa-ksa" | "geohaul-ksa", NormalizedShipment[]>;
  manifest: ManifestRow[];
  ledgerCsv: string;
  splits: DemoSplit[];
  holds: { storeId: string; orderNumber: string; sku: string | null; reasonCode: string; reason: string; at: Date }[];
  stockNotices: { sku: string; warehouseId: string; kind: "out_of_stock" | "restock"; qty: number | null; effectiveAt: Date; active: boolean; notes: string }[];
  preorderEtas: { storeId: string; orderNumber: string; sku: string; original: string | null; current: string | null; reason: string }[];
  preorderReleases: { storeId: string; orderNumber: string; sku: string; at: Date }[];
  referenceOnlyAwbs: string[];
  /** 14-day trend history: packed per person through the production paths (not the manifest). */
  history: { storeId: "me" | "ksa"; orderNumber: string; sku: string; awb: string; carrierAccountId: string; bookedAt: Date; packer: "omar" | "priya" | "faisal" }[];
  /** Example "Send to ALEX" requests (inserted directly; demo only). */
  openclawRequests: { at: Date; notify: "demo"; items: { storeId: "me" | "ksa"; orderNumber: string; status: "pending" | "processed"; awb?: string; resultAt?: Date }[] }[];
}

interface L {
  sku: string;
  qty: number;
  current?: number;
  price: string;
  preorder?: boolean;
}
interface F {
  awb: string;
  /** More tracking numbers on the same fulfilment (several boxes, one AWB each). */
  moreAwbs?: string[];
  /** "Other": a carrier app that names no known carrier (KSA: GeoHaul, the store's default). */
  company: "SMSA" | "GeoHaul" | "Other";
  at: Date;
  lines: { idx: number; qty: number }[];
  /** Shopify Fulfillment.displayStatus / inTransitAt / deliveredAt (GeoHaul's progress in Shopify). */
  displayStatus?: string;
  inTransitAt?: Date;
  deliveredAt?: Date;
}

export function buildDemo(anchorIn: Date): DemoData {
  const anchor = new Date(Math.floor(anchorIn.getTime() / 60000) * 60000);
  const today = localDate(anchor, TZ);
  const clamp = (d: Date) => (d.getTime() > anchor.getTime() - 5 * 60000 ? new Date(anchor.getTime() - 5 * 60000) : d);
  const at = (dayOffset: number, hhmm: string) => clamp(zonedToUtc(addDays(today, dayOffset), hhmm, TZ));
  const workingDayBack = (n: number) => {
    let d = today;
    let k = 0;
    while (k < n) {
      d = addDays(d, -1);
      if (isWorkingDay(SMSA_CAL, d)) k++;
    }
    return d;
  };
  const atDate = (date: string, hhmm: string) => clamp(zonedToUtc(date, hhmm, TZ));

  const shopify = { me: [] as unknown[], ksa: [] as unknown[] };
  const smsaUae: SmsaShipment[] = [];
  const smsaKsa: SmsaShipment[] = [];
  const geohaul: NormalizedShipment[] = [];
  const extraUae: NormalizedShipment[] = [];
  const manifest: ManifestRow[] = [];
  const splits: DemoSplit[] = [];
  const holds: DemoData["holds"] = [];
  const preorderEtas: DemoData["preorderEtas"] = [];
  const preorderReleases: DemoData["preorderReleases"] = [];
  const storeNum = { me: 1, ksa: 2 } as const;
  const currency = { me: "AED", ksa: "SAR" } as const;

  function order(o: {
    store: "me" | "ksa";
    num: number;
    created: Date;
    country: string;
    city: string;
    lines: L[];
    fin?: string;
    cod?: boolean;
    codApproved?: boolean;
    fulfillments?: F[];
    refunds?: { at: Date; lines: { idx: number; qty: number }[] }[];
    cancelled?: Date | null;
    attrs?: { key: string; value: string }[];
    tags?: string[];
    test?: boolean;
    paidAt?: Date;
  }) {
    const sn = storeNum[o.store];
    const lineId = (i: number) => `gid://shopify/LineItem/${sn}${String(o.num).padStart(5, "0")}${i}`;
    const fulfilled = new Map<number, number>();
    for (const f of o.fulfillments ?? []) for (const l of f.lines) fulfilled.set(l.idx, (fulfilled.get(l.idx) ?? 0) + l.qty);
    const fin = o.fin ?? (o.cod ? "PENDING" : "PAID");
    const paidAt = o.paidAt ?? new Date(o.created.getTime() + 4 * 60000);
    const times = [o.created, paidAt, ...(o.fulfillments ?? []).flatMap((f) => [f.at, ...(f.inTransitAt ? [f.inTransitAt] : []), ...(f.deliveredAt ? [f.deliveredAt] : [])]), ...(o.refunds ?? []).map((r) => r.at), ...(o.cancelled ? [o.cancelled] : [])];
    const updatedAt = new Date(Math.max(...times.map((t) => t.getTime())));
    const node = {
      id: `gid://shopify/Order/${sn}${String(o.num).padStart(7, "0")}`,
      name: `#${o.num}`,
      createdAt: o.created.toISOString(),
      updatedAt: updatedAt.toISOString(),
      processedAt: o.created.toISOString(),
      test: !!o.test,
      cancelledAt: o.cancelled ? o.cancelled.toISOString() : null,
      cancelReason: o.cancelled ? "CUSTOMER" : null,
      displayFinancialStatus: fin,
      displayFulfillmentStatus: "UNFULFILLED",
      paymentGatewayNames: o.cod ? ["Cash on Delivery (COD)"] : ["shopify_payments"],
      tags: [...(o.tags ?? []), ...(o.codApproved ? ["cod-approved"] : [])],
      customAttributes: o.attrs ?? [],
      shippingAddress: { countryCodeV2: o.country, city: o.city, address1: "Synthetic address 1", phone: "+000000000" },
      transactions: fin === "PAID" || fin === "PARTIALLY_REFUNDED" || fin === "REFUNDED" ? [{ kind: "SALE", status: "SUCCESS", processedAt: paidAt.toISOString() }] : [],
      lineItems: {
        pageInfo: { hasNextPage: false },
        nodes: o.lines.map((l, i) => {
          const current = l.current ?? l.qty;
          return {
            id: lineId(i),
            sku: l.sku,
            name: l.sku,
            quantity: l.qty,
            currentQuantity: current,
            unfulfilledQuantity: Math.max(0, current - (fulfilled.get(i) ?? 0)),
            requiresShipping: true,
            variant: { id: `gid://shopify/ProductVariant/${l.sku}` },
            originalUnitPriceSet: { shopMoney: { amount: l.price, currencyCode: currency[o.store] } },
            sellingPlan: l.preorder ? { name: "Pre-order" } : null,
            customAttributes: [],
            lineItemGroup: null,
          };
        }),
      },
      refunds: (o.refunds ?? []).map((r) => ({
        createdAt: r.at.toISOString(),
        refundLineItems: { nodes: r.lines.map((l) => ({ quantity: l.qty, restockType: "CANCEL", lineItem: { id: lineId(l.idx) } })) },
      })),
      fulfillments: (o.fulfillments ?? []).map((f, i) => ({
        id: `gid://shopify/Fulfillment/${sn}${o.num}${i}`,
        status: "SUCCESS",
        createdAt: f.at.toISOString(),
        ...(f.displayStatus ? { displayStatus: f.displayStatus, inTransitAt: f.inTransitAt?.toISOString() ?? null, deliveredAt: f.deliveredAt?.toISOString() ?? null, estimatedDeliveryAt: null } : {}),
        trackingInfo: [f.awb, ...(f.moreAwbs ?? [])].map((number) => ({ company: f.company, number })),
        fulfillmentLineItems: { nodes: f.lines.map((l) => ({ quantity: l.qty, lineItem: { id: lineId(l.idx) } })) },
      })),
    };
    const allFulfilled = node.lineItems.nodes.every((n) => n.unfulfilledQuantity === 0);
    const anyFulfilled = (o.fulfillments ?? []).length > 0;
    node.displayFulfillmentStatus = allFulfilled ? "FULFILLED" : anyFulfilled ? "PARTIALLY_FULFILLED" : "UNFULFILLED";
    shopify[o.store].push(node);
  }

  const fmtLocal = (d: Date, offsetH: number) => new Date(d.getTime() + offsetH * 3600000).toISOString().slice(0, 19).replace("T", " ");
  function smsa(account: "uae" | "ksa", awb: string, ref: string, scans: { code: string; desc: string; at: Date; city: string }[], dest: string) {
    const off = account === "uae" ? 4 : 3;
    const raw: SmsaShipment = {
      AWB: awb,
      Reference: ref,
      Pieces: 1,
      DesinationCountry: dest,
      Scans: [...scans].sort((a, b) => b.at.getTime() - a.at.getTime()).map((s) => ({ ScanType: s.code === "BLANK" ? "" : s.code, ScanDescription: s.desc, ScanDateTime: fmtLocal(s.at, off), ScanTimeZone: `+0${off}:00`, City: s.city })),
    };
    (account === "uae" ? smsaUae : smsaKsa).push(raw);
  }
  const created = (at: Date) => ({ code: "BLANK", desc: "Shipment Is Not Received Yet From Shipper", at, city: "" });
  const pu = (at: Date, city: string) => ({ code: "PU", desc: "Picked up from shipper", at, city });
  const af = (at: Date, city: string) => ({ code: "AF", desc: "Arrived at facility", at, city });
  const dlv = (at: Date, city: string) => ({ code: "DEX09", desc: "Delivered", at, city });

  // ------------------------------------------------------------------ ME scenarios
  // #1001 FPA + White bundle — FPA shipped alone with exception recorded first; washer owed.
  const t1001 = at(-12, "11:00");
  order({ store: "me", num: 1001, created: t1001, country: "AE", city: "Dubai", lines: [{ sku: "BND-FPA-BWP-W", qty: 1, price: "1899.00" }], fulfillments: [{ awb: "2901001000", company: "SMSA", at: at(-11, "10:20"), lines: [{ idx: 0, qty: 1 }] }] });
  splits.push({ storeId: "me", orderNumber: "#1001", bundleSku: "BND-FPA-BWP-W", shipNow: [{ componentSku: "FPA-0001", qty: 1 }], reason: "White washer out of stock — approved FPA-only dispatch", awb: "2901001000", at: at(-11, "09:50") });
  smsa("uae", "2901001000", "ME-1001", [created(at(-11, "10:15")), pu(at(-11, "15:10"), "Dubai"), af(at(-10, "08:00"), "Dubai"), dlv(at(-10, "14:00"), "Dubai")], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901001000", pieceId: "", storeId: "me", orderNumber: "#1001", sku: "FPA-0001", qty: 1, declaredValue: "999.00", declaredCurrency: "AED" });

  // #1002 FPA + White — Shopify fulfilled but NO owed-washer exception recorded → review.
  order({ store: "me", num: 1002, created: at(-9, "13:00"), country: "AE", city: "Sharjah", lines: [{ sku: "BND-FPA-BWP-W", qty: 1, price: "1899.00" }], fulfillments: [{ awb: "2901002000", company: "SMSA", at: at(-8, "10:30"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901002000", "ME-1002", [created(at(-8, "10:25")), pu(at(-8, "15:30"), "Dubai"), dlv(at(-7, "12:00"), "Sharjah")], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901002000", pieceId: "", storeId: "me", orderNumber: "#1002", sku: "FPA-0001", qty: 1, declaredValue: "999.00", declaredCurrency: "AED" });

  // #1003 Kuwait FPA + Black — exception recorded, but AWB declares the bundle value; no pickup yet.
  order({ store: "me", num: 1003, created: at(-2, "18:00"), country: "KW", city: "Kuwait City", lines: [{ sku: "BND-FPA-BWP-B", qty: 1, price: "1899.00" }], fulfillments: [{ awb: "2901003000", company: "SMSA", at: atDate(workingDayBack(1), "10:40"), lines: [{ idx: 0, qty: 1 }] }] });
  splits.push({ storeId: "me", orderNumber: "#1003", bundleSku: "BND-FPA-BWP-B", shipNow: [{ componentSku: "FPA-0001", qty: 1 }], reason: "Black washer out of stock — FPA-only dispatch", awb: "2901003000", at: atDate(workingDayBack(1), "10:20") });
  smsa("uae", "2901003000", "ME-1003", [created(atDate(workingDayBack(1), "10:35"))], "KW");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901003000", pieceId: "", storeId: "me", orderNumber: "#1003", sku: "FPA-0001", qty: 1, declaredValue: "1899.00", declaredCurrency: "AED" });

  // #1004 Washer White + tablets — tablets shipped first; Shopify parent line correctly unfulfilled.
  order({ store: "me", num: 1004, created: at(-6, "09:30"), country: "AE", city: "Abu Dhabi", lines: [{ sku: "BND-BWP-TAB-W", qty: 1, price: "1249.00" }] });
  splits.push({ storeId: "me", orderNumber: "#1004", bundleSku: "BND-BWP-TAB-W", shipNow: [{ componentSku: "TAB-0001", qty: 1 }], reason: "Tablets available; washer out of stock", awb: "2901004000", at: at(-5, "09:40") });
  smsa("uae", "2901004000", "ME-1004", [created(at(-5, "10:05")), pu(at(-5, "15:20"), "Dubai"), dlv(at(-4, "13:00"), "Abu Dhabi")], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901004000", pieceId: "", storeId: "me", orderNumber: "#1004", sku: "TAB-0001", qty: 1, declaredValue: "79.00", declaredCurrency: "AED" });

  // #1005 Washer Black + tablets — Shopify wrongly marked the bundle fulfilled → review (no FPA exception).
  order({ store: "me", num: 1005, created: at(-7, "16:00"), country: "AE", city: "Dubai", lines: [{ sku: "BND-BWP-TAB-B", qty: 1, price: "1249.00" }], fulfillments: [{ awb: "2901005000", company: "SMSA", at: at(-6, "10:10"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901005000", "ME-1005", [created(at(-6, "10:05")), pu(at(-6, "15:40"), "Dubai")], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901005000", pieceId: "", storeId: "me", orderNumber: "#1005", sku: "TAB-0001", qty: 1 });

  // #1006 Oman — consignee ID missing. #1007 Oman — consignee ID present (value never stored).
  order({ store: "me", num: 1006, created: at(-1, "12:00"), country: "OM", city: "Muscat", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }] });
  order({ store: "me", num: 1007, created: at(-1, "12:30"), country: "OM", city: "Sohar", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], attrs: [{ key: "Consignee ID", value: "12345678" }] });

  // #1008 overdue (eligible 3 working days ago). #1009 due today. #1010 eligible today.
  order({ store: "me", num: 1008, created: atDate(workingDayBack(3), "11:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }, { sku: "FDM-0001", qty: 1, price: "549.00" }] });
  order({ store: "me", num: 1009, created: atDate(workingDayBack(1), "14:00"), country: "AE", city: "Ajman", lines: [{ sku: "STR-0001", qty: 2, price: "599.00" }] });
  order({ store: "me", num: 1010, created: at(0, "09:15"), country: "BH", city: "Manama", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }] });

  // #1011 COD not approved; #1012 COD approved.
  order({ store: "me", num: 1011, created: at(-1, "16:00"), country: "AE", city: "Al Ain", cod: true, lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }] });
  order({ store: "me", num: 1012, created: at(-1, "16:30"), country: "AE", city: "Dubai", cod: true, codApproved: true, lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }] });

  // #1013 ME store → Saudi Arabia, dispatched from Riyadh on the KSA SMSA account.
  order({ store: "me", num: 1013, created: atDate(workingDayBack(2), "10:00"), country: "SA", city: "Jeddah", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "3101013000", company: "SMSA", at: atDate(workingDayBack(1), "09:00"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3101013000", "ME-1013", [created(atDate(workingDayBack(1), "08:55")), pu(atDate(workingDayBack(1), "14:30"), "Riyadh")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3101013000", pieceId: "", storeId: "me", orderNumber: "#1013", sku: "STR-0001", qty: 1 });

  // #1014 White washer ×2, one refunded with removal → one unit still legitimately owed.
  order({ store: "me", num: 1014, created: at(-20, "10:00"), country: "AE", city: "Dubai", fin: "PARTIALLY_REFUNDED", lines: [{ sku: "BRZ0103", qty: 2, current: 1, price: "1199.00" }], refunds: [{ at: at(-15, "12:00"), lines: [{ idx: 0, qty: 1 }] }] });
  // #1015 Black washer — fully refunded & canceled → not a dispatch instruction.
  order({ store: "me", num: 1015, created: at(-18, "10:00"), country: "AE", city: "Dubai", fin: "REFUNDED", lines: [{ sku: "BRZ0190", qty: 1, current: 0, price: "1199.00" }], refunds: [{ at: at(-16, "09:00"), lines: [{ idx: 0, qty: 1 }] }], cancelled: at(-16, "09:00") });

  // #1016 Sterilizer ×2 in a master AWB with two pieces; duplicated/out-of-order scans; manifest lists master AND pieces.
  order({ store: "me", num: 1016, created: atDate(workingDayBack(3), "09:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 2, price: "599.00" }], fulfillments: [{ awb: "2901016000", company: "SMSA", at: atDate(workingDayBack(2), "09:30"), lines: [{ idx: 0, qty: 2 }] }] });
  {
    const p = atDate(workingDayBack(2), "15:05");
    const d = atDate(workingDayBack(1), "11:00");
    const ev = (awb: string, piece: string, code: string, desc: string, when: Date) => ({ awb, pieceId: piece, rawCode: code, rawDescription: desc, occurredAt: when, sourceTimezone: "+04:00", sourceLocalTime: null, tzAssumed: false, location: "Dubai", sourceEventId: null });
    extraUae.push({ awb: "2901016000", pieceId: "", parentAwb: null, reference: "ME-1016", pieceCount: 2, bookedAt: atDate(workingDayBack(2), "09:25"), destinationCountry: "AE", declaredValue: null, declaredCurrency: null, events: [ev("2901016000", "", "DEX09", "Delivered", d), ev("2901016000", "", "PU", "Picked up from shipper", p)] });
    extraUae.push({ awb: "2901016001", pieceId: "1", parentAwb: "2901016000", reference: "ME-1016", pieceCount: null, bookedAt: null, destinationCountry: "AE", declaredValue: null, declaredCurrency: null, events: [ev("2901016001", "2901016001", "PU", "Picked up from shipper", p), ev("2901016001", "2901016001", "PU", "Picked up from shipper", p)] });
    extraUae.push({ awb: "2901016002", pieceId: "2", parentAwb: "2901016000", reference: "ME-1016", pieceCount: null, bookedAt: null, destinationCountry: "AE", declaredValue: null, declaredCurrency: null, events: [ev("2901016002", "2901016002", "PU", "Picked up from shipper", p)] });
    manifest.push({ carrierAccountId: "smsa-uae", awb: "2901016000", pieceId: "", storeId: "me", orderNumber: "#1016", sku: "STR-0001", qty: 2 });
    manifest.push({ carrierAccountId: "smsa-uae", awb: "2901016000", pieceId: "2901016001", storeId: "me", orderNumber: "#1016", sku: "STR-0001", qty: 1 });
    manifest.push({ carrierAccountId: "smsa-uae", awb: "2901016000", pieceId: "2901016002", storeId: "me", orderNumber: "#1016", sku: "STR-0001", qty: 1 });
  }

  // #1017 picked up on time, then a failed delivery → exception without erasing the handover.
  order({ store: "me", num: 1017, created: atDate(workingDayBack(3), "13:00"), country: "QA", city: "Doha", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }], fulfillments: [{ awb: "2901017000", company: "SMSA", at: atDate(workingDayBack(2), "10:00"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901017000", "ME-1017", [created(atDate(workingDayBack(2), "09:55")), pu(atDate(workingDayBack(2), "15:00"), "Dubai"), af(atDate(workingDayBack(1), "09:00"), "Doha"), { code: "DEX03", desc: "Delivery attempt failed — consignee not available", at: atDate(workingDayBack(1), "16:30"), city: "Doha" }], "QA");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901017000", pieceId: "", storeId: "me", orderNumber: "#1017", sku: "FDM-0001", qty: 1 });

  // Preorders: #1018 on track, #1019 no ETA, #1020 ETA passed, #1021 released yesterday.
  order({ store: "me", num: 1018, created: at(-4, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "BRZ0103", qty: 1, price: "1199.00", preorder: true }] });
  preorderEtas.push({ storeId: "me", orderNumber: "#1018", sku: "BRZ0103", original: addDays(today, 10), current: addDays(today, 10), reason: "Promised at sale" });
  order({ store: "me", num: 1019, created: at(-6, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "BRZ0190", qty: 1, price: "1199.00", preorder: true }] });
  order({ store: "me", num: 1020, created: at(-25, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00", preorder: true }] });
  preorderEtas.push({ storeId: "me", orderNumber: "#1020", sku: "FDM-0001", original: addDays(today, -10), current: addDays(today, -3), reason: "Supplier delay (revised once)" });
  order({ store: "me", num: 1021, created: at(-30, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00", preorder: true }] });
  preorderEtas.push({ storeId: "me", orderNumber: "#1021", sku: "STR-0001", original: addDays(today, -8), current: addDays(today, -1), reason: "Container arrival" });
  preorderReleases.push({ storeId: "me", orderNumber: "#1021", sku: "STR-0001", at: atDate(workingDayBack(1), "09:00") });

  // #1022 Shopify fulfilled with an AWB, but carrier only shows "label created".
  order({ store: "me", num: 1022, created: atDate(workingDayBack(2), "17:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "2901022000", company: "SMSA", at: atDate(workingDayBack(1), "11:00"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901022000", "ME-1022", [created(atDate(workingDayBack(1), "10:55"))], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901022000", pieceId: "", storeId: "me", orderNumber: "#1022", sku: "STR-0001", qty: 1 });

  // #1099 Shopify test order — excluded.
  order({ store: "me", num: 1099, created: at(-1, "10:00"), country: "AE", city: "Dubai", test: true, lines: [{ sku: "STR-0001", qty: 1, price: "1.00" }] });

  // Orphan AWB with a reference to a non-existent order.
  smsa("uae", "2909999999", "ME-9999", [created(at(-3, "10:00")), pu(at(-3, "15:00"), "Dubai")], "AE");

  // ------------------------------------------------------------------ KSA scenarios
  // #1001 (same number as ME #1001 — must never merge). FPA + Black, exception recorded, washer owed.
  order({ store: "ksa", num: 1001, created: at(-10, "12:00"), country: "SA", city: "Riyadh", lines: [{ sku: "BND-FPA-BWP-B", qty: 1, price: "1899.00" }], fulfillments: [{ awb: "3101001000", company: "SMSA", at: at(-9, "10:30"), lines: [{ idx: 0, qty: 1 }] }] });
  splits.push({ storeId: "ksa", orderNumber: "#1001", bundleSku: "BND-FPA-BWP-B", shipNow: [{ componentSku: "FPA-0001", qty: 1 }], reason: "Black washer out of stock — FPA-only dispatch", awb: "3101001000", at: at(-9, "10:00") });
  smsa("ksa", "3101001000", "KSA-1001", [created(at(-9, "10:25")), pu(at(-9, "15:10"), "Riyadh"), dlv(at(-8, "12:00"), "Riyadh")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3101001000", pieceId: "", storeId: "ksa", orderNumber: "#1001", sku: "FPA-0001", qty: 1, declaredValue: "999.00", declaredCurrency: "SAR" });
  // Ambiguous: KSA-account AWB whose bare reference "1001" exists in both stores.
  smsa("ksa", "3109999001", "1001", [created(at(-2, "10:00"))], "SA");

  order({ store: "ksa", num: 1002, created: atDate(workingDayBack(3), "10:30"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }] });
  order({ store: "ksa", num: 1003, created: atDate(workingDayBack(1), "12:00"), country: "SA", city: "Dammam", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }, { sku: "TAB-0001", qty: 3, price: "79.00" }] });
  order({ store: "ksa", num: 1004, created: at(0, "08:30"), country: "SA", city: "Riyadh", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }] });
  order({ store: "ksa", num: 1005, created: atDate(workingDayBack(2), "11:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "3101005000", company: "SMSA", at: atDate(workingDayBack(1), "09:30"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3101005000", "KSA-1005", [created(atDate(workingDayBack(1), "09:25")), pu(atDate(workingDayBack(1), "15:00"), "Riyadh")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3101005000", pieceId: "", storeId: "ksa", orderNumber: "#1005", sku: "STR-0001", qty: 1 });
  order({ store: "ksa", num: 1006, created: at(-1, "11:00"), country: "SA", city: "Mecca", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }] });
  holds.push({ storeId: "ksa", orderNumber: "#1006", sku: null, reasonCode: "customer_request", reason: "Customer asked to delay shipment until next week", at: at(-1, "13:00") });

  // GeoHaul lane (placeholder status codes; GeoHaul API unverified).
  const gh = (awb: string, ref: string, events: [string, string, Date][]): NormalizedShipment => ({
    awb,
    pieceId: "",
    parentAwb: null,
    reference: ref,
    pieceCount: 1,
    bookedAt: events[0][2],
    destinationCountry: "SA",
    declaredValue: null,
    declaredCurrency: null,
    events: events.map(([code, desc, when]) => ({ awb, pieceId: "", rawCode: code, rawDescription: desc, occurredAt: when, sourceTimezone: "+03:00", sourceLocalTime: null, tzAssumed: false, location: "Riyadh", sourceEventId: `${awb}-${code}` })),
  });
  order({ store: "ksa", num: 1007, created: atDate(workingDayBack(3), "09:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "GH7001", company: "GeoHaul", at: atDate(workingDayBack(2), "10:00"), lines: [{ idx: 0, qty: 1 }] }] });
  geohaul.push(gh("GH7001", "KSA-1007", [["GH-CREATED", "Consignment created", atDate(workingDayBack(2), "09:55")], ["GH-PICKED", "Collected from shipper", atDate(workingDayBack(2), "13:00")], ["GH-DELIVERED", "Delivered", atDate(workingDayBack(1), "12:00")]]));
  manifest.push({ carrierAccountId: "geohaul-ksa", awb: "GH7001", pieceId: "", storeId: "ksa", orderNumber: "#1007", sku: "STR-0001", qty: 1 });
  order({ store: "ksa", num: 1008, created: atDate(workingDayBack(3), "15:00"), country: "SA", city: "Riyadh", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }], fulfillments: [{ awb: "GH7002", company: "GeoHaul", at: atDate(workingDayBack(2), "10:00"), lines: [{ idx: 0, qty: 1 }] }] });
  geohaul.push(gh("GH7002", "KSA-1008", [["GH-CREATED", "Consignment created", atDate(workingDayBack(2), "09:50")], ["GH-COLLECT-REQ", "Collection requested", atDate(workingDayBack(2), "10:30")]]));
  manifest.push({ carrierAccountId: "geohaul-ksa", awb: "GH7002", pieceId: "", storeId: "ksa", orderNumber: "#1008", sku: "FDM-0001", qty: 1 });
  order({ store: "ksa", num: 1009, created: atDate(workingDayBack(2), "10:00"), country: "SA", city: "Khobar", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "GH7003", company: "GeoHaul", at: atDate(workingDayBack(1), "10:00"), lines: [{ idx: 0, qty: 1 }] }] });
  geohaul.push(gh("GH7003", "KSA-1009", [["GH-CREATED", "Consignment created", atDate(workingDayBack(1), "09:50")], ["GH-HUB-HOLD", "Held at hub", atDate(workingDayBack(1), "18:00")]]));
  manifest.push({ carrierAccountId: "geohaul-ksa", awb: "GH7003", pieceId: "", storeId: "ksa", orderNumber: "#1009", sku: "STR-0001", qty: 1 });

  order({ store: "ksa", num: 1010, created: at(-3, "10:00"), country: "SA", city: "Riyadh", lines: [{ sku: "BRZ0190", qty: 1, price: "1199.00", preorder: true }] });
  preorderEtas.push({ storeId: "ksa", orderNumber: "#1010", sku: "BRZ0190", original: addDays(today, 14), current: addDays(today, 14), reason: "Promised at sale" });
  order({ store: "ksa", num: 1011, created: atDate(workingDayBack(1), "10:00"), country: "SA", city: "Riyadh", cod: true, codApproved: true, lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }] });
  order({ store: "ksa", num: 1012, created: at(-1, "09:00"), country: "SA", city: "Riyadh", test: true, lines: [{ sku: "STR-0001", qty: 1, price: "1.00" }] });

  // KSA AWB check (docs/PIVOT.md): GeoHaul's Shopify app made these fulfilments and AWBs; nobody
  // has said yet which SKUs went in which AWB (no packing manifest), so each AWB waits on
  // /awb-check, prefilled from its fulfilment. Progress comes from Shopify's displayStatus.
  // #1020 one SKU, one AWB (label printed).
  order({ store: "ksa", num: 1020, created: at(-2, "10:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "GH7101", company: "GeoHaul", at: at(-1, "11:00"), lines: [{ idx: 0, qty: 1 }], displayStatus: "LABEL_PRINTED" }] });
  // #1021 formula maker + accessories in one AWB, in transit.
  order({
    store: "ksa",
    num: 1021,
    created: at(-4, "15:00"),
    country: "SA",
    city: "Riyadh",
    lines: [
      { sku: "FPA-0001", qty: 1, price: "999.00" },
      { sku: "STR-0001", qty: 1, price: "599.00" },
      { sku: "TAB-0001", qty: 2, price: "79.00" },
    ],
    fulfillments: [{ awb: "GH7102", company: "GeoHaul", at: at(-3, "10:30"), lines: [{ idx: 0, qty: 1 }, { idx: 1, qty: 1 }, { idx: 2, qty: 2 }], displayStatus: "IN_TRANSIT", inTransitAt: at(-2, "09:00") }],
  });
  // #1022 one order, two fulfilments, two AWBs: the first delivered, the second just made.
  order({
    store: "ksa",
    num: 1022,
    created: at(-6, "12:00"),
    country: "SA",
    city: "Jeddah",
    lines: [
      { sku: "STR-0001", qty: 1, price: "599.00" },
      { sku: "FDM-0001", qty: 2, price: "549.00" },
    ],
    fulfillments: [
      { awb: "GH7103", company: "GeoHaul", at: at(-5, "10:00"), lines: [{ idx: 0, qty: 1 }, { idx: 1, qty: 1 }], displayStatus: "DELIVERED", inTransitAt: at(-4, "09:00"), deliveredAt: at(-3, "14:00") },
      { awb: "GH7104", company: "GeoHaul", at: at(-1, "10:00"), lines: [{ idx: 1, qty: 1 }], displayStatus: "CONFIRMED" },
    ],
  });
  // #1023 bundle (White washer + tablets): the line SKU is the bundle, the AWB holds its components.
  // Tracking company "Other": tracked on the store's default carrier (GeoHaul).
  order({ store: "ksa", num: 1023, created: at(-3, "09:30"), country: "SA", city: "Dammam", lines: [{ sku: "BND-BWP-TAB-W", qty: 1, price: "1249.00" }], fulfillments: [{ awb: "GH7105", company: "Other", at: at(-2, "10:15"), lines: [{ idx: 0, qty: 1 }], displayStatus: "CONFIRMED" }] });
  // #1024 one fulfilment, two boxes (two AWBs): the split per AWB is unknown until checked.
  order({ store: "ksa", num: 1024, created: at(-1, "16:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 2, price: "599.00" }], fulfillments: [{ awb: "GH7106", moreAwbs: ["GH7107"], company: "GeoHaul", at: at(0, "10:30"), lines: [{ idx: 0, qty: 2 }], displayStatus: "LABEL_PRINTED" }] });

  // ------------------------------------------------------------------ Washer ledger cohort (26 rows)
  const ledgerRows: string[] = ["store,order_number,sku,qty_owed,status,awb,notes"];
  const cohort: { store: "me" | "ksa"; num: number; sku: "BRZ0103" | "BRZ0190"; bundle: string }[] = [];
  for (let i = 0; i < 4; i++) cohort.push({ store: "me", num: 1101 + i, sku: "BRZ0103", bundle: "BND-FPA-BWP-W" });
  for (let i = 0; i < 20; i++) cohort.push({ store: "ksa", num: 2001 + i, sku: "BRZ0190", bundle: "BND-FPA-BWP-B" });
  cohort.push({ store: "me", num: 1105, sku: "BRZ0190", bundle: "BND-FPA-BWP-B" });
  cohort.push({ store: "me", num: 1106, sku: "BRZ0190", bundle: "BND-FPA-BWP-B" });
  // ledger order: 4 White, then 22 Black. Rows 0..22 booked, 23..24 declared-value holds, 25 refund hold.
  const restockDay = workingDayBack(3);
  cohort.forEach((c, k) => {
    const acct = c.store === "me" ? "uae" : "ksa";
    const acctId = c.store === "me" ? "smsa-uae" : "smsa-ksa";
    const awbBase = c.store === "me" ? "29" : "31";
    const createdAt = at(-60 + k, "11:00");
    const fpaAwb = `${awbBase}0${c.num}100`;
    const refunded = k === 25;
    order({
      store: c.store,
      num: c.num,
      created: createdAt,
      country: c.store === "me" ? "AE" : "SA",
      city: c.store === "me" ? "Dubai" : "Riyadh",
      lines: [{ sku: c.bundle, qty: 1, current: refunded ? 0 : 1, price: "1899.00" }],
      fin: refunded ? "REFUNDED" : "PAID",
      refunds: refunded ? [{ at: at(-20, "10:00"), lines: [{ idx: 0, qty: 1 }] }] : undefined,
      cancelled: refunded ? at(-20, "10:00") : null,
      fulfillments: refunded ? [] : [{ awb: fpaAwb, company: "SMSA", at: new Date(createdAt.getTime() + 26 * 3600000), lines: [{ idx: 0, qty: 1 }] }],
    });
    if (!refunded) {
      splits.push({ storeId: c.store, orderNumber: `#${c.num}`, bundleSku: c.bundle, shipNow: [{ componentSku: "FPA-0001", qty: 1 }], reason: "Washer out of stock — approved FPA-only dispatch", awb: fpaAwb, at: new Date(createdAt.getTime() + 25 * 3600000) });
      smsa(acct, fpaAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(new Date(createdAt.getTime() + 26 * 3600000)), pu(new Date(createdAt.getTime() + 30 * 3600000), c.store === "me" ? "Dubai" : "Riyadh"), dlv(new Date(createdAt.getTime() + 50 * 3600000), c.store === "me" ? "Dubai" : "Riyadh")], c.store === "me" ? "AE" : "SA");
      manifest.push({ carrierAccountId: acctId, awb: fpaAwb, pieceId: "", storeId: c.store, orderNumber: `#${c.num}`, sku: "FPA-0001", qty: 1, declaredValue: "999.00", declaredCurrency: currency[c.store] });
    }
    const washerAwb = `${awbBase}5${c.num}000`;
    let status = "Restock AWB recorded - collection pending";
    let awbField = washerAwb;
    let notes = "";
    if (k <= 22) {
      const booked = atDate(restockDay, "10:30");
      manifest.push({ carrierAccountId: acctId, awb: washerAwb, pieceId: "", storeId: c.store, orderNumber: `#${c.num}`, sku: c.sku, qty: 1, declaredValue: "1199.00", declaredCurrency: currency[c.store], packedAt: booked });
      const city = c.store === "me" ? "Dubai" : "Riyadh";
      if (k === 0) smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(booked), pu(atDate(restockDay, "15:10"), city), dlv(atDate(workingDayBack(2), "12:00"), city)], c.store === "me" ? "AE" : "SA");
      else if (k <= 8) smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(booked), pu(atDate(restockDay, "15:20"), city), af(atDate(workingDayBack(2), "08:00"), city)], c.store === "me" ? "AE" : "SA");
      else if (k <= 18) smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(booked)], c.store === "me" ? "AE" : "SA");
      else if (k <= 20) {
        notes = "Label printed";
        // no carrier record at all — the parcel is known only from the packing manifest
      } else if (k === 21) {
        smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(booked)], c.store === "me" ? "AE" : "SA");
        const dup = `${awbBase}6${c.num}000`;
        smsa(acct, dup, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(atDate(restockDay, "11:10"))], c.store === "me" ? "AE" : "SA");
        manifest.push({ carrierAccountId: acctId, awb: dup, pieceId: "", storeId: c.store, orderNumber: `#${c.num}`, sku: c.sku, qty: 1, packedAt: atDate(restockDay, "11:10") });
        notes = "Rebooked?";
      } else if (k === 22) {
        smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(booked), { code: "XPU", desc: "Shipment collected (new code)", at: atDate(restockDay, "15:30"), city }], c.store === "me" ? "AE" : "SA");
      }
    } else if (k <= 24) {
      status = "Booked - held for declared-value correction";
      manifest.push({ carrierAccountId: acctId, awb: washerAwb, pieceId: "", storeId: c.store, orderNumber: `#${c.num}`, sku: c.sku, qty: 1, declaredValue: "1899.00", declaredCurrency: currency[c.store] });
      smsa(acct, washerAwb, `${c.store === "me" ? "ME" : "KSA"}-${c.num}`, [created(atDate(restockDay, "10:30"))], c.store === "me" ? "AE" : "SA");
      holds.push({ storeId: c.store, orderNumber: `#${c.num}`, sku: c.sku, reasonCode: "declared_value_correction", reason: "Declared value on washer AWB must be corrected before collection", at: atDate(restockDay, "12:00") });
    } else {
      status = "On hold - refund";
      awbField = "";
      notes = "Customer refund requested";
    }
    ledgerRows.push([c.store.toUpperCase(), `#${c.num}`, c.sku, "1", status, awbField, notes].join(","));
  });
  // One ledger row with an order number that does not exist (typo) — import must report it.
  ledgerRows.push(["KSA", "#2999", "BRZ0190", "1", "Restock AWB recorded - collection pending", "", "Check order number"].join(","));

  // ------------------------------------------------------------------ last-week history for KPIs
  const hist: { store: "me" | "ksa"; num: number; back: number; pickupBack: number; pickupTime: string }[] = [
    { store: "me", num: 1201, back: 6, pickupBack: 5, pickupTime: "15:00" },
    { store: "me", num: 1202, back: 6, pickupBack: 5, pickupTime: "15:30" },
    { store: "me", num: 1203, back: 5, pickupBack: 4, pickupTime: "14:50" },
    { store: "me", num: 1204, back: 5, pickupBack: 3, pickupTime: "15:10" },
    { store: "me", num: 1205, back: 4, pickupBack: 3, pickupTime: "15:00" },
    { store: "me", num: 1206, back: 4, pickupBack: 3, pickupTime: "17:30" },
    { store: "ksa", num: 1201, back: 6, pickupBack: 5, pickupTime: "15:05" },
    { store: "ksa", num: 1202, back: 5, pickupBack: 4, pickupTime: "15:15" },
    { store: "ksa", num: 1203, back: 5, pickupBack: 3, pickupTime: "15:00" },
    { store: "ksa", num: 1204, back: 4, pickupBack: 3, pickupTime: "14:40" },
  ];
  for (const h of hist) {
    const acct = h.store === "me" ? "uae" : "ksa";
    const awb = `${h.store === "me" ? "29" : "31"}7${h.num}000`;
    const c = atDate(workingDayBack(h.back), "11:00");
    const book = atDate(workingDayBack(h.pickupBack), "10:00");
    order({ store: h.store, num: h.num, created: c, country: h.store === "me" ? "AE" : "SA", city: h.store === "me" ? "Dubai" : "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb, company: "SMSA", at: book, lines: [{ idx: 0, qty: 1 }] }] });
    smsa(acct, awb, `${h.store === "me" ? "ME" : "KSA"}-${h.num}`, [created(book), pu(atDate(workingDayBack(h.pickupBack), h.pickupTime), h.store === "me" ? "Dubai" : "Riyadh")], h.store === "me" ? "AE" : "SA");
    manifest.push({ carrierAccountId: h.store === "me" ? "smsa-uae" : "smsa-ksa", awb, pieceId: "", storeId: h.store, orderNumber: `#${h.num}`, sku: "STR-0001", qty: 1 });
  }

  // ------------------------------------------------------------------ plain-language stages (ops dashboard)
  // Every order stage appears in BOTH stores (docs/OPS_DASHBOARD.md §E).
  const ofd = (at: Date, city: string) => ({ code: "OFD", desc: "Out for delivery", at, city });
  // Out for delivery today.
  order({ store: "me", num: 1023, created: at(-2, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "2901023000", company: "SMSA", at: at(-1, "10:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901023000", "ME-1023", [created(at(-1, "10:00")), pu(at(-1, "15:30"), "Dubai"), af(at(-1, "20:00"), "Dubai"), ofd(at(0, "08:30"), "Dubai")], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901023000", pieceId: "", storeId: "me", orderNumber: "#1023", sku: "STR-0001", qty: 1 });
  order({ store: "ksa", num: 1013, created: at(-2, "11:00"), country: "SA", city: "Riyadh", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }], fulfillments: [{ awb: "3102013000", company: "SMSA", at: at(-1, "09:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3102013000", "KSA-1013", [created(at(-1, "09:00")), pu(at(-1, "15:00"), "Riyadh"), ofd(at(0, "08:00"), "Riyadh")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3102013000", pieceId: "", storeId: "ksa", orderNumber: "#1013", sku: "FDM-0001", qty: 1 });
  // On the way (not washer parcels).
  order({ store: "me", num: 1024, created: at(-3, "12:00"), country: "BH", city: "Manama", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }], fulfillments: [{ awb: "2901024000", company: "SMSA", at: at(-2, "10:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901024000", "ME-1024", [created(at(-2, "10:00")), pu(at(-2, "15:00"), "Dubai"), af(at(-1, "09:00"), "Manama")], "BH");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901024000", pieceId: "", storeId: "me", orderNumber: "#1024", sku: "FDM-0001", qty: 1 });
  order({ store: "ksa", num: 1014, created: at(-3, "12:30"), country: "SA", city: "Jeddah", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "3102014000", company: "SMSA", at: at(-2, "10:15"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3102014000", "KSA-1014", [created(at(-2, "10:10")), pu(at(-2, "15:10"), "Riyadh"), af(at(-1, "08:40"), "Jeddah")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3102014000", pieceId: "", storeId: "ksa", orderNumber: "#1014", sku: "STR-0001", qty: 1 });
  // Problem: picked up, failed delivery, now being returned.
  order({ store: "me", num: 1025, created: at(-8, "10:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "2901025000", company: "SMSA", at: at(-7, "10:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("uae", "2901025000", "ME-1025", [created(at(-7, "10:00")), pu(at(-6, "15:00"), "Dubai"), { code: "DEX03", desc: "Delivery attempt failed — consignee not available", at: at(-4, "14:00"), city: "Dubai" }, { code: "RTO", desc: "Return to origin in progress", at: at(-3, "10:00"), city: "Dubai" }], "AE");
  manifest.push({ carrierAccountId: "smsa-uae", awb: "2901025000", pieceId: "", storeId: "me", orderNumber: "#1025", sku: "STR-0001", qty: 1 });
  // Delivered today.
  order({ store: "ksa", num: 1015, created: at(-3, "10:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }], fulfillments: [{ awb: "3102015000", company: "SMSA", at: at(-2, "10:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3102015000", "KSA-1015", [created(at(-2, "10:00")), pu(at(-2, "15:00"), "Riyadh"), af(at(-1, "09:00"), "Riyadh"), dlv(at(0, "09:00"), "Riyadh")], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3102015000", pieceId: "", storeId: "ksa", orderNumber: "#1015", sku: "STR-0001", qty: 1 });
  // New today, and a late new order in KSA (eligible two working days ago → past its cutoff).
  order({ store: "me", num: 1026, created: at(0, "08:00"), country: "AE", city: "Dubai", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }] });
  order({ store: "ksa", num: 1016, created: at(0, "08:15"), country: "SA", city: "Riyadh", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }] });
  order({ store: "ksa", num: 1017, created: atDate(workingDayBack(2), "10:00"), country: "SA", city: "Riyadh", lines: [{ sku: "STR-0001", qty: 1, price: "599.00" }, { sku: "FDM-0001", qty: 1, price: "549.00" }] });
  // AWB created yesterday, waiting for pickup (label only).
  order({ store: "ksa", num: 1018, created: atDate(workingDayBack(2), "16:00"), country: "SA", city: "Riyadh", lines: [{ sku: "FDM-0001", qty: 1, price: "549.00" }], fulfillments: [{ awb: "3102018000", company: "SMSA", at: atDate(workingDayBack(1), "10:05"), lines: [{ idx: 0, qty: 1 }] }] });
  smsa("ksa", "3102018000", "KSA-1018", [created(atDate(workingDayBack(1), "10:00"))], "SA");
  manifest.push({ carrierAccountId: "smsa-ksa", awb: "3102018000", pieceId: "", storeId: "ksa", orderNumber: "#1018", sku: "FDM-0001", qty: 1 });

  // ------------------------------------------------------------------ 14-day trend history (#1301–#1314)
  // One order per store per SMSA working day: created 10:00, AWB 12:00, pickup 15:30,
  // delivered two days later at 13:00 (in transit if that is today or later). Packing is
  // recorded per person by the loader (not via the manifest), so the Team page has activity.
  const history: DemoData["history"] = [];
  for (let d = -14; d <= -1; d++) {
    const day = addDays(today, d);
    if (!isWorkingDay(SMSA_CAL, day)) continue;
    const nn = d + 15;
    const num = 1300 + nn;
    const sku = nn % 2 === 1 ? "STR-0001" : "FDM-0001";
    for (const store of ["me", "ksa"] as const) {
      const awb = `${store === "me" ? "29" : "31"}013${String(nn).padStart(2, "0")}000`;
      const city = store === "me" ? "Dubai" : "Riyadh";
      const booked = at(d, "12:00");
      order({ store, num, created: at(d, "10:00"), country: store === "me" ? "AE" : "SA", city, lines: [{ sku, qty: 1, price: sku === "STR-0001" ? "599.00" : "549.00" }], fulfillments: [{ awb, company: "SMSA", at: at(d, "12:05"), lines: [{ idx: 0, qty: 1 }] }] });
      const scans = [created(booked), pu(at(d, "15:30"), city)];
      if (d + 2 <= -1) scans.push(dlv(at(d + 2, "13:00"), city));
      else scans.push(af(at(d + 1, "08:00"), city));
      smsa(store === "me" ? "uae" : "ksa", awb, `${store === "me" ? "ME" : "KSA"}-${num}`, scans, store === "me" ? "AE" : "SA");
      history.push({ storeId: store, orderNumber: `#${num}`, sku, awb, carrierAccountId: store === "me" ? "smsa-uae" : "smsa-ksa", bookedAt: booked, packer: store === "ksa" ? "faisal" : nn % 2 === 0 ? "omar" : "priya" });
    }
  }

  // Example "Send to ALEX" requests: one processed by ALEX (both stores; the request was
  // made the morning the orders came in, before their AWBs), one saved today (demo, not sent).
  const openclawRequests: DemoData["openclawRequests"] = [];
  const reqDay = [-3, -4, -5, -6].find((d) => history.some((h) => +h.bookedAt === +at(d, "12:00")));
  if (reqDay !== undefined) {
    const same = history.filter((h) => +h.bookedAt === +at(reqDay, "12:00"));
    openclawRequests.push({ at: at(reqDay, "11:00"), notify: "demo", items: same.map((h) => ({ storeId: h.storeId, orderNumber: h.orderNumber, status: "processed" as const, awb: h.awb, resultAt: at(reqDay, "12:10") })) });
  }
  openclawRequests.push({ at: at(0, "09:30"), notify: "demo", items: [{ storeId: "ksa", orderNumber: "#1011", status: "pending" }] });

  const stockNotices: DemoData["stockNotices"] = [
    { sku: "BRZ0103", warehouseId: "dxb", kind: "out_of_stock", qty: 0, effectiveAt: at(-70, "09:00"), active: true, notes: "White out of stock — owed units are released only through approved restock proposals" },
    { sku: "BRZ0103", warehouseId: "dxb", kind: "restock", qty: 3, effectiveAt: at(0, "08:00"), active: true, notes: "3 White units received and counted" },
    { sku: "BRZ0190", warehouseId: "dxb", kind: "out_of_stock", qty: 0, effectiveAt: atDate(restockDay, "16:00"), active: true, notes: "Black restock fully allocated to booked ledger AWBs" },
    { sku: "BRZ0190", warehouseId: "ruh", kind: "out_of_stock", qty: 0, effectiveAt: atDate(restockDay, "16:00"), active: true, notes: "Black restock fully allocated to booked ledger AWBs" },
  ];

  return {
    anchor,
    shopify,
    carriers: {
      "smsa-uae": [...smsaUae.map((r) => normalizeSmsaShipment(r, TZ)), ...extraUae],
      "smsa-ksa": smsaKsa.map((r) => normalizeSmsaShipment(r, TZ)),
      "geohaul-ksa": geohaul,
    },
    manifest,
    ledgerCsv: ledgerRows.join("\n") + "\n",
    splits,
    holds,
    stockNotices,
    preorderEtas,
    preorderReleases,
    referenceOnlyAwbs: [],
    history,
    openclawRequests,
  };
}

