import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { setDb, type DB } from "@/db/client";
import { runMigrations } from "@/db/migrate";
import { loadDemo } from "@/services/demo";
import { toActor } from "@/auth/actor";
import type { Actor } from "@/services/actor";

import { ANCHOR } from "./support/anchor";

/** Fixed demo anchor: Wednesday 9 Dec 2026, 13:21 GST (test files run on this clock: tests/support/clock.ts). */
export { ANCHOR };
export const PASSWORD = "test-password-123";

export async function freshDb(): Promise<DB> {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as DB;
  await runMigrations(db);
  setDb(db);
  return db;
}

export async function demoDb(): Promise<DB> {
  const db = await freshDb();
  await loadDemo(db, { anchor: ANCHOR, password: PASSWORD });
  return db;
}

export async function actorFor(db: DB, email: string): Promise<Actor> {
  const [u] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  if (!u) throw new Error(`no user ${email}`);
  const stores = u.role === "admin" ? ["me", "ksa"] : (await db.select().from(schema.userStores).where(eq(schema.userStores.userId, u.id))).map((x) => x.storeId);
  return toActor({ id: u.id, email: u.email, name: u.name, role: u.role, storeIds: stores });
}

export async function order(db: DB, storeId: string, orderNumber: string) {
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.storeId, storeId), eq(schema.orders.orderNumber, orderNumber)));
  if (!o) throw new Error(`no order ${storeId} ${orderNumber}`);
  return o;
}

export async function obligations(db: DB, storeId: string, orderNumber: string) {
  const o = await order(db, storeId, orderNumber);
  return db.select().from(schema.obligations).where(eq(schema.obligations.orderId, o.id));
}

export async function casesFor(db: DB, storeId: string, orderNumber: string) {
  const o = await order(db, storeId, orderNumber);
  return db.select().from(schema.reviewCases).where(eq(schema.reviewCases.orderId, o.id));
}

export { schema };
