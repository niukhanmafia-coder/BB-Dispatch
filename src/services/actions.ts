/**
 * Human workflow actions. Each one: checks role permission and store scope, validates,
 * writes facts (never derived quantities), records an audit entry, then re-runs the
 * deterministic reconciliation so every screen reflects the change immediately.
 *
 * None of these call Shopify, SMSA or GeoHaul. The app cannot create/cancel AWBs, change
 * inventory, refund, or message customers. Its one Shopify write — tracking on fulfilment
 * (docs/ROLES_AND_TRACKING.md) — lives in services/tracking.ts, not here.
 */
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { reconcile } from "@/reconcile/engine";
import { planSplit } from "@/domain/splits";
import { proposeRestockAllocation, isWasherSku } from "@/domain/washers";
import { paymentCleared } from "@/domain/eligibility";
import { validateCalendarConfig } from "@/domain/calendar";
import { applyStatusMappings, ensureParcel } from "@/sync/writer";
import { audit } from "./audit";
import { requireCan, requireStore, ValidationError, type Actor } from "./actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { inOpsWindow, opsWindowStart, tooOldMessage } from "@/domain/window";
import { caseInWindow } from "./queries";

const txt = (v: unknown, max = 500) => String(v ?? "").trim().slice(0, max);

/**
 * Operations window (owner's rule): an order placed before it is hidden from operations and
 * cannot be changed here — enforced on the server, so a crafted form post or an ALEX action
 * cannot change it either.
 */
async function requireOrderInWindow(db: Executor, orderId: string | null | undefined, now: Date) {
  if (!orderId) return;
  const [o] = await db.select({ createdAt: s.orders.sourceCreatedAt }).from(s.orders).where(eq(s.orders.id, orderId));
  if (o && !inOpsWindow(o.createdAt, now)) throw new ValidationError(tooOldMessage());
}

async function obligationInScope(db: Executor, actor: Actor, obligationId: string, now = new Date()) {
  const [ob] = await db.select().from(s.obligations).where(eq(s.obligations.id, obligationId));
  if (!ob) throw new ValidationError("Item not found");
  requireStore(actor, ob.storeId);
  await requireOrderInWindow(db, ob.orderId, now);
  return ob;
}
async function orderInScope(db: Executor, actor: Actor, orderId: string, now = new Date()) {
  const [o] = await db.select().from(s.orders).where(eq(s.orders.id, orderId));
  if (!o) throw new ValidationError("Order not found");
  requireStore(actor, o.storeId);
  if (!inOpsWindow(o.sourceCreatedAt, now)) throw new ValidationError(tooOldMessage());
  return o;
}
/** A case the actor may change: in one of their stores, and inside the operations window (caseInWindow). */
async function caseInScope(db: Executor, actor: Actor, caseId: string, now = new Date()) {
  const [c] = await db.select().from(s.reviewCases).where(eq(s.reviewCases.id, caseId));
  if (!c) throw new ValidationError("Case not found");
  if (c.storeId) requireStore(actor, c.storeId);
  // A case of an order placed before the window (or of an old unmatched parcel) is frozen.
  const [inWindow] = await db.select({ id: s.reviewCases.id }).from(s.reviewCases).where(and(eq(s.reviewCases.id, c.id), caseInWindow(now)));
  if (!inWindow) throw new ValidationError(tooOldMessage());
  return c;
}
async function assertAssignee(db: Executor, userId: string | null, storeId: string | null) {
  if (!userId) return;
  const [u] = await db.select().from(s.users).where(and(eq(s.users.id, userId), eq(s.users.active, true)));
  if (!u) throw new ValidationError("Assignee not found");
  if (u.role !== "admin" && storeId) {
    const ok = await db.select().from(s.userStores).where(and(eq(s.userStores.userId, userId), eq(s.userStores.storeId, storeId)));
    if (!ok.length) throw new ValidationError(`${u.name} does not have access to store ${storeId.toUpperCase()}`);
  }
}

// ------------------------------------------------------------------ ownership

export async function assignObligations(db: DB, actor: Actor, input: { obligationIds: string[]; ownerUserId: string | null; nextAction?: string; nextActionDueAt?: Date | null }) {
  requireCan(actor, "queue.assign");
  if (!input.obligationIds.length) throw new ValidationError("Nothing selected");
  if (input.obligationIds.length > 500) throw new ValidationError("Too many items selected (max 500)");
  await db.transaction(async (tx) => {
    for (const id of input.obligationIds) {
      const ob = await obligationInScope(tx, actor, id);
      await assertAssignee(tx, input.ownerUserId, ob.storeId);
      const patch: Partial<typeof s.obligations.$inferInsert> = { ownerUserId: input.ownerUserId, updatedAt: new Date() };
      if (input.nextAction !== undefined) patch.nextAction = txt(input.nextAction) || null;
      if (input.nextActionDueAt !== undefined) patch.nextActionDueAt = input.nextActionDueAt;
      await tx.update(s.obligations).set(patch).where(eq(s.obligations.id, id));
      await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "assign", entityType: "obligation", entityId: id, storeId: ob.storeId, oldValue: { owner: ob.ownerUserId, nextAction: ob.nextAction }, newValue: { owner: input.ownerUserId, nextAction: patch.nextAction ?? ob.nextAction } });
    }
  });
}

export async function assignCase(db: DB, actor: Actor, input: { caseId: string; ownerUserId: string | null; nextAction?: string; dueAt?: Date | null }) {
  requireCan(actor, "case.assign");
  await db.transaction(async (tx) => {
    const c = await caseInScope(tx, actor, input.caseId);
    await assertAssignee(tx, input.ownerUserId, c.storeId);
    const patch: Partial<typeof s.reviewCases.$inferInsert> = { ownerUserId: input.ownerUserId, status: c.status === "open" ? "in_progress" : c.status };
    if (input.nextAction) patch.nextAction = txt(input.nextAction);
    if (input.dueAt !== undefined && input.dueAt) patch.dueAt = input.dueAt;
    await tx.update(s.reviewCases).set(patch).where(eq(s.reviewCases.id, c.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "assign_case", entityType: "review_case", entityId: c.id, storeId: c.storeId, oldValue: { owner: c.ownerUserId }, newValue: { owner: input.ownerUserId, nextAction: patch.nextAction } });
  });
}

export async function resolveCase(db: DB, actor: Actor, input: { caseId: string; resolution: string; dismiss?: boolean }) {
  requireCan(actor, "case.resolve");
  const resolution = txt(input.resolution, 1000);
  if (resolution.length < 5) throw new ValidationError("Describe how the case was resolved");
  await db.transaction(async (tx) => {
    const c = await caseInScope(tx, actor, input.caseId);
    if (c.status === "resolved" || c.status === "dismissed") throw new ValidationError("Case already closed");
    if (["unmapped_status"].includes(c.type) && actor.role !== "admin") throw new ValidationError("Only the Admin / Owner can close this case type");
    await tx.update(s.reviewCases).set({ status: input.dismiss ? "dismissed" : "resolved", resolvedAt: new Date(), resolvedBy: actor.id, resolution, autoResolved: false }).where(eq(s.reviewCases.id, c.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: input.dismiss ? "dismiss_case" : "resolve_case", entityType: "review_case", entityId: c.id, storeId: c.storeId, oldValue: { status: c.status }, newValue: { status: input.dismiss ? "dismissed" : "resolved" }, reason: resolution });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ evidence

/** Warehouse confirms which component units went into which parcel. */
export async function recordPacking(db: DB, actor: Actor, input: { obligationId: string; carrierAccountId: string; awb: string; pieceId?: string; qty: number; note?: string }) {
  requireCan(actor, "evidence.packing");
  if (!Number.isInteger(input.qty) || input.qty <= 0) throw new ValidationError("Quantity must be a positive whole number");
  const awb = txt(input.awb, 40).toUpperCase();
  if (!/^[A-Z0-9-]{4,40}$/.test(awb)) throw new ValidationError("Invalid AWB");
  await db.transaction(async (tx) => {
    const ob = await obligationInScope(tx, actor, input.obligationId);
    const [acct] = await tx.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.id, input.carrierAccountId));
    if (!acct || !acct.storeIds.includes(ob.storeId)) throw new ValidationError("Carrier account does not ship for this store");
    const parcelId = await ensureParcel(tx, { carrierAccountId: acct.id, carrier: acct.carrier, awb, pieceId: input.pieceId, bookedAt: new Date(), bindOrder: { orderId: ob.orderId, storeId: ob.storeId } });
    const [ev] = await tx
      .insert(s.evidence)
      .values({ kind: "packing_manifest", storeId: ob.storeId, orderId: ob.orderId, parcelId, obligationId: ob.id, summary: `Packed ${input.qty} × ${ob.componentSku} into AWB ${awb}`, metadata: { qty: input.qty, note: txt(input.note) }, submittedBy: actor.id, reviewStatus: "accepted", reviewedBy: actor.id, reviewedAt: new Date() })
      .returning({ id: s.evidence.id });
    const ref = `${acct.id}:${awb}:${(input.pieceId ?? "").toUpperCase()}:${ob.componentSku}`;
    const ins = await tx.insert(s.allocations).values({ parcelId, obligationId: ob.id, qty: input.qty, source: "warehouse_confirmation", manifestLineRef: ref, evidenceId: ev.id, confirmedBy: actor.id }).onConflictDoNothing().returning({ id: s.allocations.id });
    if (!ins.length) throw new ValidationError("This item is already recorded on that AWB — void the existing allocation first");
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "record_packing", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { awb, qty: input.qty } });
  });
  await reconcile(db);
}

export async function voidAllocation(db: DB, actor: Actor, input: { allocationId: string; reason: string }) {
  requireCan(actor, "evidence.packing");
  const reason = txt(input.reason);
  if (reason.length < 5) throw new ValidationError("A reason is required");
  await db.transaction(async (tx) => {
    const [a] = await tx.select().from(s.allocations).where(eq(s.allocations.id, input.allocationId));
    if (!a || a.status !== "active") throw new ValidationError("Allocation not found");
    const ob = await obligationInScope(tx, actor, a.obligationId);
    await tx.update(s.allocations).set({ status: "voided", voidedBy: actor.id, voidReason: reason }).where(eq(s.allocations.id, a.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "void_allocation", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, oldValue: { allocationId: a.id, qty: a.qty }, reason });
  });
  await reconcile(db);
}

/** Dispatch submits handover proof (e.g. signed carrier manifest). Counts only once a Lead accepts it. */
export async function submitHandoverProof(db: DB, actor: Actor, input: { parcelId: string; handoverAt: Date; summary: string; externalUrl?: string }) {
  requireCan(actor, "evidence.handover.submit");
  if (isNaN(input.handoverAt.getTime()) || input.handoverAt > new Date()) throw new ValidationError("Handover time must be in the past");
  const summary = txt(input.summary);
  if (summary.length < 5) throw new ValidationError("Describe the proof (e.g. signed SMSA pickup sheet, run 15:00)");
  const url = input.externalUrl ? txt(input.externalUrl, 1000) : null;
  if (url && !/^https:\/\//.test(url)) throw new ValidationError("Evidence link must be https://");
  await db.transaction(async (tx) => {
    const [p] = await tx.select().from(s.parcels).where(eq(s.parcels.id, input.parcelId));
    if (!p) throw new ValidationError("Parcel not found");
    requireStore(actor, p.storeId);
    await requireOrderInWindow(tx, p.orderId, new Date());
    const [ev] = await tx
      .insert(s.evidence)
      .values({ kind: "handover_proof", storeId: p.storeId, orderId: p.orderId, parcelId: p.id, summary, externalUrl: url, metadata: { handoverAt: input.handoverAt.toISOString() }, submittedBy: actor.id, reviewStatus: "pending" })
      .returning({ id: s.evidence.id });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "submit_handover_proof", entityType: "parcel", entityId: p.id, storeId: p.storeId, newValue: { evidenceId: ev.id, handoverAt: input.handoverAt } });
  });
}

/** Customer Service submits refund/cancellation confirmation that closes owed units. Lead review required. */
export async function submitClosure(db: DB, actor: Actor, input: { obligationId: string; units: number; kind: "refund_confirmation" | "cancellation_confirmation"; summary: string; externalUrl?: string }) {
  requireCan(actor, "evidence.closure.submit");
  if (!Number.isInteger(input.units) || input.units <= 0) throw new ValidationError("Units must be a positive whole number");
  const summary = txt(input.summary);
  if (summary.length < 5) throw new ValidationError("Describe the confirmation");
  await db.transaction(async (tx) => {
    const ob = await obligationInScope(tx, actor, input.obligationId);
    if (input.units > ob.stillOwedQty) throw new ValidationError(`Only ${ob.stillOwedQty} unit(s) are owed`);
    const [ev] = await tx
      .insert(s.evidence)
      .values({ kind: input.kind, storeId: ob.storeId, orderId: ob.orderId, obligationId: ob.id, summary, externalUrl: input.externalUrl ? txt(input.externalUrl, 1000) : null, metadata: { units: input.units }, submittedBy: actor.id })
      .returning({ id: s.evidence.id });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "submit_closure", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { evidenceId: ev.id, units: input.units, kind: input.kind } });
  });
}

export async function reviewEvidence(db: DB, actor: Actor, input: { evidenceId: string; decision: "accepted" | "rejected"; note?: string }) {
  requireCan(actor, "evidence.review");
  await db.transaction(async (tx) => {
    const [ev] = await tx.select().from(s.evidence).where(eq(s.evidence.id, input.evidenceId));
    if (!ev) throw new ValidationError("Evidence not found");
    requireStore(actor, ev.storeId);
    await requireOrderInWindow(tx, ev.orderId, new Date());
    if (ev.reviewStatus !== "pending") throw new ValidationError("Evidence already reviewed");
    if (ev.submittedBy && ev.submittedBy === actor.id && input.decision === "accepted") throw new ValidationError("Evidence must be accepted by someone other than the submitter");
    await tx.update(s.evidence).set({ reviewStatus: input.decision, reviewedBy: actor.id, reviewedAt: new Date(), reviewNote: txt(input.note) || null }).where(eq(s.evidence.id, ev.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: `evidence_${input.decision}`, entityType: "evidence", entityId: ev.id, storeId: ev.storeId, newValue: { kind: ev.kind }, reason: input.note });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ holds

export async function placeHold(db: DB, actor: Actor, input: { obligationId?: string; orderId?: string; reasonCode: string; reason: string; at?: Date }) {
  requireCan(actor, "hold.place");
  const codes = ["declared_value_correction", "refund_pending", "customer_request", "address", "stop_shipment", "other"];
  if (!codes.includes(input.reasonCode)) throw new ValidationError("Unknown hold reason");
  const reason = txt(input.reason);
  if (reason.length < 5) throw new ValidationError("Describe the hold reason");
  let id = "";
  await db.transaction(async (tx) => {
    let storeId: string;
    if (input.obligationId) storeId = (await obligationInScope(tx, actor, input.obligationId, input.at)).storeId;
    else if (input.orderId) storeId = (await orderInScope(tx, actor, input.orderId, input.at)).storeId;
    else throw new ValidationError("Choose an item or order");
    const orderId = input.orderId ?? (await tx.select({ o: s.obligations.orderId }).from(s.obligations).where(eq(s.obligations.id, input.obligationId!)))[0].o;
    const [h] = await tx
      .insert(s.holds)
      .values({ scope: input.obligationId ? "obligation" : "order", obligationId: input.obligationId ?? null, orderId, storeId, reasonCode: input.reasonCode, reason, createdBy: actor.id, createdAt: input.at ?? new Date() })
      .returning({ id: s.holds.id });
    id = h.id;
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "place_hold", entityType: "hold", entityId: h.id, storeId, newValue: { reasonCode: input.reasonCode, reason } });
  });
  await reconcile(db);
  return id;
}

export async function confirmHold(db: DB, actor: Actor, input: { holdId: string }) {
  requireCan(actor, "hold.confirm");
  await db.transaction(async (tx) => {
    const [h] = await tx.select().from(s.holds).where(eq(s.holds.id, input.holdId));
    if (!h || !h.active) throw new ValidationError("Active hold not found");
    requireStore(actor, h.storeId);
    await requireOrderInWindow(tx, h.orderId, new Date());
    await tx.update(s.holds).set({ confirmedBy: actor.id, confirmedAt: new Date() }).where(eq(s.holds.id, h.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "confirm_hold", entityType: "hold", entityId: h.id, storeId: h.storeId });
  });
}

export async function releaseHold(db: DB, actor: Actor, input: { holdId: string; note: string }) {
  requireCan(actor, "hold.release");
  const note = txt(input.note);
  if (note.length < 5) throw new ValidationError("Add a release note");
  await db.transaction(async (tx) => {
    const [h] = await tx.select().from(s.holds).where(eq(s.holds.id, input.holdId));
    if (!h || !h.active) throw new ValidationError("Active hold not found");
    requireStore(actor, h.storeId);
    await requireOrderInWindow(tx, h.orderId, new Date());
    await tx.update(s.holds).set({ active: false, releasedBy: actor.id, releasedAt: new Date(), releaseNote: note }).where(eq(s.holds.id, h.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "release_hold", entityType: "hold", entityId: h.id, storeId: h.storeId, reason: note });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ stock & restock

export async function createStockNotice(db: DB, actor: Actor, input: { sku: string; warehouseId: string; kind: "out_of_stock" | "restock"; qty: number | null; effectiveAt?: Date; notes?: string; active?: boolean }) {
  requireCan(actor, "stock.notice");
  const sku = txt(input.sku, 64).toUpperCase();
  const [k] = await db.select().from(s.skus).where(eq(s.skus.sku, sku));
  if (!k) throw new ValidationError(`Unknown SKU ${sku}`);
  if (input.kind === "restock" && (!Number.isInteger(input.qty) || (input.qty ?? 0) <= 0)) throw new ValidationError("Restock quantity must be a positive whole number");
  const [n] = await db
    .insert(s.stockNotices)
    .values({ sku, warehouseId: input.warehouseId, kind: input.kind, qtyAvailable: input.qty, effectiveAt: input.effectiveAt ?? new Date(), notes: txt(input.notes) || null, createdBy: actor.id, active: input.active ?? true, closedAt: input.active === false ? new Date() : null })
    .returning({ id: s.stockNotices.id });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "stock_notice", entityType: "stock_notice", entityId: n.id, newValue: { sku, warehouse: input.warehouseId, kind: input.kind, qty: input.qty } });
  await reconcile(db);
  return n.id;
}

export async function closeStockNotice(db: DB, actor: Actor, input: { noticeId: string }) {
  requireCan(actor, "stock.notice");
  await db.update(s.stockNotices).set({ active: false, closedAt: new Date() }).where(eq(s.stockNotices.id, input.noticeId));
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "close_stock_notice", entityType: "stock_notice", entityId: input.noticeId });
  await reconcile(db);
}

/** Oldest-first restock proposal for a restock notice. Proposals only — a Lead approves. */
export async function generateRestockProposals(db: DB, actor: Actor, input: { noticeId: string }) {
  requireCan(actor, "stock.notice");
  return db.transaction(async (tx) => {
    const [n] = await tx.select().from(s.stockNotices).where(eq(s.stockNotices.id, input.noticeId));
    if (!n || n.kind !== "restock" || !n.active) throw new ValidationError("Active restock notice not found");
    await tx.update(s.restockProposals).set({ status: "superseded" }).where(and(eq(s.restockProposals.stockNoticeId, n.id), eq(s.restockProposals.status, "proposed")));
    const alreadyApproved = await tx.select().from(s.restockProposals).where(and(eq(s.restockProposals.stockNoticeId, n.id), eq(s.restockProposals.status, "approved")));
    const used = alreadyApproved.reduce((a, p) => a + p.qty, 0);
    const rows = await tx
      .select({ ob: s.obligations, order: s.orders })
      .from(s.obligations)
      .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
      // Only orders inside the operations window: stock is never proposed for hidden orders.
      .where(and(eq(s.obligations.componentSku, n.sku), eq(s.orders.warehouseId, n.warehouseId), eq(s.orders.test, false), gte(s.orders.sourceCreatedAt, opsWindowStart(new Date())), inArray(s.obligations.status, ["blocked", "ready", "booked_no_pickup", "on_hold", "needs_review"])));
    const approvedIds = new Set(alreadyApproved.map((p) => p.obligationId));
    const holds = await tx.select().from(s.holds).where(eq(s.holds.active, true));
    const cases = await tx.select().from(s.reviewCases).where(inArray(s.reviewCases.status, ["open", "in_progress"]));
    const candidates = rows
      .filter((r) => r.ob.stillOwedQty > 0 && !approvedIds.has(r.ob.id) && actor.storeIds.includes(r.ob.storeId))
      .map((r) => ({
        obligationId: r.ob.id,
        orderCreatedAt: r.order.sourceCreatedAt,
        orderNumber: r.order.orderNumber,
        storeId: r.order.storeId,
        stillOwed: r.ob.stillOwedQty,
        bookedQty: r.ob.bookedQty,
        status: r.ob.status,
        paymentOk: paymentCleared(r.order),
        orderCanceled: !!r.order.cancelledAt,
        activeStops: holds.filter((h) => (h.scope === "obligation" && h.obligationId === r.ob.id) || (h.scope === "order" && h.orderId === r.ob.orderId)).map((h) => `${h.reasonCode}: ${h.reason}`),
        openReview: cases.some((c) => c.obligationId === r.ob.id && c.type !== "missed_handover"),
      }));
    const proposals = proposeRestockAllocation((n.qtyAvailable ?? 0) - used, candidates);
    if (proposals.length) await tx.insert(s.restockProposals).values(proposals.map((p) => ({ stockNoticeId: n.id, obligationId: p.obligationId, rank: p.rank, qty: p.qty, checks: p.checks, outcome: p.outcome })));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "generate_restock_proposals", entityType: "stock_notice", entityId: n.id, newValue: { proposed: proposals.filter((p) => p.outcome === "propose_release").length, skipped: proposals.filter((p) => p.outcome === "skip").length } });
    return proposals;
  });
}

export async function decideRestockProposal(db: DB, actor: Actor, input: { proposalId: string; decision: "approved" | "rejected"; at?: Date }) {
  requireCan(actor, "restock.decide");
  await db.transaction(async (tx) => {
    const [p] = await tx.select().from(s.restockProposals).where(eq(s.restockProposals.id, input.proposalId));
    if (!p || p.status !== "proposed") throw new ValidationError("Open proposal not found");
    if (input.decision === "approved" && p.outcome !== "propose_release") throw new ValidationError("This candidate failed a check and cannot be approved");
    const ob = await obligationInScope(tx, actor, p.obligationId, input.at);
    await tx.update(s.restockProposals).set({ status: input.decision, decidedBy: actor.id, decidedAt: input.at ?? new Date() }).where(eq(s.restockProposals.id, p.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: `restock_${input.decision}`, entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { proposalId: p.id, qty: p.qty } });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ preorders

export async function updatePreorderEta(db: DB, actor: Actor, input: { obligationId: string; currentPromisedDate: string | null; reason: string; nextReviewAt?: Date | null; setOriginal?: boolean }) {
  requireCan(actor, "preorder.eta");
  const reason = txt(input.reason);
  if (reason.length < 3) throw new ValidationError("A reason is required for an ETA change");
  if (input.currentPromisedDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.currentPromisedDate)) throw new ValidationError("Date must be YYYY-MM-DD");
  await db.transaction(async (tx) => {
    const ob = await obligationInScope(tx, actor, input.obligationId);
    const [p] = await tx.select().from(s.preorders).where(eq(s.preorders.obligationId, ob.id));
    if (!p) throw new ValidationError("This item is not a preorder");
    const patch: Partial<typeof s.preorders.$inferInsert> = { currentPromisedDate: input.currentPromisedDate, reason, updatedAt: new Date() };
    // The ORIGINAL promise is recorded once and never overwritten by later changes.
    if (!p.originalPromisedDate && input.currentPromisedDate) patch.originalPromisedDate = input.currentPromisedDate;
    if (input.nextReviewAt !== undefined) patch.nextReviewAt = input.nextReviewAt;
    await tx.update(s.preorders).set(patch).where(eq(s.preorders.id, p.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_eta", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, oldValue: { original: p.originalPromisedDate, current: p.currentPromisedDate }, newValue: { current: input.currentPromisedDate }, reason });
  });
  await reconcile(db);
}

/** Lead releases a preorder to the dispatch queue; the SLA clock starts at release, the original ETA is kept. */
export async function releasePreorder(db: DB, actor: Actor, input: { obligationId: string; at?: Date }) {
  requireCan(actor, "preorder.release");
  await db.transaction(async (tx) => {
    const ob = await obligationInScope(tx, actor, input.obligationId, input.at);
    const [p] = await tx.select().from(s.preorders).where(eq(s.preorders.obligationId, ob.id));
    if (!p) throw new ValidationError("This item is not a preorder");
    if (p.reservationStatus === "released") throw new ValidationError("Already released");
    await tx.update(s.preorders).set({ reservationStatus: "released", releasedAt: input.at ?? new Date(), releasedBy: actor.id, updatedAt: new Date() }).where(eq(s.preorders.id, p.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "preorder_release", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { releasedAt: input.at ?? new Date(), originalEta: p.originalPromisedDate } });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ split fulfillment

export async function recordSplit(db: DB, actor: Actor, input: { lineId: string; shipNow: { componentSku: string; qty: number }[]; reason: string; shipNowAwb?: string | null; at?: Date }) {
  requireCan(actor, "split.record");
  const result = await db.transaction(async (tx) => {
    const [line] = await tx.select().from(s.orderLines).where(eq(s.orderLines.id, input.lineId));
    if (!line) throw new ValidationError("Line not found");
    requireStore(actor, line.storeId);
    const [order] = await tx.select().from(s.orders).where(eq(s.orders.id, line.orderId));
    if (!inOpsWindow(order.sourceCreatedAt, input.at ?? new Date())) throw new ValidationError(tooOldMessage());
    const obs = await tx.select().from(s.obligations).where(eq(s.obligations.lineId, line.id));
    const skuRows = obs.length ? await tx.select().from(s.skus).where(inArray(s.skus.sku, obs.map((o) => o.componentSku))) : [];
    const existing = await tx.select().from(s.fulfillmentSplits).where(and(eq(s.fulfillmentSplits.lineId, line.id), ne(s.fulfillmentSplits.status, "voided")));
    if (existing.length) throw new ValidationError("A split is already recorded for this line — void it first to change it");
    const currency = line.currency ?? (await tx.select().from(s.stores).where(eq(s.stores.id, line.storeId)))[0]?.currency ?? "AED";
    const declaredCurrency = order.shippingCountry === "KW" ? currency : currency; // AWB value in the store currency; Kuwait invoice converts to KWD
    const policy = obs[0]?.bundlePolicy && obs[0].bundlePolicy !== "none" ? obs[0].bundlePolicy : "none";
    const plan = planSplit({
      policy,
      components: obs.map((o) => {
        const k = skuRows.find((x) => x.sku === o.componentSku);
        return { componentSku: o.componentSku, owedQty: Math.max(0, o.stillOwedQty - o.bookedQty), category: k?.category ?? (isWasherSku(o.componentSku) ? "washer" : "other"), standaloneValue: k?.standaloneValue?.[declaredCurrency] != null ? Number(k.standaloneValue[declaredCurrency]) : null };
      }),
      shipNow: input.shipNow,
      actorRole: actor.role,
      reason: input.reason,
    });
    if (!plan.ok) throw new ValidationError(plan.errors.join("; "));
    const awb = input.shipNowAwb ? txt(input.shipNowAwb, 40).toUpperCase() : null;
    const [sp] = await tx
      .insert(s.fulfillmentSplits)
      .values({
        storeId: line.storeId,
        orderId: line.orderId,
        lineId: line.id,
        policyApplied: plan.policyApplied,
        shipNow: input.shipNow.filter((x) => x.qty > 0),
        deferred: plan.deferred,
        reason: txt(input.reason),
        shipNowAwb: awb,
        requiredDeclaredValue: plan.requiredDeclaredValue != null ? plan.requiredDeclaredValue.toFixed(3) : null,
        requiredDeclaredCurrency: plan.requiredDeclaredValue != null ? declaredCurrency : null,
        status: plan.needsApproval ? "recorded" : "approved",
        createdBy: actor.id,
        createdAt: input.at ?? new Date(),
        approvedBy: plan.needsApproval ? null : actor.id,
        approvedAt: plan.needsApproval ? null : input.at ?? new Date(),
      })
      .returning({ id: s.fulfillmentSplits.id });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "record_split", entityType: "order_line", entityId: line.id, storeId: line.storeId, newValue: { splitId: sp.id, policy: plan.policyApplied, shipNow: input.shipNow, deferred: plan.deferred, awb }, reason: input.reason });
    return { splitId: sp.id, plan };
  });
  await reconcile(db);
  return result;
}

export async function approveSplit(db: DB, actor: Actor, input: { splitId: string }) {
  requireCan(actor, "split.approve");
  await db.transaction(async (tx) => {
    const [sp] = await tx.select().from(s.fulfillmentSplits).where(eq(s.fulfillmentSplits.id, input.splitId));
    if (!sp || sp.status !== "recorded") throw new ValidationError("Split awaiting approval not found");
    requireStore(actor, sp.storeId);
    await requireOrderInWindow(tx, sp.orderId, new Date());
    await tx.update(s.fulfillmentSplits).set({ status: "approved", approvedBy: actor.id, approvedAt: new Date() }).where(eq(s.fulfillmentSplits.id, sp.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "approve_split", entityType: "order_line", entityId: sp.lineId, storeId: sp.storeId, newValue: { splitId: sp.id } });
  });
  await reconcile(db);
}

export async function voidSplit(db: DB, actor: Actor, input: { splitId: string; reason: string }) {
  requireCan(actor, "split.record");
  const reason = txt(input.reason);
  if (reason.length < 5) throw new ValidationError("A reason is required");
  await db.transaction(async (tx) => {
    const [sp] = await tx.select().from(s.fulfillmentSplits).where(eq(s.fulfillmentSplits.id, input.splitId));
    if (!sp || sp.status === "voided") throw new ValidationError("Split not found");
    requireStore(actor, sp.storeId);
    await requireOrderInWindow(tx, sp.orderId, new Date());
    if (sp.status === "approved" && actor.role !== "admin") throw new ValidationError("Only the Admin / Owner can void an approved split");
    await tx.update(s.fulfillmentSplits).set({ status: "voided" }).where(eq(s.fulfillmentSplits.id, sp.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "void_split", entityType: "order_line", entityId: sp.lineId, storeId: sp.storeId, reason });
  });
  await reconcile(db);
}

// ------------------------------------------------------------------ parcels

/** Dispatch resolves an ambiguous/orphan parcel by naming the exact order (exact IDs only). */
export async function manualMatchParcel(db: DB, actor: Actor, input: { parcelId: string; orderId: string | null; referenceOnly?: boolean; reason: string }) {
  requireCan(actor, "parcel.match");
  const reason = txt(input.reason);
  if (reason.length < 5) throw new ValidationError("Explain the evidence for this match");
  await db.transaction(async (tx) => {
    const [p] = await tx.select().from(s.parcels).where(eq(s.parcels.id, input.parcelId));
    if (!p || p.pieceId !== "") throw new ValidationError("Shipment-level parcel not found");
    const acct = (await tx.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.id, p.carrierAccountId)))[0];
    let storeId: string | null = null;
    if (input.orderId) {
      const o = await orderInScope(tx, actor, input.orderId);
      if (!acct.storeIds.includes(o.storeId)) throw new ValidationError("That order's store does not use this carrier account");
      storeId = o.storeId;
    }
    const patch = input.referenceOnly
      ? { referenceOnly: true, matchBasis: "manual_review", matchStatus: (input.orderId ? "matched" : p.matchStatus) as s.ParcelMatchStatus, orderId: input.orderId ?? p.orderId, storeId: storeId ?? p.storeId }
      : { orderId: input.orderId, storeId, matchStatus: (input.orderId ? "matched" : "unmatched") as s.ParcelMatchStatus, matchBasis: "manual_review" };
    await tx.update(s.parcels).set({ ...patch, updatedAt: new Date() }).where(eq(s.parcels.id, p.id));
    await tx.update(s.parcels).set({ orderId: patch.orderId, storeId: patch.storeId, matchStatus: patch.matchStatus, matchBasis: `via master ${p.awb}` }).where(eq(s.parcels.parentParcelId, p.id));
    await tx
      .update(s.reviewCases)
      .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: actor.id, resolution: `Manual match: ${reason}` })
      .where(and(eq(s.reviewCases.dedupeKey, `match:${p.id}`), inArray(s.reviewCases.status, ["open", "in_progress"])));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: input.referenceOnly ? "mark_reference_only" : "manual_match", entityType: "parcel", entityId: p.id, storeId: storeId ?? p.storeId, oldValue: { orderId: p.orderId, matchStatus: p.matchStatus }, newValue: patch, reason });
  });
  await reconcile(db);
}

/**
 * Add AWBs to carrier tracking (e.g. copied from the day's AWB label PDFs). The parcel is
 * created unbound; carrier sync fetches its reference and reconciliation matches it to an
 * order by exact identifiers, or opens an orphan/ambiguous case.
 */
export async function addAwbsToTracking(db: DB, actor: Actor, input: { carrierAccountId: string; awbs: string[] }) {
  requireCan(actor, "parcel.match");
  const awbs = [...new Set(input.awbs.map((a) => a.trim().toUpperCase()).filter(Boolean))];
  if (!awbs.length) throw new ValidationError("Enter at least one AWB");
  if (awbs.length > 200) throw new ValidationError("At most 200 AWBs at a time");
  const bad = awbs.filter((a) => !/^[A-Z0-9-]{4,40}$/.test(a));
  if (bad.length) throw new ValidationError(`Invalid AWB(s): ${bad.slice(0, 5).join(", ")}`);
  const [acct] = await db.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.id, input.carrierAccountId));
  if (!acct) throw new ValidationError("Unknown carrier account");
  if (!acct.storeIds.some((st) => actor.storeIds.includes(st))) throw new ValidationError("Carrier account outside your store scope");
  await db.transaction(async (tx) => {
    for (const awb of awbs) await ensureParcel(tx, { carrierAccountId: acct.id, carrier: acct.carrier, awb });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "track_awbs", entityType: "carrier_account", entityId: acct.id, newValue: { awbs } });
  });
  return awbs.length;
}

// ------------------------------------------------------------------ admin

export async function setStatusMapping(db: DB, actor: Actor, input: { carrier: s.Carrier; rawCode: string; mappedStatus: s.CanonicalStatus; verified: boolean; source: string }) {
  requireCan(actor, "admin.mappings");
  const rawCode = txt(input.rawCode, 40).toUpperCase();
  if (!rawCode) throw new ValidationError("Code required");
  const source = txt(input.source);
  if (input.verified && source.length < 5) throw new ValidationError("Cite the carrier document or test that verifies this code");
  await db.transaction(async (tx) => {
    const [old] = await tx.select().from(s.statusMappings).where(and(eq(s.statusMappings.carrier, input.carrier), eq(s.statusMappings.rawCode, rawCode)));
    const v = { carrier: input.carrier, rawCode, mappedStatus: input.mappedStatus, verified: input.verified, source, verifiedBy: input.verified ? actor.id : null, verifiedAt: input.verified ? new Date() : null };
    await tx.insert(s.statusMappings).values(v).onConflictDoUpdate({ target: [s.statusMappings.carrier, s.statusMappings.rawCode], set: v });
    await tx
      .update(s.reviewCases)
      .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: actor.id, resolution: `Mapped to ${input.mappedStatus}${input.verified ? " (verified)" : " (unverified)"}` })
      .where(and(eq(s.reviewCases.dedupeKey, `unmapped:${input.carrier}:${rawCode}`), inArray(s.reviewCases.status, ["open", "in_progress"])));
    // Every stored scan of this carrier follows the current mappings (batched, idempotent).
    await applyStatusMappings(tx, { carrier: input.carrier });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "status_mapping", entityType: "status_mapping", entityId: `${input.carrier}:${rawCode}`, oldValue: old ?? null, newValue: v });
  });
  await reconcile(db);
}

export async function addCalendarVersion(db: DB, actor: Actor, input: { carrierAccountId: string; warehouseId: string; laneId?: string | null; effectiveFrom: string; config: s.CalendarConfig; verified: boolean; notes?: string }) {
  requireCan(actor, "admin.calendars");
  const errs = validateCalendarConfig(input.config);
  if (errs.length) throw new ValidationError(errs.join("; "));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveFrom)) throw new ValidationError("Effective date must be YYYY-MM-DD");
  const [{ max }] = await db
    .select({ max: sql<number>`coalesce(max(${s.carrierCalendars.version}), 0)` })
    .from(s.carrierCalendars)
    .where(and(eq(s.carrierCalendars.carrierAccountId, input.carrierAccountId), eq(s.carrierCalendars.warehouseId, input.warehouseId), sql`coalesce(${s.carrierCalendars.laneId}, '') = ${input.laneId ?? ""}`));
  const [row] = await db
    .insert(s.carrierCalendars)
    .values({ carrierAccountId: input.carrierAccountId, warehouseId: input.warehouseId, laneId: input.laneId ?? null, version: Number(max) + 1, effectiveFrom: input.effectiveFrom, timezone: "Asia/Dubai", config: input.config, verified: input.verified, notes: txt(input.notes) || null, createdBy: actor.id })
    .returning({ id: s.carrierCalendars.id, version: s.carrierCalendars.version });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "calendar_version", entityType: "carrier_calendar", entityId: String(row.id), newValue: { ...input, version: row.version } });
  // New versions apply to newly eligible items; existing deadlines stay pinned to the version used.
  await reconcile(db);
  return row;
}

export async function setBundleComponents(db: DB, actor: Actor, input: { parentSku: string; policy: s.BundlePolicy; components: { componentSku: string; qtyPerUnit: number }[] }) {
  requireCan(actor, "admin.components");
  const parent = txt(input.parentSku, 64).toUpperCase();
  if (!parent) throw new ValidationError("Parent SKU required");
  if (input.components.length && input.components.length < 2) throw new ValidationError("A bundle needs at least two components");
  for (const c of input.components) if (!Number.isInteger(c.qtyPerUnit) || c.qtyPerUnit < 1) throw new ValidationError("Quantity per unit must be ≥ 1");
  if (input.policy === "fpa_washer_split") {
    const skus = input.components.map((c) => c.componentSku.toUpperCase());
    if (!skus.some(isWasherSku)) throw new ValidationError("The FPA exception policy needs a washer component");
  }
  await db.transaction(async (tx) => {
    const known = await tx.select().from(s.skus).where(inArray(s.skus.sku, input.components.map((c) => c.componentSku.toUpperCase()).concat(["__none__"])));
    for (const c of input.components) if (!known.some((k) => k.sku === c.componentSku.toUpperCase())) throw new ValidationError(`Unknown component SKU ${c.componentSku}`);
    const [{ max }] = await tx.select({ max: sql<number>`coalesce(max(${s.bundleComponents.version}), 0)` }).from(s.bundleComponents).where(eq(s.bundleComponents.parentSku, parent));
    const old = await tx.select().from(s.bundleComponents).where(and(eq(s.bundleComponents.parentSku, parent), eq(s.bundleComponents.active, true)));
    await tx.update(s.bundleComponents).set({ active: false }).where(eq(s.bundleComponents.parentSku, parent));
    if (input.components.length)
      await tx.insert(s.bundleComponents).values(input.components.map((c) => ({ parentSku: parent, componentSku: c.componentSku.toUpperCase(), qtyPerUnit: c.qtyPerUnit, policy: input.policy, version: Number(max) + 1 })));
    const [exists] = await tx.select().from(s.skus).where(eq(s.skus.sku, parent));
    if (!exists) await tx.insert(s.skus).values({ sku: parent, title: `${parent} (bundle)`, category: "bundle", isPhysical: false });
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "bundle_components", entityType: "sku", entityId: parent, oldValue: old.map((o) => ({ sku: o.componentSku, qty: o.qtyPerUnit, policy: o.policy })), newValue: input });
  });
  // Component map applies to orders synced from now on; existing obligations are re-derived on next sync of the order.
}

export async function createUser(db: DB, actor: Actor, input: { email: string; name: string; role: s.Role; storeIds: string[]; password: string }) {
  requireCan(actor, "admin.users");
  const email = txt(input.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ValidationError("Valid email required");
  if (!(Object.keys(ROLE_LABEL) as s.Role[]).includes(input.role)) throw new ValidationError("Unknown role");
  // The ALEX service account cannot sign in: it gets a random password nobody knows.
  const password = input.role === "openclaw_agent" ? randomBytes(32).toString("base64url") : input.password;
  if (password.length < 12) throw new ValidationError("Password must be at least 12 characters");
  const hash = await bcrypt.hash(password, 11);
  return db.transaction(async (tx) => {
    const [u] = await tx.insert(s.users).values({ email, name: txt(input.name, 100), role: input.role, passwordHash: hash }).returning({ id: s.users.id });
    if (input.role !== "admin" && input.storeIds.length) await tx.insert(s.userStores).values(input.storeIds.map((storeId) => ({ userId: u.id, storeId })));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "create_user", entityType: "user", entityId: u.id, newValue: { email, role: input.role, storeIds: input.storeIds } });
    return u.id;
  });
}

export async function updateUser(db: DB, actor: Actor, input: { userId: string; role?: s.Role; storeIds?: string[]; active?: boolean }) {
  requireCan(actor, "admin.users");
  if (input.userId === actor.id && (input.active === false || (input.role && input.role !== "admin"))) throw new ValidationError("You cannot deactivate or demote yourself");
  if (input.role && !(Object.keys(ROLE_LABEL) as s.Role[]).includes(input.role)) throw new ValidationError("Unknown role");
  await db.transaction(async (tx) => {
    const [u] = await tx.select().from(s.users).where(eq(s.users.id, input.userId));
    if (!u) throw new ValidationError("User not found");
    const patch: Partial<typeof s.users.$inferInsert> = {};
    if (input.role) patch.role = input.role;
    if (input.active !== undefined) patch.active = input.active;
    if (Object.keys(patch).length) await tx.update(s.users).set(patch).where(eq(s.users.id, u.id));
    if (input.storeIds) {
      await tx.delete(s.userStores).where(eq(s.userStores.userId, u.id));
      if (input.storeIds.length) await tx.insert(s.userStores).values(input.storeIds.map((storeId) => ({ userId: u.id, storeId })));
    }
    // Deactivated users and users moved to the token-only ALEX role lose their sessions now.
    if (input.active === false || input.role === "openclaw_agent") await tx.delete(s.sessions).where(eq(s.sessions.userId, u.id));
    await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "update_user", entityType: "user", entityId: u.id, oldValue: { role: u.role, active: u.active }, newValue: input });
    if (input.role && input.role !== u.role) await audit(tx, { actorUserId: actor.id, actorLabel: actor.name, action: "user_role_change", entityType: "user", entityId: u.id, oldValue: { role: u.role }, newValue: { from: u.role, to: input.role } });
  });
}

/**
 * Creates an agent API token bound to a user's role and store scope. Shown once.
 * Scopes: "read" (default) and "process" (collect "Send to ALEX" requests and report
 * results). Only an admin with admin.tokens can create either; a "process" token only for a
 * user whose role can report results (the ALEX agent service account).
 */
export async function createApiToken(db: DB, actor: Actor, input: { label: string; userId: string; scopes?: s.ApiTokenScope[] }) {
  requireCan(actor, "admin.tokens");
  const want = input.scopes?.length ? input.scopes : (["read"] as s.ApiTokenScope[]);
  if (!want.every((x) => x === "read" || x === "process")) throw new ValidationError("Unknown token scope");
  const scopes: s.ApiTokenScope[] = want.includes("process") ? ["read", "process"] : ["read"];
  const [u] = await db.select({ id: s.users.id, role: s.users.role }).from(s.users).where(eq(s.users.id, input.userId));
  if (!u) throw new ValidationError("User not found");
  if (scopes.includes("process") && !can(u.role, "openclaw.report")) throw new ValidationError("Only the ALEX agent (service account) user can get a process token");
  const token = `bbd_${randomBytes(24).toString("base64url")}`;
  const [row] = await db.insert(s.apiTokens).values({ label: txt(input.label, 100) || "agent", tokenHash: createHash("sha256").update(token).digest("hex"), userId: input.userId, createdBy: actor.id, scopes }).returning({ id: s.apiTokens.id });
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "create_api_token", entityType: "api_token", entityId: row.id, newValue: { label: input.label, userId: input.userId, scopes } });
  return { id: row.id, token, scopes };
}

export async function revokeApiToken(db: DB, actor: Actor, input: { tokenId: string }) {
  requireCan(actor, "admin.tokens");
  await db.update(s.apiTokens).set({ revokedAt: new Date() }).where(eq(s.apiTokens.id, input.tokenId));
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "revoke_api_token", entityType: "api_token", entityId: input.tokenId });
}

export async function decideSopExperiment(db: DB, actor: Actor, input: { experimentId: string; decision: "approved" | "rejected"; startAt?: Date; endAt?: Date }) {
  requireCan(actor, "sop.approve");
  const [e] = await db.select().from(s.sopExperiments).where(eq(s.sopExperiments.id, input.experimentId));
  if (!e || e.status !== "proposed") throw new ValidationError("Proposed experiment not found");
  await db
    .update(s.sopExperiments)
    .set({ status: input.decision, approvedBy: actor.id, approvedAt: new Date(), startAt: input.decision === "approved" ? input.startAt ?? new Date() : null, endAt: input.decision === "approved" ? input.endAt ?? new Date(Date.now() + 14 * 86400000) : null })
    .where(eq(s.sopExperiments.id, e.id));
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: `sop_${input.decision}`, entityType: "sop_experiment", entityId: e.id, newValue: { title: e.title } });
}

export async function confirmDispatchBatch(db: DB, actor: Actor, input: { batchId: string }) {
  requireCan(actor, "evidence.handover.submit");
  await db.update(s.dispatchBatches).set({ status: "confirmed", confirmedBy: actor.id, confirmedAt: new Date() }).where(eq(s.dispatchBatches.id, input.batchId));
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "confirm_batch", entityType: "dispatch_batch", entityId: input.batchId });
}
