import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { AgentError, authenticate, handle } from "@/agent/api";
import { ForbiddenError } from "@/auth/rbac";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";
const H = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

async function serve(req: NextRequest, path: string[]) {
  const db = getDb();
  try {
    const { actor, tokenId } = await authenticate(db, req.headers.get("authorization"));
    const data = await handle(db, actor, path, req.nextUrl.searchParams);
    log.info("agent api", { tokenId, path: path.join("/") });
    return NextResponse.json({ ok: true, data }, { headers: H });
  } catch (e) {
    if (e instanceof AgentError) return NextResponse.json({ ok: false, error: e.message }, { status: e.status, headers: H });
    if (e instanceof ForbiddenError) return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403, headers: H });
    log.error("agent api failed", { path: path.join("/"), error: e instanceof Error ? e.message : String(e) });
    return NextResponse.json({ ok: false, error: "internal error" }, { status: 500, headers: H });
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  return serve(req, (await params).path ?? []);
}

const readOnly = () => NextResponse.json({ ok: false, error: "This API is read-only" }, { status: 405, headers: { ...H, allow: "GET" } });
export { readOnly as POST, readOnly as PUT, readOnly as PATCH, readOnly as DELETE };
