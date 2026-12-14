/**
 * Loads the SYNTHETIC demo dataset through the production code paths:
 * fixture adapters → sync engine → single writer; manifest/ledger import services;
 * workflow actions (holds, notices, ETAs, restock proposals); reconciliation.
 * Only historical split records are inserted directly (they predate the shipments, which
 * the live "record split" action would correctly refuse once units are already shipped),
 * plus — demo only — the example "Send to ALEX" requests and the backdating of the
 * 14-day history's packing audit rows to their fixture booking times (so the Team page
 * shows who processed what, when).
 */
import { and, eq, inArray } from "drizzle-orm";
import bcrypt from "bcryptjs";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { buildDemo, type DemoData } from "@/fixtures/demo";
import { FixtureShopifySource } from "@/adapters/shopify/fixture";
import { DEFAULT_NORMALIZE } from "@/adapters/shopify/normalize";
import { carrierSourceFor, shopifySourceFor } from "@/adapters/registry";
import { runCarrierSync, runShopifySync } from "@/sync/engine";
import { reconcile, withDeferredReconcile } from "@/reconcile/engine";
import { bootstrapConfig } from "./bootstrap";
import { importLedger, importManifest } from "./imports";
import { addAwbsToTracking, createStockNotice, decideRestockProposal, generateRestockProposals, placeHold, recordPacking, releasePreorder, updatePreorderEta } from "./actions";
import { audit } from "./audit";
import { SYSTEM_ACTOR, type Actor } from "./actor";
import { generateBrief, sopInsights } from "@/alex/alex";
import { pushTrackingUpdate } from "./tracking";
import { AWB_RE } from "@/domain/tracking-plan";

export const DEMO_USERS: { email: string; name: string; role: s.Role; stores: string[] }[] = [
  { email: "lead@demo.local", name: "Lena (Admin / Owner)", role: "admin", stores: [] },
  { email: "warehouse.me@demo.local", name: "Omar (Warehouse DXB)", role: "warehouse", stores: ["me"] },
  { email: "warehouse.ksa@demo.local", name: "Faisal (Warehouse RUH)", role: "warehouse", stores: ["ksa"] },
  { email: "dispatch@demo.local", name: "Priya (Logistics)", role: "dispatch", stores: ["me", "ksa"] },
  { email: "cs@demo.local", name: "Sara (Customer Service)", role: "customer_service", stores: ["me", "ksa"] },
  { email: "cs.ksa@demo.local", name: "Noura (CS KSA only)", role: "customer_service", stores: ["ksa"] },
  { email: "ops@demo.local", name: "Maya (Operations Specialist)", role: "ops_manager", stores: ["me", "ksa"] },
  // The owner's OpenClaw agent: a token-only service account (cannot sign in). Its agent
  // token (process scope) acts as this user.
  { email: "alex.openclaw@demo.local", name: "ALEX (OpenClaw)", role: "openclaw_agent", stores: ["me", "ksa"] },
];

export interface DemoLoadResult {
  anchor: Date;
  users: Record<string, string>;
  data: DemoData;
}

export async function loadDemo(db: DB, opts: { anchor?: Date; password: string; log?: (m: string) => void }): Promise<DemoLoadResult> {
  const log = opts.log ?? (() => {});
  const data = buildDemo(opts.anchor ?? new Date());
  await bootstrapConfig(db, { mode: "demo" });
  await db.update(s.sourceConnections).set({ identity: { demoAnchor: data.anchor.toISOString() } }).where(eq(s.sourceConnections.id, "warehouse"));

  // users
  const hash = await bcrypt.hash(opts.password, 11);
  const users: Record<string, string> = {};
  for (const u of DEMO_USERS) {
    const [row] = await db.insert(s.users).values({ email: u.email, name: u.name, role: u.role, passwordHash: hash }).onConflictDoNothing().returning({ id: s.users.id });
    const id = row?.id ?? (await db.select({ id: s.users.id }).from(s.users).where(eq(s.users.email, u.email)))[0].id;
    users[u.email] = id;
    for (const st of u.stores) await db.insert(s.userStores).values({ userId: id, storeId: st }).onConflictDoNothing();
  }
  const lead: Actor = { id: users["lead@demo.local"], name: "Lena (Admin / Owner)", role: "admin", storeIds: ["me", "ksa"] };
  const conns = await db.select().from(s.sourceConnections);
  const conn = (id: string) => conns.find((c) => c.id === id)!;

  const whActor: Actor = { id: users["warehouse.me@demo.local"], name: "Omar (Warehouse DXB)", role: "warehouse", storeIds: ["me"] };
  const restockIds: string[] = [];
  await withDeferredReconcile(db, async () => {
  log("Shopify backfill (fixture adapters → writer)");
  for (const id of ["shopify-me", "shopify-ksa"]) {
    const r = await runShopifySync(db, shopifySourceFor(conn(id), data), { connectionId: id, kind: "backfill", pageSize: 25, now: data.anchor });
    log(`  ${id}: ${r.status} seen=${r.recordsSeen} upserted=${r.recordsUpserted}`);
  }

  log("Stock notices (warehouse)");
  for (const n of data.stockNotices) {
    const id = await createStockNotice(db, whActor, { sku: n.sku, warehouseId: n.warehouseId, kind: n.kind, qty: n.qty, effectiveAt: n.effectiveAt, notes: n.notes, active: n.active });
    if (n.kind === "restock" && n.active) restockIds.push(id);
  }

  log("Packing manifest + washer ledger imports");
  const m = await importManifest(db, lead, { filename: "demo-packing-manifest.csv", rows: data.manifest.map((r) => ({ ...r })) });
  log(`  manifest: ${m.status} accepted=${m.rowsAccepted} rejected=${m.rowsRejected}`);
  const l = await importLedger(db, lead, { filename: "demo-washer-ledger-snapshot.csv", csv: data.ledgerCsv });
  log(`  ledger: ${l.status} accepted=${l.rowsAccepted} rejected=${l.rowsRejected}`);

  // AWBs copied from the day's label PDFs (one orphan, one with an ambiguous bare reference).
  const dispatchActor: Actor = { id: users["dispatch@demo.local"], name: "Priya (Logistics)", role: "dispatch", storeIds: ["me", "ksa"] };
  await addAwbsToTracking(db, dispatchActor, { carrierAccountId: "smsa-uae", awbs: ["2909999999"] });
  await addAwbsToTracking(db, dispatchActor, { carrierAccountId: "smsa-ksa", awbs: ["3109999001"] });

  log("Carrier backfill (fixture adapters → writer)");
  for (const id of ["smsa-uae", "smsa-ksa", "geohaul-ksa"]) {
    const r = await runCarrierSync(db, carrierSourceFor(conn(id), data), { kind: "backfill", now: data.anchor });
    log(`  ${id}: ${r.status} seen=${r.recordsSeen} notes=${r.notes.length}`);
  }

  log("14-day history: packing recorded per person (Omar, Priya, Faisal)");
  {
    const omar = whActor;
    const faisal: Actor = { id: users["warehouse.ksa@demo.local"], name: "Faisal (Warehouse RUH)", role: "warehouse", storeIds: ["ksa"] };
    for (const h of data.history) {
      const [o] = await db.select().from(s.orders).where(and(eq(s.orders.storeId, h.storeId), eq(s.orders.orderNumber, h.orderNumber)));
      if (!o) continue;
      const [ob] = await db.select().from(s.obligations).where(and(eq(s.obligations.orderId, o.id), eq(s.obligations.componentSku, h.sku)));
      if (!ob) continue;
      if (h.packer === "priya") {
        // Logistics records AWBs through a manifest import (no packing right).
        const r = await importManifest(db, dispatchActor, { filename: `demo-dispatch-${h.orderNumber.slice(1)}.csv`, rows: [{ carrierAccountId: h.carrierAccountId, awb: h.awb, pieceId: "", storeId: h.storeId, orderNumber: h.orderNumber, sku: h.sku, qty: 1, packedAt: h.bookedAt }] });
        await db.update(s.auditLog).set({ at: h.bookedAt }).where(and(eq(s.auditLog.action, "import_manifest"), eq(s.auditLog.entityId, r.batchId)));
      } else {
        await recordPacking(db, h.packer === "omar" ? omar : faisal, { obligationId: ob.id, carrierAccountId: h.carrierAccountId, awb: h.awb, qty: 1 });
        await db.update(s.auditLog).set({ at: h.bookedAt }).where(and(eq(s.auditLog.action, "record_packing"), eq(s.auditLog.entityId, ob.id)));
      }
    }
  }

  log("Historical split records");
  const skus = await db.select().from(s.skus);
  const fpa = skus.find((k) => k.sku === "FPA-0001")!;
  for (const sp of data.splits) {
    const [order] = await db.select().from(s.orders).where(and(eq(s.orders.storeId, sp.storeId), eq(s.orders.orderNumber, sp.orderNumber)));
    if (!order) continue;
    const [line] = await db.select().from(s.orderLines).where(and(eq(s.orderLines.orderId, order.id), eq(s.orderLines.sku, sp.bundleSku)));
    const obs = await db.select().from(s.obligations).where(eq(s.obligations.lineId, line.id));
    const policy = obs[0].bundlePolicy === "fpa_washer_split" ? "fpa_washer_split" : "partial_release";
    const currency = line.currency ?? "AED";
    await db.insert(s.fulfillmentSplits).values({
      storeId: sp.storeId,
      orderId: order.id,
      lineId: line.id,
      policyApplied: policy,
      shipNow: sp.shipNow,
      deferred: obs.filter((o) => !sp.shipNow.some((x) => x.componentSku === o.componentSku)).map((o) => ({ componentSku: o.componentSku, qty: o.qtyPerUnit * line.currentQuantity })),
      reason: sp.reason,
      shipNowAwb: sp.awb,
      requiredDeclaredValue: policy === "fpa_washer_split" ? fpa.standaloneValue[currency] ?? null : null,
      requiredDeclaredCurrency: policy === "fpa_washer_split" ? currency : null,
      status: "approved",
      createdBy: users["dispatch@demo.local"],
      createdAt: sp.at,
      approvedBy: users["dispatch@demo.local"],
      approvedAt: sp.at,
    });
  }

  log("Holds, stock notices, preorder ETAs");
  const findOb = async (storeId: string, orderNumber: string, sku: string | null) => {
    const [o] = await db.select().from(s.orders).where(and(eq(s.orders.storeId, storeId), eq(s.orders.orderNumber, orderNumber)));
    if (!o) return { order: null, ob: null };
    if (!sku) return { order: o, ob: null };
    const [ob] = await db.select().from(s.obligations).where(and(eq(s.obligations.orderId, o.id), eq(s.obligations.componentSku, sku)));
    return { order: o, ob: ob ?? null };
  };
  const cs: Actor = { id: users["cs@demo.local"], name: "Sara (Customer Service)", role: "customer_service", storeIds: ["me", "ksa"] };
  for (const h of data.holds) {
    const { order, ob } = await findOb(h.storeId, h.orderNumber, h.sku);
    if (!order) continue;
    await placeHold(db, h.sku ? lead : cs, { obligationId: ob?.id, orderId: ob ? undefined : order.id, reasonCode: h.reasonCode, reason: h.reason, at: h.at });
  }
  for (const e of data.preorderEtas) {
    const { ob } = await findOb(e.storeId, e.orderNumber, e.sku);
    if (!ob) continue;
    if (e.original) await updatePreorderEta(db, cs, { obligationId: ob.id, currentPromisedDate: e.original, reason: "Promised at sale" });
    if (e.current && e.current !== e.original) await updatePreorderEta(db, cs, { obligationId: ob.id, currentPromisedDate: e.current, reason: e.reason });
  }
  for (const r of data.preorderReleases) {
    const { ob } = await findOb(r.storeId, r.orderNumber, r.sku);
    if (ob) await releasePreorder(db, lead, { obligationId: ob.id, at: r.at });
  }

  });

  log("Restock proposals (oldest first) — lead approves the first two");
  for (const id of restockIds) {
    await generateRestockProposals(db, whActor, { noticeId: id });
    const props = await db.select().from(s.restockProposals).where(and(eq(s.restockProposals.stockNoticeId, id), eq(s.restockProposals.status, "proposed"), eq(s.restockProposals.outcome, "propose_release")));
    props.sort((a, b) => a.rank - b.rank);
    await withDeferredReconcile(db, async () => {
      for (const p of props.slice(0, 2)) await decideRestockProposal(db, lead, { proposalId: p.id, decision: "approved", at: new Date(data.anchor.getTime() - 30 * 60000) });
    });
  }

  log("Simulated incident: KSA Shopify incremental run throttled (demo)");
  const ksa = new FixtureShopifySource("ksa", data.shopify.ksa, { ...DEFAULT_NORMALIZE, storeId: "ksa" }, "throttle");
  await runShopifySync(db, ksa, { connectionId: "shopify-ksa", kind: "incremental", now: data.anchor });
  await db
    .update(s.sourceConnections)
    .set({ lastSuccessAt: new Date(Date.now() - 140 * 60000), coverageNotes: "DEMO: last successful sync backdated to show a stale feed after a throttled run. Data shown is the last good snapshot." })
    .where(eq(s.sourceConnections.id, "shopify-ksa"));

  const summary = await reconcile(db);

  log("Example requests to ALEX (OpenClaw) — demo only, never sent");
  {
    const maya: Actor = { id: users["ops@demo.local"], name: "Maya (Operations Specialist)", role: "ops_manager", storeIds: ["me", "ksa"] };
    const alexUser = { id: users["alex.openclaw@demo.local"], name: "ALEX (OpenClaw)" };
    for (const r of data.openclawRequests) {
      const found = [];
      for (const it of r.items) {
        const [o] = await db.select().from(s.orders).where(and(eq(s.orders.storeId, it.storeId), eq(s.orders.orderNumber, it.orderNumber)));
        if (!o) continue;
        const obs = await db.select().from(s.obligations).where(eq(s.obligations.orderId, o.id));
        const pending = obs.filter((x) => x.status === "ready" || it.status === "processed").map((x) => `${x.componentSku} ×${Math.max(1, x.orderedQty - x.canceledQty)}`).join(", ") || "see order";
        found.push({ it, o, pending });
      }
      if (!found.length) continue;
      const [req] = await db
        .insert(s.openclawRequests)
        .values({ createdAt: r.at, requestedBy: maya.id, requestedByName: maya.name, storeIds: [...new Set(found.map((f) => f.o.storeId))].sort(), itemCount: found.length, idempotencyKey: `bbd-process-demo-${r.at.getTime()}`, notifyStatus: r.notify })
        .returning();
      await db.update(s.openclawRequests).set({ idempotencyKey: `bbd-process-${req.id}` }).where(eq(s.openclawRequests.id, req.id));
      await db.insert(s.openclawRequestItems).values(
        found.map(({ it, o, pending }) => ({
          requestId: req.id,
          orderId: o.id,
          storeId: o.storeId,
          orderNumber: o.orderNumber,
          pendingSummary: pending,
          status: it.status,
          resultAwb: it.awb ?? null,
          resultNote: it.status === "processed" ? "AWB booked" : null,
          resultAt: it.resultAt ?? null,
          resultSource: it.status === "processed" ? ("openclaw" as const) : null,
          acknowledgedAt: it.status === "processed" ? r.at : null,
          createdAt: r.at,
          updatedAt: it.resultAt ?? r.at,
        })),
      );
      await audit(db, { actorUserId: maya.id, actorLabel: maya.name, action: "openclaw_request", entityType: "openclaw_request", entityId: req.id, storeId: found.length === 1 ? found[0].o.storeId : null, newValue: { orders: found.map((f) => ({ store: f.o.storeId, orderNumber: f.o.orderNumber })), note: false, demo: true } });
      await db.update(s.auditLog).set({ at: r.at }).where(and(eq(s.auditLog.action, "openclaw_request"), eq(s.auditLog.entityId, req.id)));
      for (const { it, o } of found.filter((f) => f.it.status === "processed")) {
        await audit(db, { actorUserId: alexUser.id, actorLabel: alexUser.name, action: "openclaw_result", entityType: "order", entityId: o.id, storeId: o.storeId, newValue: { requestId: req.id, status: "processed", awb: it.awb ?? null }, reason: "AWB booked" });
        await db.update(s.auditLog).set({ at: it.resultAt ?? r.at }).where(and(eq(s.auditLog.action, "openclaw_result"), eq(s.auditLog.entityId, o.id), inArray(s.auditLog.actorUserId, [alexUser.id])));
      }
    }
  }
  log("Example AWB updates (Logistics) — saved in the app only, never sent to Shopify");
  {
    const priya: Actor = { id: users["dispatch@demo.local"], name: "Priya (Logistics)", role: "dispatch", storeIds: ["me", "ksa"] };
    for (const ex of [
      { storeId: "me", account: "smsa-uae", carrier: "smsa" as const },
      { storeId: "ksa", account: "geohaul-ksa", carrier: "geohaul" as const },
    ]) {
      const candidates = await db
        .select({ orderId: s.parcels.orderId, awb: s.parcels.awb })
        .from(s.parcels)
        .innerJoin(s.orders, eq(s.orders.id, s.parcels.orderId))
        .where(and(eq(s.parcels.storeId, ex.storeId), eq(s.parcels.carrierAccountId, ex.account), eq(s.parcels.matchStatus, "matched"), eq(s.parcels.pieceId, ""), eq(s.orders.test, false)))
        .orderBy(s.parcels.awb);
      const pick = candidates.find((c) => c.orderId && AWB_RE.test(c.awb));
      if (!pick?.orderId) continue;
      // The order already carries this AWB, so saving it changes no stage. Never "sent":
      // no demo row may claim it reached Shopify.
      const r = await pushTrackingUpdate(db, priya, { orderId: pick.orderId, carrier: ex.carrier, carrierAccountId: ex.account, awb: pick.awb, saveOnly: true }, { skipReconcile: true });
      if (r.updateId) await db.update(s.shopifyTrackingUpdates).set({ status: "saved", lastErrorCode: "demo", lastError: "Demo – not sent to Shopify" }).where(eq(s.shopifyTrackingUpdates.id, r.updateId));
    }
  }
  log(`Reconciled: ${summary.obligations} items, ${summary.parcels} parcels, ${summary.casesDetected} open conditions`);
  const brief = await generateBrief(db, SYSTEM_ACTOR, { slot: "adhoc", store: "all" });
  log(`Brief generated (${brief.mode})`);
  const sop = await sopInsights(db, { minCases: 2 });
  log(`SOP insights: ${sop.length} proposal(s) for Lead review`);
  return { anchor: data.anchor, users, data };
}
