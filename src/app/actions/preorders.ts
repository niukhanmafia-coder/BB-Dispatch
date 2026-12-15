"use server";
/**
 * Pre-orders page actions (docs/PIVOT.md "Pre-orders") that are not about a SKU marking.
 * SKU markings (Add SKU, Edit ETA, Release SKU) live in ./preorder-skus.ts.
 *
 * releaseHeldOrderAction: release ONE order's held items of one SKU, e.g. a Shopify pre-order
 * (selling plan) line once its stock is in, or one order the team wants to ship before the
 * rest. Each item goes through the existing releasePreorder() service (preorder.release, store
 * scope, window check, audited as preorder_release, reconcile). A later SKU marking never
 * overrides this release. Form fields: orderId, sku.
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import * as s from "@/db/schema";
import { requireActor } from "@/auth/actor";
import type { ActionResult } from "@/components/action-form";
import { normalizeSku, PREORDER_SKU_RE } from "@/domain/preorder-skus";
import { releasePreorder } from "@/services/actions";
import { requireCan, ValidationError } from "@/services/actor";
import { run, str } from "./run";

const PATHS = ["/", "/preorders", "/funnel"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function releaseHeldOrderAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "preorder.release");
    const orderId = str(fd, "orderId");
    const sku = normalizeSku(str(fd, "sku"));
    if (!UUID_RE.test(orderId)) throw new ValidationError("Order not found.");
    if (!PREORDER_SKU_RE.test(sku)) throw new ValidationError("Enter a SKU (letters, numbers, dot, dash; up to 64 characters).");
    const db = getDb();
    const [order] = await db.select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber }).from(s.orders).where(eq(s.orders.id, orderId));
    // Another store's order reads as "not found", like every other store-scoped lookup.
    if (!order || !actor.storeIds.includes(order.storeId)) throw new ValidationError("Order not found.");
    const held = await db
      .select({ obligationId: s.preorders.obligationId })
      .from(s.preorders)
      .innerJoin(s.obligations, eq(s.obligations.id, s.preorders.obligationId))
      .where(and(eq(s.obligations.orderId, order.id), sql`upper(${s.obligations.componentSku}) = ${sku}`, ne(s.preorders.reservationStatus, "released"), inArray(s.obligations.status, ["preorder"])));
    if (!held.length) throw new ValidationError(`Nothing of ${sku} is held on order ${order.orderNumber} any more.`);
    for (const h of held) await releasePreorder(db, actor, { obligationId: h.obligationId });
    return `Order ${order.orderNumber} released for ${sku}. It moves on to Ready to process unless something else holds it.`;
  }, PATHS);
}
