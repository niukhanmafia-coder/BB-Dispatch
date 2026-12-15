/**
 * GET /api/exports/pod?from=YYYY-MM-DD&to=YYYY-MM-DD&store=all|<id>&basis=fulfilled|delivered
 * → POD_<from>_<to>.xlsx (sheet "POD": AWB | Quantity | SKU | Order ID). Signed-in session,
 * docs.download, store scope, both dates inside the operations window; audited; never cached.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError } from "@/services/actor";
import { exportPod } from "@/services/pod";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const noStore = { "cache-control": "no-store" };

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in to download the POD file." }, { status: 401, headers: noStore });
  const q = req.nextUrl.searchParams;
  try {
    const r = await exportPod(getDb(), toActor(user), { from: q.get("from"), to: q.get("to"), store: q.get("store"), basis: q.get("basis") });
    return new NextResponse(Buffer.from(r.body), {
      headers: {
        "content-type": XLSX,
        "content-disposition": `attachment; filename="${r.filename}"`,
        "x-content-type-options": "nosniff",
        ...noStore,
      },
    });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "You do not have permission to download the POD file." }, { status: 403, headers: noStore });
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400, headers: noStore });
    throw e;
  }
}
