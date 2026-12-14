/**
 * Orders CSV export shared by the route handler (/api/docs/orders) and the server action
 * used with the embedded demo database (where route handlers run in a separate Vercel
 * function with their own in-memory copy, so the page's session is unknown there).
 */
import type { DB } from "@/db/client";
import type { CurrentUser } from "@/auth/session";
import { parseStoreFilter, type Bucket, type StoreFilter } from "@/services/queries";
import { audit } from "@/services/audit";
import type { Actor } from "@/services/actor";
import { ordersCsv } from "./documents";
import { opsWindowDays } from "@/domain/window";

const BUCKETS = new Set(["open", "overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today", "all"]);

/** Validates the query parameters; null for an unknown bucket. Unknown stores mean "all". */
export function ordersCsvParams(store: string | null | undefined, bucket: string | null | undefined): { store: StoreFilter; bucket: Bucket } | null {
  const st = parseStoreFilter(store);
  const b = bucket ?? "open";
  if (!BUCKETS.has(b)) return null;
  return { store: st, bucket: b as Bucket };
}

/** Builds the CSV (permission and store scope enforced by ordersCsv) and audits the export. */
export async function exportOrdersCsv(db: DB, user: CurrentUser, actor: Actor, p: { store: StoreFilter; bucket: Bucket }) {
  const r = await ordersCsv(db, actor, p);
  await audit(db, { actorUserId: user.id, actorLabel: user.name, action: "export_orders_csv", entityType: "export", entityId: r.filename, newValue: { rows: r.rows, store: p.store, bucket: p.bucket, orderWindowDays: opsWindowDays() } });
  return r;
}
