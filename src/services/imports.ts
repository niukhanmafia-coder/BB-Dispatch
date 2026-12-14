/**
 * Warehouse-side imports. Every import is validated row by row, recorded as an import
 * batch with accepted/rejected counts and errors, and is idempotent on re-import.
 *
 *  - Packing manifest: trusted warehouse packing evidence → parcel + allocation per line.
 *  - Washer ledger (the old Google Sheet export): REFERENCE ONLY. Rows are matched to
 *    orders/obligations for comparison; they never set quantities or close obligations.
 *  - Shopify Orders CSV: for orders inside the operations window (last 90 days) that the API
 *    could not read. Goes through the single writer with its limits recorded. Orders placed
 *    before the window are skipped (owner's rule: Dispatch only works on the last 90 days).
 */
import { and, eq, sql } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { parseCsvObjects } from "@/lib/csv";
import { normalizeOrderNumber } from "@/domain/matching";
import { isWasherSku } from "@/domain/washers";
import { classifyConsigneeId } from "@/domain/eligibility";
import type { NormalizedOrder } from "@/adapters/types";
import { ensureParcel, loadRoutingContext, upsertOrder } from "@/sync/writer";
import { upsertCase } from "@/reconcile/cases";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";
import { opsWindowDays, opsWindowStart } from "@/domain/window";

export interface ImportResult {
  batchId: string;
  status: "succeeded" | "partial" | "failed";
  rowsTotal: number;
  rowsAccepted: number;
  rowsRejected: number;
  errors: { row: number; message: string }[];
  limitsNote?: string;
}

const MAX_ROWS = 20000;

async function findOrder(db: Executor, storeId: string, orderNumberRaw: string) {
  const n = normalizeOrderNumber(orderNumberRaw);
  const rows = await db
    .select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber })
    .from(s.orders)
    .where(and(eq(s.orders.storeId, storeId), sql`regexp_replace(${s.orders.orderNumber}, '^#', '') = ${n}`));
  return rows;
}

async function obligationsFor(db: Executor, orderId: string, sku: string) {
  return db
    .select({ id: s.obligations.id, lineId: s.obligations.lineId, componentSku: s.obligations.componentSku, shopifyLineId: s.orderLines.shopifyLineId })
    .from(s.obligations)
    .innerJoin(s.orderLines, eq(s.orderLines.id, s.obligations.lineId))
    .where(and(eq(s.obligations.orderId, orderId), sql`upper(${s.obligations.componentSku}) = upper(${sku})`));
}

// ---------------------------------------------------------------------------------------
// Packing manifest
// ---------------------------------------------------------------------------------------

export interface ManifestInputRow {
  carrierAccountId: string;
  awb: string;
  pieceId?: string;
  storeId: string;
  orderNumber: string;
  sku: string;
  qty: number;
  shopifyLineId?: string;
  declaredValue?: string;
  declaredCurrency?: string;
  packedAt?: Date;
}

export function manifestRowsFromCsv(text: string): { rows: ManifestInputRow[]; errors: { row: number; message: string }[] } {
  const { headers, rows } = parseCsvObjects(text);
  const errors: { row: number; message: string }[] = [];
  const required = ["carrier_account", "awb", "store", "order_number", "sku", "qty"];
  const missing = required.filter((h) => !headers.includes(h));
  if (missing.length) return { rows: [], errors: [{ row: 1, message: `Missing column(s): ${missing.join(", ")}` }] };
  const out: ManifestInputRow[] = [];
  rows.forEach((r, i) => {
    const qty = Number(r.qty);
    if (!Number.isInteger(qty) || qty <= 0) {
      errors.push({ row: i + 2, message: `Invalid qty "${r.qty}"` });
      return;
    }
    const packedAt = r.packed_at ? new Date(r.packed_at) : undefined;
    if (packedAt && isNaN(packedAt.getTime())) {
      errors.push({ row: i + 2, message: `Invalid packed_at "${r.packed_at}"` });
      return;
    }
    out.push({ carrierAccountId: r.carrier_account, awb: r.awb, pieceId: r.piece_id || "", storeId: r.store.toLowerCase(), orderNumber: r.order_number, sku: r.sku, qty, shopifyLineId: r.shopify_line_id || undefined, declaredValue: r.declared_value || undefined, declaredCurrency: r.declared_currency || undefined, packedAt });
  });
  return { rows: out, errors };
}

export async function importManifest(db: DB, actor: Actor, input: { filename: string; rows: ManifestInputRow[]; parseErrors?: { row: number; message: string }[] }): Promise<ImportResult> {
  requireCan(actor, "import.manifest");
  if (input.rows.length > MAX_ROWS) throw new ValidationError(`Manifest too large (${input.rows.length} rows; max ${MAX_ROWS})`);
  const errors = [...(input.parseErrors ?? [])];
  let accepted = 0;
  const accounts = new Map((await db.select().from(s.carrierAccounts)).map((a) => [a.id, a]));

  return db.transaction(async (tx) => {
    const [batch] = await tx
      .insert(s.importBatches)
      .values({ kind: "packing_manifest", filename: input.filename, status: "succeeded", rowsTotal: input.rows.length + (input.parseErrors?.length ?? 0), createdBy: actor.id })
      .returning({ id: s.importBatches.id });
    const [ev] = await tx
      .insert(s.evidence)
      .values({ kind: "packing_manifest", summary: `Packing manifest ${input.filename}`, metadata: { importBatchId: batch.id, rows: input.rows.length }, submittedBy: actor.id, reviewStatus: "accepted", reviewedBy: actor.id, reviewedAt: new Date() })
      .returning({ id: s.evidence.id });

    for (const [i, r] of input.rows.entries()) {
      const rowNo = i + 2;
      try {
        const acct = accounts.get(r.carrierAccountId);
        if (!acct) throw new Error(`Unknown carrier account "${r.carrierAccountId}"`);
        if (!actor.storeIds.includes(r.storeId)) throw new Error(`Store "${r.storeId}" not in your scope`);
        if (!acct.storeIds.includes(r.storeId)) throw new Error(`Carrier account ${acct.id} does not ship for store ${r.storeId}`);
        if (!/^[A-Z0-9-]{4,40}$/i.test(r.awb.trim())) throw new Error(`Invalid AWB "${r.awb}"`);
        const orders = await findOrder(tx, r.storeId, r.orderNumber);
        if (orders.length !== 1) throw new Error(orders.length ? `Order ${r.orderNumber} is ambiguous in ${r.storeId}` : `Order ${r.orderNumber} not found in ${r.storeId.toUpperCase()}`);
        let obs = await obligationsFor(tx, orders[0].id, r.sku);
        if (r.shopifyLineId) obs = obs.filter((o) => o.shopifyLineId === r.shopifyLineId);
        if (obs.length === 0) throw new Error(`SKU ${r.sku} is not owed on ${r.orderNumber} (check the bundle component map)`);
        if (obs.length > 1) throw new Error(`SKU ${r.sku} appears on more than one line of ${r.orderNumber}; add shopify_line_id`);
        const parcelId = await ensureParcel(tx, {
          carrierAccountId: acct.id,
          carrier: acct.carrier,
          awb: r.awb,
          pieceId: r.pieceId,
          bookedAt: r.packedAt ?? null,
          declaredValue: r.pieceId ? null : r.declaredValue ?? null,
          declaredCurrency: r.declaredCurrency ?? null,
          bindOrder: { orderId: orders[0].id, storeId: r.storeId },
        });
        const ref = `${acct.id}:${r.awb.trim().toUpperCase()}:${(r.pieceId ?? "").trim().toUpperCase()}:${r.sku.toUpperCase()}`;
        await tx
          .insert(s.allocations)
          .values({ parcelId, obligationId: obs[0].id, qty: r.qty, source: "packing_manifest", manifestLineRef: ref, evidenceId: ev.id, confirmedBy: actor.id })
          .onConflictDoNothing();
        accepted++;
      } catch (e) {
        errors.push({ row: rowNo, message: e instanceof Error ? e.message : String(e) });
      }
    }
    const rejected = errors.length;
    const status = accepted === 0 && rejected > 0 ? "failed" : rejected > 0 ? "partial" : "succeeded";
    await tx.update(s.importBatches).set({ status, rowsAccepted: accepted, rowsRejected: rejected, errors }).where(eq(s.importBatches.id, batch.id));
    await touchWarehouse(tx);
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "import_manifest", entityType: "import_batch", entityId: batch.id, newValue: { filename: input.filename, accepted, rejected } });
    return { batchId: batch.id, status, rowsTotal: input.rows.length + (input.parseErrors?.length ?? 0), rowsAccepted: accepted, rowsRejected: rejected, errors };
  });
}

// ---------------------------------------------------------------------------------------
// Washer ledger (reference only)
// ---------------------------------------------------------------------------------------

export async function importLedger(db: DB, actor: Actor, input: { filename: string; csv: string }): Promise<ImportResult> {
  requireCan(actor, "import.ledger");
  const { headers, rows } = parseCsvObjects(input.csv);
  const need = ["store", "order_number", "sku"];
  const missing = need.filter((h) => !headers.includes(h));
  if (missing.length) throw new ValidationError(`Ledger is missing column(s): ${missing.join(", ")}`);
  if (rows.length > MAX_ROWS) throw new ValidationError(`Ledger too large (${rows.length} rows)`);
  const accounts = await db.select().from(s.carrierAccounts);
  const storeWarehouse = new Map((await db.select({ id: s.stores.id, wh: s.stores.defaultWarehouseId }).from(s.stores)).map((x) => [x.id, x.wh]));
  const errors: { row: number; message: string }[] = [];
  let accepted = 0;
  return db.transaction(async (tx) => {
    const [batch] = await tx
      .insert(s.importBatches)
      .values({ kind: "washer_ledger", filename: input.filename, status: "succeeded", rowsTotal: rows.length, createdBy: actor.id, limitsNote: "Reference only — ledger rows are compared against verified Shopify, packing and carrier evidence and never change quantities." })
      .returning({ id: s.importBatches.id });
    for (const [i, r] of rows.entries()) {
      const rowNo = i + 2;
      const storeId = (r.store ?? "").toLowerCase();
      const sku = (r.sku ?? "").toUpperCase();
      const qty = Number(r.qty_owed || r.qty || "1");
      let matchStatus: "matched" | "unmatched" | "ambiguous" | "sku_mismatch" = "unmatched";
      let orderId: string | null = null;
      let obligationId: string | null = null;
      // actor.storeIds holds only real stores the importer may see.
      if (!storeId || !actor.storeIds.includes(storeId)) {
        errors.push({ row: rowNo, message: `Unknown or out-of-scope store "${r.store}"` });
        continue;
      }
      if (!isWasherSku(sku)) errors.push({ row: rowNo, message: `SKU ${sku} is not a Bottle Washer Pro SKU (BRZ0103/BRZ0190)` });
      const orders = await findOrder(tx, storeId, r.order_number ?? "");
      if (orders.length === 1) {
        orderId = orders[0].id;
        const obs = await obligationsFor(tx, orderId, sku);
        if (obs.length === 1) {
          matchStatus = "matched";
          obligationId = obs[0].id;
        } else matchStatus = obs.length > 1 ? "ambiguous" : "sku_mismatch";
      } else matchStatus = orders.length > 1 ? "ambiguous" : "unmatched";
      const [entry] = await tx
        .insert(s.washerLedgerEntries)
        .values({ importBatchId: batch.id, rowNumber: rowNo, storeId, orderNumberRaw: r.order_number ?? "", sku, qtyOwed: Number.isFinite(qty) ? qty : 1, ledgerStatus: r.status || null, ledgerAwb: r.awb || null, notes: r.notes || null, orderId, obligationId, matchStatus })
        .returning({ id: s.washerLedgerEntries.id });
      if (matchStatus !== "matched") {
        await upsertCase(tx, {
          type: "ledger_mismatch",
          dedupeKey: `ledger:${storeId}:${normalizeOrderNumber(r.order_number ?? "")}:${sku}:${matchStatus}`,
          title: `Ledger row ${rowNo}: ${storeId.toUpperCase()} ${r.order_number} ${sku} — ${matchStatus === "unmatched" ? "order not found" : matchStatus === "sku_mismatch" ? "SKU not on order" : "ambiguous match"}`,
          details: { row: rowNo, ledgerStatus: r.status, ledgerAwb: r.awb, importBatchId: batch.id, entryId: entry.id },
          storeId,
          orderId,
          now: new Date(),
        });
        errors.push({ row: rowNo, message: `Not matched (${matchStatus}) — review case opened` });
      } else accepted++;
      // A ledger AWB is a lead for carrier tracking only; it is NOT packing evidence.
      if (r.awb && /^[A-Z0-9-]{4,40}$/i.test(r.awb)) {
        // The store's own SMSA account: the one at its home warehouse (ME: Dubai, KSA: Riyadh).
        const home = storeWarehouse.get(storeId);
        const smsa = accounts.filter((a) => a.carrier === "smsa" && a.storeIds.includes(storeId));
        const acct = smsa.find((a) => home && a.warehouseId === home) ?? (smsa.length === 1 ? smsa[0] : undefined);
        if (acct) await ensureParcel(tx, { carrierAccountId: acct.id, carrier: acct.carrier, awb: r.awb });
      }
    }
    const rejected = rows.length - accepted;
    const status = accepted === 0 ? "failed" : rejected ? "partial" : "succeeded";
    await tx.update(s.importBatches).set({ status, rowsAccepted: accepted, rowsRejected: rejected, errors }).where(eq(s.importBatches.id, batch.id));
    await touchWarehouse(tx);
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "import_ledger", entityType: "import_batch", entityId: batch.id, newValue: { filename: input.filename, accepted, rejected } });
    return { batchId: batch.id, status, rowsTotal: rows.length, rowsAccepted: accepted, rowsRejected: rejected, errors, limitsNote: "Reference only" };
  });
}

// ---------------------------------------------------------------------------------------
// Historical Shopify Orders CSV (Admin → Orders → Export)
// ---------------------------------------------------------------------------------------

const CSV_LIMITS =
  "Shopify Orders CSV limits: no line item IDs (lines keyed by order + position until the API sees the order), refunds only as an amount (removed quantities unknown — review partially refunded orders), no tracking numbers, no consignee ID attribute. Orders already synced from the API are skipped.";

export async function importShopifyOrdersCsv(db: DB, actor: Actor, input: { storeId: string; filename: string; csv: string }, now = new Date()): Promise<ImportResult> {
  requireCan(actor, "import.orders");
  const windowStart = opsWindowStart(now);
  requireStore(actor, input.storeId);
  const { headers, rows } = parseCsvObjects(input.csv);
  const need = ["name", "created_at", "lineitem_quantity", "lineitem_name"];
  const missing = need.filter((h) => !headers.includes(h));
  if (missing.length) throw new ValidationError(`Not a Shopify Orders export — missing column(s): ${missing.join(", ")}`);
  if (rows.length > MAX_ROWS) throw new ValidationError(`File too large (${rows.length} rows)`);
  const errors: { row: number; message: string }[] = [];
  const groups = new Map<string, { first: Record<string, string>; firstRow: number; lines: { r: Record<string, string>; row: number }[] }>();
  rows.forEach((r, i) => {
    const g = groups.get(r.name) ?? { first: r, firstRow: i + 2, lines: [] };
    g.lines.push({ r, row: i + 2 });
    groups.set(r.name, g);
  });
  const ctx = await loadRoutingContext(db);
  const [store] = await db.select().from(s.stores).where(eq(s.stores.id, input.storeId));
  let accepted = 0;
  let minCreated: Date | null = null;
  let maxCreated: Date | null = null;
  let partialRefunds = 0;
  return db.transaction(async (tx) => {
    const [batch] = await tx
      .insert(s.importBatches)
      .values({ kind: "shopify_orders_csv", filename: input.filename, storeId: input.storeId, status: "succeeded", rowsTotal: groups.size, createdBy: actor.id, limitsNote: CSV_LIMITS })
      .returning({ id: s.importBatches.id });
    for (const [name, g] of groups) {
      try {
        const f = g.first;
        const created = parseShopifyCsvDate(f.created_at);
        if (!created) throw new Error(`Invalid Created at "${f.created_at}"`);
        if (created < windowStart) {
          errors.push({ row: g.firstRow, message: `${name}: placed more than ${opsWindowDays()} days ago — skipped` });
          continue;
        }
        const shopifyOrderId = f.id ? `gid://shopify/Order/${f.id}` : `csv:${input.storeId}:${name}`;
        const existing = await tx.select({ importedVia: s.orders.importedVia }).from(s.orders).where(and(eq(s.orders.storeId, input.storeId), eq(s.orders.shopifyOrderId, shopifyOrderId)));
        if (existing[0] && existing[0].importedVia !== "csv_import") {
          errors.push({ row: g.firstRow, message: `${name}: already synced from the API — skipped` });
          continue;
        }
        const fin = (f.financial_status || "").toUpperCase().replace(/\s+/g, "_") || null;
        const cancelled = parseShopifyCsvDate(f.cancelled_at);
        const paidAt = parseShopifyCsvDate(f.paid_at);
        const fulfilledAt = parseShopifyCsvDate(f.fulfilled_at);
        if (fin === "PARTIALLY_REFUNDED") partialRefunds++;
        const country = (f.shipping_country || "").toUpperCase() || null;
        const gateway = f.payment_method || f.payment_gateway || "";
        const tags = (f.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
        const isCod = /cash on delivery|\bcod\b/i.test(gateway);
        const lines = g.lines.map(({ r }, idx) => {
          const qty = Number(r.lineitem_quantity);
          if (!Number.isInteger(qty) || qty < 0) throw new Error(`${name}: invalid Lineitem quantity "${r.lineitem_quantity}"`);
          const lineFulfilled = /fulfilled/i.test(r.lineitem_fulfillment_status || "") && !/unfulfilled|partial/i.test(r.lineitem_fulfillment_status || "");
          const current = cancelled || fin === "REFUNDED" ? 0 : qty;
          return {
            shopifyLineId: `csv:${input.storeId}:${f.id || name}:${idx}`,
            variantId: null,
            sku: r.lineitem_sku?.trim() || null,
            title: r.lineitem_name,
            quantity: qty,
            currentQuantity: current,
            unfulfilledQuantity: lineFulfilled ? 0 : current,
            requiresShipping: (r.lineitem_requires_shipping || "true").toLowerCase() !== "false",
            isPreorder: /pre-?order/i.test(r.lineitem_name),
            unitPrice: r.lineitem_price || null,
            currency: f.currency || store?.currency || null,
            lineGroupSku: null,
          };
        });
        const o: NormalizedOrder = {
          storeId: input.storeId,
          shopifyOrderId,
          orderNumber: name.startsWith("#") ? name : `#${name}`,
          createdAt: created,
          updatedAt: new Date(Math.max(created.getTime(), cancelled?.getTime() ?? 0, fulfilledAt?.getTime() ?? 0, paidAt?.getTime() ?? 0)),
          processedAt: created,
          test: false,
          cancelledAt: cancelled,
          cancelReason: cancelled ? "csv" : null,
          financialStatus: fin,
          paymentClearedAt: paidAt,
          paymentGateways: gateway ? [gateway] : [],
          isCod,
          codApproved: isCod && tags.some((t) => t.toLowerCase() === "cod-approved"),
          displayFulfillmentStatus: (f.fulfillment_status || "").toUpperCase() || null,
          shippingCountry: country,
          shippingCity: f.shipping_city || null,
          shippingValid: !!country,
          shippingIssue: country ? null : "missing country",
          consigneeIdStatus: classifyConsigneeId(null, country === "OM") === "missing" ? "unverified" : "not_required",
          tags,
          preorderMeta: null,
          lines,
          refunds: [],
          fulfillments: fulfilledAt
            ? [{ shopifyFulfillmentId: `csv:${f.id || name}`, status: "SUCCESS", createdAt: fulfilledAt, trackingCompany: null, trackingNumbers: [], lines: lines.filter((l) => l.unfulfilledQuantity === 0).map((l) => ({ shopifyLineId: l.shopifyLineId, quantity: l.currentQuantity })) }]
            : [],
          truncated: false,
        };
        await upsertOrder(tx, o, ctx, { syncRunId: null, importedVia: "csv_import", windowStart });
        accepted++;
        if (!minCreated || created < minCreated) minCreated = created;
        if (!maxCreated || created > maxCreated) maxCreated = created;
      } catch (e) {
        errors.push({ row: g.firstRow, message: e instanceof Error ? e.message : String(e) });
      }
    }
    const rejected = groups.size - accepted;
    const status = accepted === 0 && groups.size > 0 ? "failed" : rejected ? "partial" : "succeeded";
    const limitsNote = CSV_LIMITS + (partialRefunds ? ` ${partialRefunds} partially refunded order(s) need manual quantity review.` : "");
    await tx.update(s.importBatches).set({ status, rowsAccepted: accepted, rowsRejected: rejected, errors, coverageFrom: minCreated, coverageTo: maxCreated, limitsNote }).where(eq(s.importBatches.id, batch.id));
    const connId = `shopify-${input.storeId}`;
    const [conn] = await tx.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, connId));
    if (conn && minCreated) {
      const oldest = !conn.oldestCoveredAt || minCreated < conn.oldestCoveredAt ? minCreated : conn.oldestCoveredAt;
      await tx.update(s.sourceConnections).set({ oldestCoveredAt: oldest, coverageNotes: [conn.coverageNotes, `CSV import ${input.filename}: ${accepted} order(s) from ${minCreated.toISOString().slice(0, 10)}`].filter(Boolean).join("\n") }).where(eq(s.sourceConnections.id, connId));
    }
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "import_shopify_csv", entityType: "import_batch", entityId: batch.id, storeId: input.storeId, newValue: { filename: input.filename, accepted, rejected } });
    return { batchId: batch.id, status, rowsTotal: groups.size, rowsAccepted: accepted, rowsRejected: rejected, errors, limitsNote };
  });
}

/** Shopify export timestamps look like "2026-03-01 14:22:05 +0400". */
export function parseShopifyCsvDate(v: string | undefined | null): Date | null {
  if (!v || !v.trim()) return null;
  const m = v.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}):?(\d{2})$/);
  const d = m ? new Date(`${m[1]}T${m[2].length === 5 ? m[2] + ":00" : m[2]}${m[3]}:${m[4]}`) : new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

async function touchWarehouse(db: Executor) {
  const now = new Date();
  await db.update(s.sourceConnections).set({ lastAttemptAt: now, lastSuccessAt: now, sourceDataAt: now, status: "connected", lastError: null }).where(eq(s.sourceConnections.id, "warehouse"));
}
