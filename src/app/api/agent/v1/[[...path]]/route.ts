import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { AgentError, authenticate, handle, handlePost, isResultPath, RESULT_BODY_MAX } from "@/agent/api";
import { ForbiddenError } from "@/auth/rbac";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";
const H = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

function fail(e: unknown, path: string[]) {
  if (e instanceof AgentError) return NextResponse.json({ ok: false, error: e.message }, { status: e.status, headers: H });
  if (e instanceof ForbiddenError) return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403, headers: H });
  log.error("agent api failed", { path: path.join("/"), error: e instanceof Error ? e.message : String(e) });
  return NextResponse.json({ ok: false, error: "internal error" }, { status: 500, headers: H });
}

async function serve(req: NextRequest, path: string[]) {
  const db = getDb();
  try {
    const auth = await authenticate(db, req.headers.get("authorization"));
    const data = await handle(db, auth.actor, path, req.nextUrl.searchParams, auth);
    log.info("agent api", { tokenId: auth.tokenId, path: path.join("/") });
    return NextResponse.json({ ok: true, data }, { headers: H });
  } catch (e) {
    return fail(e, path);
  }
}

/** Reads at most `max + 1` bytes so an oversized body is detected without buffering it all. */
async function readBody(req: NextRequest, max: number): Promise<string> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (total <= max) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    parts.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const buf = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return buf.subarray(0, max + 1).toString("utf8");
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  return serve(req, (await params).path ?? []);
}

const readOnly = () => NextResponse.json({ ok: false, error: "This API is read-only except process-request results" }, { status: 405, headers: { ...H, allow: "GET" } });

/** POST is accepted only for process-requests/{id}/items/{orderId}/result (process scope). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const path = (await params).path ?? [];
  if (!isResultPath(path)) return readOnly();
  const db = getDb();
  try {
    const auth = await authenticate(db, req.headers.get("authorization"));
    const bodyText = await readBody(req, RESULT_BODY_MAX);
    const data = await handlePost(db, auth, path, { contentType: req.headers.get("content-type"), contentLength: req.headers.get("content-length"), bodyText });
    log.info("agent api", { tokenId: auth.tokenId, path: "process-requests/:id/items/:orderId/result", method: "POST" });
    return NextResponse.json({ ok: true, data }, { headers: H });
  } catch (e) {
    return fail(e, ["process-requests", "…", "result"]);
  }
}

export { readOnly as PUT, readOnly as PATCH, readOnly as DELETE };
