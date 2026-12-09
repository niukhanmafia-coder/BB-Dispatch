import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { ordersCsv } from "@/exports/documents";
import { ForbiddenError } from "@/auth/rbac";
import { audit } from "@/services/audit";
import type { Bucket, StoreFilter } from "@/services/queries";

const BUCKETS = new Set(["open", "overdue", "due_today", "due_later", "booked_no_pickup", "blocked", "on_hold", "needs_review", "carrier_exception", "preorder", "handed_over_today", "all"]);

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const store = (["me", "ksa"].includes(req.nextUrl.searchParams.get("store") ?? "") ? req.nextUrl.searchParams.get("store") : "all") as StoreFilter;
  const b = req.nextUrl.searchParams.get("bucket") ?? "open";
  if (!BUCKETS.has(b)) return NextResponse.json({ error: "bad bucket" }, { status: 400 });
  try {
    const db = getDb();
    const r = await ordersCsv(db, toActor(user), { store, bucket: b as Bucket });
    await audit(db, { actorUserId: user.id, actorLabel: user.name, action: "export_orders_csv", entityType: "export", entityId: r.filename, newValue: { rows: r.rows, store, bucket: b } });
    return new NextResponse(r.csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${r.filename}"`, "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    throw e;
  }
}
