import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";

export const dynamic = "force-dynamic";

/** Readiness: database reachable and migrations applied. Reports no secrets or data. */
export async function GET() {
  try {
    const db = getDb();
    await db.execute(sql`select 1`);
    const r = await db.execute(sql`select count(*)::int as n from __bbd_migrations`);
    const rows = (Array.isArray(r) ? r : (r as { rows: unknown[] }).rows) as { n: number }[];
    return NextResponse.json({ status: "ready", migrations: rows[0]?.n ?? 0 }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ status: "not_ready" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
