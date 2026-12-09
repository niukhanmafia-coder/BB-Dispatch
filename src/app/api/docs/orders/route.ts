import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { exportOrdersCsv, ordersCsvParams } from "@/exports/orders-export";
import { ForbiddenError } from "@/auth/rbac";

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const p = ordersCsvParams(req.nextUrl.searchParams.get("store"), req.nextUrl.searchParams.get("bucket"));
  if (!p) return NextResponse.json({ error: "bad bucket" }, { status: 400 });
  try {
    const r = await exportOrdersCsv(getDb(), user, toActor(user), p);
    return new NextResponse(r.csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${r.filename}"`, "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    throw e;
  }
}
