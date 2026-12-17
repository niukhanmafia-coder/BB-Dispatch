/**
 * Deterministic reconciliation. Recomputes, from stored facts only:
 *   parcel physical state → parcel/order matching → obligation quantities, eligibility,
 *   deadlines and status → review cases.
 * It never calls a model, never fabricates scans and never changes human decisions
 * (owners, holds, evidence reviews, manual matches).
 *
 * Operations window (owner's rule, src/domain/window.ts): orders placed before the window
 * are frozen. Parcels are still matched against every order (so an AWB of an old order is
 * matched, not reported as an orphan), but items of old orders are not recomputed, no case is
 * raised for them, and their existing cases are left exactly as they are (never auto-closed:
 * that would rewrite history). The screens hide them.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { assignRun, computeDueBy, cutoffAt, nextWorkingDay, pickCalendarVersion, type CalendarVersion } from "@/domain/calendar";
import { evaluateEligibility } from "@/domain/eligibility";
import { indexMarks, itemKeepsOrderWithAlex, markFor, shouldHoldForSku, shouldReopen, SKU_PREORDER_REASON } from "@/domain/preorder-skus";
import { derivePhysical, type EventFact } from "@/domain/handover";
import { buildMatchIndex, matchParcel } from "@/domain/matching";
import { computeQuantities, type ParcelRef } from "@/domain/quantities";
import { deriveStatus } from "@/domain/status";
import { localDate, OPS_TZ } from "@/domain/time";
import { opsWindowStart } from "@/domain/window";
import { declaredValueCheck, shopifyFulfilledWasherCheck } from "@/domain/washers";
import { audit, type AuditEntry } from "@/services/audit";
import { CASE_DEFAULTS, upsertCase, type CaseInput } from "./cases";

export interface ReconcileSummary {
  parcels: number;
  obligations: number;
  statusChanges: number;
  casesDetected: number;
  casesAutoResolved: number;
  at: Date;
}

const deferStore = new AsyncLocalStorage<{ pending: boolean }>();

/**
 * Run `fn` with action-level reconciles deferred to a single pass at the end — used when
 * loading many facts at once (seed, bulk imports) so intermediate states never raise
 * transient review cases.
 */
export async function withDeferredReconcile<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  const st = { pending: false };
  const result = await deferStore.run(st, fn);
  if (st.pending) await reconcile(db, { force: true });
  return result;
}

export async function reconcile(db: DB, opts: { now?: Date; force?: boolean } = {}): Promise<ReconcileSummary> {
  const now = opts.now ?? new Date();
  const st = deferStore.getStore();
  if (st && !opts.force) {
    st.pending = true;
    return { parcels: 0, obligations: 0, statusChanges: 0, casesDetected: 0, casesAutoResolved: 0, at: now };
  }
  return db.transaction(async (tx) => reconcileTx(tx, now));
}

/** Rows per batched write (parcel states, audit rows). */
const WRITE_BATCH = 500;

interface ParcelPatch {
  physicalState: s.CanonicalStatus | "booked";
  handoverAt: Date | null;
  handoverBasis: "carrier_scan" | "lead_reviewed_proof" | null;
  handoverEventId: string | null;
  deliveredAt: Date | null;
  exceptionOpen: boolean;
  latestEventAt: Date | null;
  latestEventCode: string | null;
  latestEventDescription: string | null;
}

/** Write derived parcel states, WRITE_BATCH rows per statement (one UPDATE … FROM (VALUES …)). */
async function writeParcelStates(db: Executor, changes: { id: string; patch: ParcelPatch }[], now: Date) {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  for (let i = 0; i < changes.length; i += WRITE_BATCH) {
    const rows = changes.slice(i, i + WRITE_BATCH).map(
      ({ id, patch: x }) =>
        sql`(${id}::uuid, ${x.physicalState}::text, ${iso(x.handoverAt)}::timestamptz, ${x.handoverBasis}::text, ${x.handoverEventId}::uuid, ${iso(x.deliveredAt)}::timestamptz, ${x.exceptionOpen}::boolean, ${iso(x.latestEventAt)}::timestamptz, ${x.latestEventCode}::text, ${x.latestEventDescription}::text)`,
    );
    await db.execute(sql`
      update parcels p set
        physical_state = v.ps, handover_at = v.ho, handover_basis = v.hb, handover_event_id = v.he,
        delivered_at = v.da, exception_open = v.eo, latest_event_at = v.la, latest_event_code = v.lc,
        latest_event_description = v.ld, updated_at = ${now.toISOString()}::timestamptz
      from (values ${sql.join(rows, sql`, `)}) as v(id, ps, ho, hb, he, da, eo, la, lc, ld)
      where p.id = v.id`);
  }
}

async function reconcileTx(db: Executor, now: Date): Promise<ReconcileSummary> {
  const detected: CaseInput[] = [];

  // ---------- reference data ----------
  const [calRows, laneRows, accountRows] = await Promise.all([
    db.select().from(s.carrierCalendars),
    db.select().from(s.lanes),
    db.select().from(s.carrierAccounts),
  ]);
  const lanesById = new Map(laneRows.map((l) => [l.id, l]));
  const accountsById = new Map(accountRows.map((a) => [a.id, a]));
  const calendarsFor = (accountId: string, warehouseId: string, laneId: string | null): CalendarVersion[] => {
    const laneSpecific = calRows.filter((c) => c.carrierAccountId === accountId && c.warehouseId === warehouseId && c.laneId === laneId && laneId);
    const generic = calRows.filter((c) => c.carrierAccountId === accountId && c.warehouseId === warehouseId && !c.laneId);
    return (laneSpecific.length ? laneSpecific : generic).map((c) => ({ id: c.id, version: c.version, effectiveFrom: c.effectiveFrom, timezone: c.timezone, config: c.config, verified: c.verified }));
  };

  // ---------- parcels: physical state ----------
  const parcelRows = await db.select().from(s.parcels);
  const eventRows = await db.select().from(s.carrierEvents);
  const proofRows = await db
    .select()
    .from(s.evidence)
    .where(and(eq(s.evidence.kind, "handover_proof"), eq(s.evidence.reviewStatus, "accepted")));
  const eventsByParcel = new Map<string, EventFact[]>();
  for (const e of eventRows) {
    const list = eventsByParcel.get(e.parcelId) ?? [];
    list.push({ id: e.id, mappedStatus: e.mappedStatus, mappingVerified: e.mappingVerified, occurredAt: e.occurredAt, receivedAt: e.receivedAt, rawCode: e.rawCode, rawDescription: e.rawDescription });
    eventsByParcel.set(e.parcelId, list);
  }
  const parcelRefs = new Map<string, ParcelRef>();
  // Changed parcels are written in batches after the loop: a status-mapping change can move
  // every parcel at once (thousands of rows), which must fit one tick.
  const parcelChanges: { id: string; patch: ParcelPatch }[] = [];
  const handoverAudits: AuditEntry[] = [];
  for (const p of parcelRows) {
    const proof = proofRows.find((x) => x.parcelId === p.id);
    const proofAt = proof ? new Date(String((proof.metadata as { handoverAt?: string }).handoverAt ?? proof.submittedAt.toISOString())) : null;
    const der = derivePhysical(eventsByParcel.get(p.id) ?? [], proof && proofAt ? { at: proofAt, evidenceId: proof.id } : null);
    const patch: ParcelPatch = {
      physicalState: der.physicalState,
      handoverAt: der.handoverAt,
      handoverBasis: der.handoverBasis,
      handoverEventId: der.handoverEventId,
      deliveredAt: der.deliveredAt,
      exceptionOpen: der.exceptionOpen,
      latestEventAt: der.latestEvent?.occurredAt ?? null,
      latestEventCode: der.latestEvent?.rawCode ?? null,
      latestEventDescription: der.latestEvent?.rawDescription ?? null,
    };
    if (
      p.physicalState !== patch.physicalState ||
      +(p.handoverAt ?? 0) !== +(patch.handoverAt ?? 0) ||
      +(p.deliveredAt ?? 0) !== +(patch.deliveredAt ?? 0) ||
      p.exceptionOpen !== patch.exceptionOpen ||
      +(p.latestEventAt ?? 0) !== +(patch.latestEventAt ?? 0) ||
      p.latestEventCode !== patch.latestEventCode ||
      p.handoverEventId !== patch.handoverEventId ||
      p.handoverBasis !== patch.handoverBasis
    ) {
      parcelChanges.push({ id: p.id, patch });
      if (+(p.handoverAt ?? 0) !== +(patch.handoverAt ?? 0) && patch.handoverAt) {
        handoverAudits.push({ actorLabel: "system:reconcile", action: "handover_established", entityType: "parcel", entityId: p.id, storeId: p.storeId, oldValue: null, newValue: { at: patch.handoverAt, basis: patch.handoverBasis } });
      }
    }
    Object.assign(p, patch);
    parcelRefs.set(p.id, {
      id: p.id,
      awb: p.awb,
      pieceId: p.pieceId,
      parentParcelId: p.parentParcelId,
      referenceOnly: p.referenceOnly,
      handoverAt: patch.handoverAt,
      deliveredAt: patch.deliveredAt,
      exceptionOpen: patch.exceptionOpen,
      hasOwnEvents: (eventsByParcel.get(p.id)?.length ?? 0) > 0,
    });
  }

  await writeParcelStates(db, parcelChanges, now);
  for (let i = 0; i < handoverAudits.length; i += WRITE_BATCH) await audit(db, handoverAudits.slice(i, i + WRITE_BATCH));

  // ---------- parcels: matching ----------
  const orderRows = await db.select().from(s.orders);
  const ordersById = new Map(orderRows.map((o) => [o.id, o]));
  // Frozen (outside the operations window): an order placed before it; a parcel of such an
  // order, or with no order and booked / added before it.
  const windowStart = opsWindowStart(now);
  const oldOrder = (orderId: string | null | undefined) => {
    const o = orderId ? ordersById.get(orderId) : undefined;
    return !!o && o.sourceCreatedAt < windowStart;
  };
  const oldParcel = (p: { orderId: string | null; bookedAt: Date | null; createdAt: Date }) => (p.orderId ? oldOrder(p.orderId) : (p.bookedAt ?? p.createdAt) < windowStart);
  const fulfillmentRows = await db.select().from(s.shopifyFulfillments);
  const index = buildMatchIndex(
    orderRows.filter((o) => !o.test).map((o) => ({ id: o.id, storeId: o.storeId, orderNumber: o.orderNumber })),
    fulfillmentRows.map((f) => ({ orderId: f.orderId, trackingNumbers: f.trackingNumbers })),
  );
  const masters = parcelRows.filter((p) => p.pieceId === "");
  // AWBs ALEX reported for task cards (FOC shipments etc.) have no order by design: no orphan case.
  const taskParcelIds = new Set((await db.select({ id: s.opsTasks.parcelId }).from(s.opsTasks).where(isNotNull(s.opsTasks.parcelId))).map((x) => x.id));
  for (const p of masters) {
    if (p.matchBasis === "manual_review") continue;
    const acct = accountsById.get(p.carrierAccountId);
    if (!acct) continue;
    let m = matchParcel({ awb: p.awb, reference: p.reference, accountStoreIds: acct.storeIds, referencePrefixes: acct.referencePrefixes }, index);
    // A parcel bound by trusted packing evidence keeps that binding until carrier or
    // Shopify data identifies an order (a disagreement then surfaces as packing_conflict).
    if (m.status === "unmatched" && p.matchBasis === "packing_manifest" && p.orderId) {
      const o = ordersById.get(p.orderId);
      m = { status: "matched", orderId: p.orderId, storeId: o?.storeId ?? p.storeId, basis: "packing_manifest", candidates: [] };
    }
    if (p.orderId !== m.orderId || p.matchStatus !== m.status || p.matchBasis !== m.basis) {
      await db.update(s.parcels).set({ orderId: m.orderId, storeId: m.storeId ?? p.storeId, matchStatus: m.status, matchBasis: m.basis, updatedAt: now }).where(eq(s.parcels.id, p.id));
      // pieces inherit
      await db.update(s.parcels).set({ orderId: m.orderId, storeId: m.storeId ?? p.storeId, matchStatus: m.status, matchBasis: `via master ${p.awb}` }).where(eq(s.parcels.parentParcelId, p.id));
      p.orderId = m.orderId;
      p.storeId = m.storeId ?? p.storeId;
      p.matchStatus = m.status;
      p.matchBasis = m.basis;
    }
    if (p.referenceOnly || oldParcel(p)) continue;
    const candidates = m.candidates.map((c) => ({ store: c.storeId, order: c.orderNumber, orderId: c.orderId }));
    if (m.status === "ambiguous")
      detected.push({ type: "ambiguous_reference", dedupeKey: `match:${p.id}`, title: `AWB ${p.awb}: reference "${p.reference ?? ""}" matches more than one order`, details: { awb: p.awb, reference: p.reference, carrierAccount: p.carrierAccountId, candidates, basis: m.basis }, parcelId: p.id, now });
    else if (m.status === "conflict")
      detected.push({ type: "awb_order_conflict", dedupeKey: `match:${p.id}`, title: `AWB ${p.awb}: carrier reference and Shopify tracking disagree`, details: { awb: p.awb, reference: p.reference, candidates, basis: m.basis }, parcelId: p.id, now });
    else if (m.status === "unmatched" && !taskParcelIds.has(p.id))
      detected.push({ type: "orphan_parcel", dedupeKey: `match:${p.id}`, title: `AWB ${p.awb} has no matching order`, details: { awb: p.awb, reference: p.reference, carrierAccount: p.carrierAccountId, basis: m.basis }, parcelId: p.id, now });
  }
  // Same AWB under two carrier accounts.
  const awbAccounts = new Map<string, Set<string>>();
  for (const p of masters) awbAccounts.set(p.awb, (awbAccounts.get(p.awb) ?? new Set()).add(p.carrierAccountId));
  for (const [awb, accts] of awbAccounts)
    if (accts.size > 1) detected.push({ type: "duplicate_awb", dedupeKey: `awb-multi:${awb}`, title: `AWB ${awb} appears under ${accts.size} carrier accounts`, details: { awb, accounts: [...accts] }, now });

  // ---------- obligations ----------
  const [lineRows, obRows, allocRows, holdRows, noticeRows, proposalRows, preorderRows, closureRows, splitRows, openCaseRows, skuMarkRows] = await Promise.all([
    db.select().from(s.orderLines),
    db.select().from(s.obligations),
    db.select().from(s.allocations),
    db.select().from(s.holds),
    db.select().from(s.stockNotices).where(eq(s.stockNotices.active, true)),
    db.select().from(s.restockProposals).where(eq(s.restockProposals.status, "approved")),
    db.select().from(s.preorders),
    db
      .select()
      .from(s.evidence)
      .where(and(inArray(s.evidence.kind, ["refund_confirmation", "cancellation_confirmation"]), eq(s.evidence.reviewStatus, "accepted"))),
    db.select().from(s.fulfillmentSplits).where(ne(s.fulfillmentSplits.status, "voided")),
    db.select().from(s.reviewCases).where(or(eq(s.reviewCases.status, "open"), eq(s.reviewCases.status, "in_progress"))),
    db.select().from(s.preorderSkus).where(eq(s.preorderSkus.active, true)),
  ]);
  const linesById = new Map(lineRows.map((l) => [l.id, l]));
  const parcelsById = new Map(parcelRows.map((p) => [p.id, p]));
  const allocByOb = groupBy(allocRows, (a) => a.obligationId);
  const preorderByOb = new Map(preorderRows.map((p) => [p.obligationId, p]));
  // Pre-order SKUs (docs/PIVOT.md): active markings, and orders that already have an AWB.
  const skuMarks = indexMarks(skuMarkRows);
  const ordersWithAwb = new Set(parcelRows.filter((p) => p.orderId && p.matchStatus === "matched" && !p.referenceOnly).map((p) => p.orderId!));
  // Orders ALEX is booking an AWB for (open hand-off item, or a recent "processed" report): not pulled back either.
  const ordersWithAlex = new Set<string>();
  if (skuMarks.size) {
    const items = await db
      .select({ orderId: s.openclawRequestItems.orderId, status: s.openclawRequestItems.status, resultSource: s.openclawRequestItems.resultSource, resultAt: s.openclawRequestItems.resultAt })
      .from(s.openclawRequestItems)
      .where(inArray(s.openclawRequestItems.status, [...s.OPENCLAW_OPEN_ITEM_STATUSES, "processed"]));
    for (const i of items) if (itemKeepsOrderWithAlex(i, now)) ordersWithAlex.add(i.orderId);
  }
  const blockingTypes = (Object.keys(CASE_DEFAULTS) as s.ReviewCaseType[]).filter((t) => CASE_DEFAULTS[t].blocking);
  let statusChanges = 0;

  const statusAudits: AuditEntry[] = [];
  for (const ob of obRows) {
    const order = ordersById.get(ob.orderId);
    const line = linesById.get(ob.lineId);
    if (!order || !line) continue;
    if (order.sourceCreatedAt < windowStart) continue; // frozen: not recomputed, no new cases
    const lane = order.laneId ? lanesById.get(order.laneId) : null;

    const allocs = (allocByOb.get(ob.id) ?? []).map((a) => ({ id: a.id, parcelId: a.parcelId, qty: a.qty, status: a.status, manifestLineRef: a.manifestLineRef, confirmedAt: a.confirmedAt }));
    const closedUnits = closureRows.filter((e) => e.obligationId === ob.id).reduce((sum, e) => sum + Number((e.metadata as { units?: number }).units ?? 0), 0);
    const q = computeQuantities({ qtyPerUnit: ob.qtyPerUnit, lineQuantity: line.quantity, lineCurrentQuantity: line.currentQuantity, closedByEvidenceUnits: closedUnits, allocations: allocs, parcels: parcelRefs });

    const obHolds = holdRows.filter((h) => (h.scope === "obligation" && h.obligationId === ob.id) || (h.scope === "order" && h.orderId === ob.orderId));
    const activeHolds = obHolds.filter((h) => h.active);
    const releasedTimes = obHolds.filter((h) => !h.active && h.releasedAt).map((h) => h.releasedAt!.getTime());
    const oos = noticeRows.some((n) => n.kind === "out_of_stock" && n.sku === ob.componentSku && n.warehouseId === order.warehouseId && n.effectiveAt <= now);
    const approved = proposalRows.filter((p) => p.obligationId === ob.id && p.qty > 0);
    const stockAllocatedAt = approved.length ? new Date(Math.max(...approved.map((p) => (p.decidedAt ?? p.createdAt).getTime()))) : null;
    let pre = preorderByOb.get(ob.id);
    // A SKU marked pre-order holds the item (creates / re-opens its preorders row). The SLA
    // clock then starts again when the SKU is released.
    let restartSla = false;
    const mark = skuMarks.size ? markFor(skuMarks, ob.componentSku, ob.storeId) : null;
    if (mark && shouldHoldForSku({ demand: q.demand, stillOwed: q.stillOwed, packed: q.packed, orderHasAwb: ordersWithAwb.has(ob.orderId), withAlex: ordersWithAlex.has(ob.orderId), test: order.test, cancelled: !!order.cancelledAt })) {
      if (!pre) {
        const [row] = await db
          .insert(s.preorders)
          .values({ obligationId: ob.id, storeId: ob.storeId, units: q.stillOwed, originalPromisedDate: mark.eta, currentPromisedDate: mark.eta, reason: SKU_PREORDER_REASON })
          .onConflictDoNothing()
          .returning();
        if (row) {
          pre = row;
          preorderRows.push(row);
          preorderByOb.set(ob.id, row);
          restartSla = true;
          await audit(db, { actorLabel: "system:reconcile", action: "preorder_sku_hold", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { sku: ob.componentSku, units: q.stillOwed, eta: mark.eta } });
        }
      } else if (shouldReopen(pre, mark)) {
        const patch = { reservationStatus: "unreserved" as const, releasedAt: null, releasedBy: null, units: q.stillOwed, currentPromisedDate: mark.eta, updatedAt: now };
        await db.update(s.preorders).set(patch).where(eq(s.preorders.id, pre.id));
        Object.assign(pre, patch);
        restartSla = true;
        await audit(db, { actorLabel: "system:reconcile", action: "preorder_sku_hold", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, newValue: { sku: ob.componentSku, units: q.stillOwed, eta: mark.eta, reopened: true } });
      }
    }

    const elig = evaluateEligibility({
      order: { ...order, consigneeIdStatus: order.consigneeIdStatus },
      laneKnown: !!lane,
      demand: q.demand,
      activeHolds: activeHolds.map((h) => ({ reasonCode: h.reasonCode, reason: h.reason })),
      latestHoldReleasedAt: releasedTimes.length ? new Date(Math.max(...releasedTimes)) : null,
      outOfStock: oos && !stockAllocatedAt,
      stockAllocatedAt,
      preorder: pre ? { released: pre.reservationStatus === "released", releasedAt: pre.releasedAt } : null,
    });

    // Master+piece double listing is informational: piece-level counting already prevents double counting.
    const blockingOpen = openCaseRows.some((c) => c.obligationId === ob.id && blockingTypes.includes(c.type) && !c.dedupeKey.startsWith("masterpiece:"));
    const st = deriveStatus({ q, eligibility: elig, blockingReviewOpen: blockingOpen, explicitHold: activeHolds.length > 0, shopify: { quantity: line.quantity, currentQuantity: line.currentQuantity, unfulfilledQuantity: line.unfulfilledQuantity } });

    // Deadline: sticky first eligibility, never moved later by relabeling.
    let firstEligibleAt = restartSla ? null : ob.firstEligibleAt;
    let dueBy = restartSla ? null : ob.dueBy;
    let calendarVersionId = restartSla ? null : ob.calendarVersionId;
    let runDate = restartSla ? null : ob.runDate;
    let runSlot = restartSla ? null : ob.runSlot;
    if (!firstEligibleAt && elig.eligible && elig.eligibleAt) firstEligibleAt = elig.eligibleAt;
    if (firstEligibleAt && (!dueBy || !calendarVersionId) && lane) {
      const versions = calendarsFor(lane.carrierAccountId, lane.warehouseId, lane.id);
      const cal = pickCalendarVersion(versions, localDate(firstEligibleAt, versions[0]?.timezone ?? OPS_TZ));
      if (cal) {
        const d = computeDueBy(cal, firstEligibleAt);
        dueBy = d.dueBy;
        calendarVersionId = cal.id;
        const run = assignRun(cal, firstEligibleAt);
        runDate = run.runDate;
        runSlot = run.runSlot;
      }
    }
    const handedOverAt = q.stillOwed === 0 && q.demand > 0 ? q.fullyHandedOverAt : null;
    const handedOverOnTime = handedOverAt && dueBy ? handedOverAt <= dueBy : null;
    const fpaSplit = splitRows.find((sp) => sp.lineId === ob.lineId && sp.policyApplied === "fpa_washer_split" && sp.deferred.some((d) => d.componentSku === ob.componentSku));

    const next = {
      orderedQty: q.ordered,
      canceledQty: q.canceled,
      closedByEvidenceQty: q.closedByEvidence,
      packedQty: q.packed,
      bookedQty: q.booked,
      handedOverQty: q.handedOver,
      deliveredQty: q.delivered,
      stillOwedQty: q.stillOwed,
      status: st.status,
      shopifyState: st.shopifyState,
      eligibilityState: elig.state,
      physicalState: st.physicalState,
      deliveryState: st.deliveryState,
      blockedReasons: elig.reasons,
      firstEligibleAt,
      dueBy,
      calendarVersionId,
      runDate,
      runSlot,
      handedOverAt,
      handedOverOnTime,
      fpaExceptionRecordedAt: fpaSplit ? fpaSplit.createdAt : ob.fpaExceptionRecordedAt,
      fpaExceptionRecordedBy: fpaSplit ? fpaSplit.createdBy : ob.fpaExceptionRecordedBy,
    };
    const changed = (Object.keys(next) as (keyof typeof next)[]).some((k) => JSON.stringify(next[k]) !== JSON.stringify(ob[k]));
    if (changed) {
      await db.update(s.obligations).set({ ...next, reconciledAt: now, updatedAt: now }).where(eq(s.obligations.id, ob.id));
      if (ob.status !== next.status && ob.reconciledAt) {
        statusChanges++;
        statusAudits.push({ actorLabel: "system:reconcile", action: "status_change", entityType: "obligation", entityId: ob.id, storeId: ob.storeId, oldValue: { status: ob.status, stillOwed: ob.stillOwedQty }, newValue: { status: next.status, stillOwed: next.stillOwedQty } });
      }
    }

    // ----- obligation-level review detection -----
    const base = { storeId: ob.storeId, orderId: ob.orderId, obligationId: ob.id, laneId: order.laneId, now };
    const ref = `${order.storeId.toUpperCase()} ${order.orderNumber} · ${ob.componentSku}`;
    if (order.test) continue;
    if (st.conflict && q.demand === 0) detected.push({ ...base, type: "refunded_but_booked", dedupeKey: `refund-booked:${ob.id}`, title: `${ref}: ${st.conflict}`, details: { ordered: q.ordered, canceled: q.canceled, packed: q.packed, handedOver: q.handedOver, financialStatus: order.financialStatus } });
    if (q.overShipped && q.demand > 0) detected.push({ ...base, type: "over_shipped", dedupeKey: `over:${ob.id}`, title: `${ref}: ${q.handedOver} handed over vs ${q.demand} owed`, details: { demand: q.demand, handedOver: q.handedOver, parcels: q.countedAllocations } });
    if (!q.overShipped && q.demand > 0 && q.packed > q.demand)
      detected.push({ ...base, type: "duplicate_awb", dedupeKey: `dupbook:${ob.id}`, title: `${ref}: ${q.packed} unit(s) on labels for ${q.demand} owed — possible duplicate booking`, details: { demand: q.demand, packed: q.packed, parcels: q.countedAllocations.map((c) => ({ awb: parcelsById.get(c.parcelId)?.awb, qty: c.qty, handedOver: c.handedOver })) } });
    if (q.duplicateMasterPieceAllocation)
      detected.push({ ...base, type: "packing_conflict", dedupeKey: `masterpiece:${ob.id}`, title: `${ref}: packing evidence lists both master and piece AWBs`, details: { note: "Piece-level allocations counted; master-level allocation ignored to avoid double counting" }, severity: "medium" });
    for (const a of allocs.filter((x) => x.status === "active")) {
      const p = parcelsById.get(a.parcelId);
      if (p && p.orderId && p.orderId !== ob.orderId)
        detected.push({ ...base, parcelId: p.id, type: "packing_conflict", dedupeKey: `pack-order:${a.id}`, title: `${ref}: packed into AWB ${p.awb}, which belongs to another order`, details: { awb: p.awb, parcelOrder: ordersById.get(p.orderId)?.orderNumber, parcelStore: p.storeId, allocationQty: a.qty } });
    }
    if (ob.isWasher && ob.isBundleComponent) {
      const firstFul = fulfillmentRows
        .filter((f) => f.orderId === ob.orderId && f.lineItems.some((li) => li.shopifyLineId === line.shopifyLineId))
        .map((f) => f.createdAtSource)
        .filter((d): d is Date => !!d)
        .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
      const chk = shopifyFulfilledWasherCheck({ policy: ob.bundlePolicy, shopifyLineFulfilled: st.shopifyState === "fulfilled", washerStillOwed: q.stillOwed, exceptionRecordedAt: next.fpaExceptionRecordedAt, firstShopifyFulfillmentAt: firstFul });
      if (!chk.ok && chk.caseType) detected.push({ ...base, type: chk.caseType, dedupeKey: `${chk.caseType}:${ob.id}`, title: `${ref}: ${chk.message}`, details: { policy: ob.bundlePolicy, stillOwed: q.stillOwed, shopifyFulfilledAt: firstFul, exceptionRecordedAt: next.fpaExceptionRecordedAt } });
    }
    if (elig.eligible && dueBy && now > dueBy && q.stillOwed > 0 && st.status !== "needs_review")
      detected.push({ ...base, type: "missed_handover", dedupeKey: `missed:${ob.id}`, title: `${ref}: ${q.stillOwed} unit(s) missed handover deadline`, details: { dueBy, firstEligibleAt, stillOwed: q.stillOwed, booked: q.booked }, cause: `missed_handover:${order.laneId ?? "no-lane"}` });
  }

  for (let i = 0; i < statusAudits.length; i += WRITE_BATCH) await audit(db, statusAudits.slice(i, i + WRITE_BATCH));

  // ---------- FPA-only declared value ----------
  for (const sp of splitRows.filter((x) => x.policyApplied === "fpa_washer_split" && x.shipNowAwb)) {
    const p = parcelRows.find((x) => x.awb === sp.shipNowAwb!.toUpperCase() && x.pieceId === "");
    const line = linesById.get(sp.lineId);
    if (!p || !line || oldOrder(sp.orderId)) continue;
    const res = declaredValueCheck({ declared: p.declaredValue != null ? Number(p.declaredValue) : null, standaloneFpa: sp.requiredDeclaredValue != null ? Number(sp.requiredDeclaredValue) : null, bundleValue: line.unitPrice != null ? Number(line.unitPrice) : null });
    if (res === "bundle_value_declared" || res === "mismatch")
      detected.push({ type: "declared_value_mismatch", dedupeKey: `declared:${sp.id}`, storeId: sp.storeId, orderId: sp.orderId, parcelId: p.id, title: `AWB ${p.awb}: declared ${p.declaredValue} ${p.declaredCurrency ?? ""} — FPA-only parcel must declare ${sp.requiredDeclaredValue} ${sp.requiredDeclaredCurrency ?? ""}`, details: { result: res, declared: p.declaredValue, required: sp.requiredDeclaredValue, bundleValue: line.unitPrice }, now });
  }

  // ---------- parcel-level: booked/no pickup, delivery exceptions ----------
  for (const p of masters) {
    if (p.referenceOnly || p.matchStatus !== "matched" || !p.orderId) continue;
    const order = ordersById.get(p.orderId);
    if (!order || order.test || order.sourceCreatedAt < windowStart) continue;
    const lane = order.laneId ? lanesById.get(order.laneId) : null;
    if (!p.handoverAt && p.bookedAt) {
      const versions = lane ? calendarsFor(p.carrierAccountId, lane.warehouseId, lane.id) : calRows.filter((c) => c.carrierAccountId === p.carrierAccountId).map((c) => ({ id: c.id, version: c.version, effectiveFrom: c.effectiveFrom, timezone: c.timezone, config: c.config, verified: c.verified }));
      const cal = pickCalendarVersion(versions, localDate(p.bookedAt, versions[0]?.timezone ?? OPS_TZ));
      if (cal) {
        const bookedDay = localDate(p.bookedAt, cal.timezone);
        const sameDay = cutoffAt(cal, bookedDay);
        const expected = sameDay && sameDay > p.bookedAt ? sameDay : cutoffAt(cal, nextWorkingDay(cal, bookedDay));
        if (expected && now > expected)
          detected.push({ type: "booked_no_pickup", dedupeKey: `bnp:${p.id}`, storeId: order.storeId, orderId: order.id, parcelId: p.id, laneId: order.laneId, cause: `booked_no_pickup:${order.laneId ?? p.carrierAccountId}`, title: `AWB ${p.awb} (${order.storeId.toUpperCase()} ${order.orderNumber}) booked, no pickup scan after cutoff`, details: { awb: p.awb, bookedAt: p.bookedAt, expectedPickupBy: expected, latestEvent: p.latestEventCode, carrierAccount: p.carrierAccountId }, now });
      }
    }
    if (p.handoverAt && p.exceptionOpen)
      detected.push({ type: "delivery_exception", dedupeKey: `dex:${p.id}`, storeId: order.storeId, orderId: order.id, parcelId: p.id, laneId: order.laneId, cause: `delivery_exception:${order.laneId ?? p.carrierAccountId}`, title: `AWB ${p.awb}: ${p.latestEventDescription ?? p.physicalState} after pickup`, details: { awb: p.awb, handoverAt: p.handoverAt, latestEvent: p.latestEventCode, description: p.latestEventDescription }, now });
  }

  // ---------- order-level: consignee ID ----------
  for (const o of orderRows) {
    if (o.test || o.cancelledAt || o.sourceCreatedAt < windowStart) continue;
    if (o.consigneeIdStatus === "missing" || o.consigneeIdStatus === "invalid") {
      const open = obRows.some((ob) => ob.orderId === o.id && ob.stillOwedQty > 0);
      if (open) detected.push({ type: "consignee_id", dedupeKey: `consignee:${o.id}`, storeId: o.storeId, orderId: o.id, laneId: o.laneId, title: `${o.storeId.toUpperCase()} ${o.orderNumber} → ${o.shippingCountry}: consignee ID ${o.consigneeIdStatus}`, details: { country: o.shippingCountry, consigneeIdStatus: o.consigneeIdStatus }, now });
    }
  }

  // ---------- preorders ----------
  const today = localDate(now, OPS_TZ);
  for (const p of preorderRows) {
    if (p.reservationStatus === "released") continue;
    const ob = obRows.find((x) => x.id === p.obligationId);
    if (!ob || ob.stillOwedQty === 0) continue;
    const order = ordersById.get(ob.orderId);
    if (!order || order.test || order.sourceCreatedAt < windowStart) continue;
    let problem: string | null = null;
    if (!p.currentPromisedDate) problem = "missing ETA";
    else if (p.currentPromisedDate < today) problem = `ETA ${p.currentPromisedDate} passed without release`;
    else if (p.nextReviewAt && p.nextReviewAt < now) problem = "ETA review overdue";
    if (problem)
      detected.push({ type: "preorder_eta", dedupeKey: `preorder:${p.id}`, storeId: p.storeId, orderId: ob.orderId, obligationId: ob.id, title: `${order.storeId.toUpperCase()} ${order.orderNumber} · ${ob.componentSku}: preorder ${problem}`, details: { original: p.originalPromisedDate, current: p.currentPromisedDate, nextReviewAt: p.nextReviewAt, units: p.units }, now });
  }

  // ---------- write cases, auto-resolve cleared ----------
  const keys = new Set<string>();
  for (const c of detected) {
    if (keys.has(c.dedupeKey)) continue;
    keys.add(c.dedupeKey);
    await upsertCase(db, c);
  }
  let autoResolved = 0;
  const parcelOf = new Map(parcelRows.map((p) => [p.id, p]));
  const frozenCase = (c: (typeof openCaseRows)[number]) => {
    if (c.orderId) return oldOrder(c.orderId);
    const p = c.parcelId ? parcelOf.get(c.parcelId) : undefined;
    return !!p && oldParcel(p);
  };
  for (const c of openCaseRows) {
    if (keys.has(c.dedupeKey)) continue;
    if (c.type === "unmapped_status") continue; // raised by the writer, cleared by mapping
    if (frozenCase(c)) continue; // outside the operations window: left as it is (hidden on screens)
    if (CASE_DEFAULTS[c.type].auto) {
      await db.update(s.reviewCases).set({ status: "resolved", resolvedAt: now, autoResolved: true, resolution: "Condition no longer detected by reconciliation (system)" }).where(eq(s.reviewCases.id, c.id));
      autoResolved++;
    } else if (!(c.details as { conditionCleared?: boolean }).conditionCleared) {
      await db.update(s.reviewCases).set({ details: { ...c.details, conditionCleared: true, conditionClearedAt: now.toISOString() } }).where(eq(s.reviewCases.id, c.id));
    }
  }

  return { parcels: parcelRows.length, obligations: obRows.length, statusChanges, casesDetected: keys.size, casesAutoResolved: autoResolved, at: now };
}

function groupBy<T>(rows: T[], key: (r: T) => string) {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return m;
}

