import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/db/client";
import { AgentError, authenticate, handle, handlePost, postBodySpec } from "@/agent/api";
import { ForbiddenError } from "@/auth/rbac";
import { errorText } from "@/lib/errors";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";
const H = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

function fail(e: unknown, path: string) {
  if (e instanceof AgentError) return NextResponse.json({ ok: false, error: e.message }, { status: e.status, headers: H });
  if (e instanceof ForbiddenError) return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403, headers: H });
  log.error("agent api failed", { path, error: errorText(e, 300) });
  return NextResponse.json({ ok: false, error: "internal error" }, { status: 500, headers: H });
}

/** GET paths logged without ids or numbers (they can be order numbers or AWBs). */
const logPath = (path: string[]) => path.map((p, i) => (i === 0 || p === "pending" ? p : ":id")).join("/");

async function serve(req: NextRequest, path: string[]) {
  const db = getDb();
  try {
    const auth = await authenticate(db, req.headers.get("authorization"));
    const data = await handle(db, auth.actor, path, req.nextUrl.searchParams, auth);
    log.info("agent api", { tokenId: auth.tokenId, path: logPath(path) });
    return NextResponse.json({ ok: true, data }, { headers: H });
  } catch (e) {
    return fail(e, logPath(path));
  }
}

/**
 * Reads at most `max + 1` bytes and stops there, so an oversized body is detected without
 * buffering it all (the API then answers 413).
 */
async function readBody(req: NextRequest, max: number): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array(0);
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
  const out = new Uint8Array(Math.min(total, max + 1));
  let off = 0;
  for (const p of parts) {
    const take = Math.min(p.byteLength, out.byteLength - off);
    out.set(p.subarray(0, take), off);
    off += take;
    if (off >= out.byteLength) break;
  }
  return out;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  return serve(req, (await params).path ?? []);
}

const readOnly = () => NextResponse.json({ ok: false, error: "This path does not accept POST" }, { status: 405, headers: { ...H, allow: "GET" } });

/**
 * POST is accepted only on the result, document and chat-reply paths (process scope); see
 * ENDPOINTS in src/agent/api.ts. The token is checked before the body is read.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ path?: string[] }> }) {
  const path = (await params).path ?? [];
  const spec = postBodySpec(path);
  if (!spec) return readOnly();
  const db = getDb();
  try {
    const auth = await authenticate(db, req.headers.get("authorization"));
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (Number.isFinite(declared) && declared > spec.max) throw new AgentError(413, spec.raw ? `The file must be at most ${spec.max / 1024 / 1024} MB` : `Body must be at most ${spec.max} bytes`);
    const body = await readBody(req, spec.max);
    const data = await handlePost(db, auth, path, {
      contentType: req.headers.get("content-type"),
      contentLength: req.headers.get("content-length"),
      ...(spec.raw ? { body } : { bodyText: new TextDecoder().decode(body) }),
      query: req.nextUrl.searchParams,
    });
    log.info("agent api", { tokenId: auth.tokenId, path: spec.template, method: "POST" });
    return NextResponse.json({ ok: true, data }, { headers: H });
  } catch (e) {
    return fail(e, spec.template);
  }
}

export { readOnly as PUT, readOnly as PATCH, readOnly as DELETE };
