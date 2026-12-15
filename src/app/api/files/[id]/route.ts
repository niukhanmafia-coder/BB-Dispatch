/**
 * Signed-in download of a file ALEX uploaded (AWB label, invoice): docs/PIVOT.md "Inbound".
 * Needs a session, openclaw.view and the file's store (a file in another store is a 404, like
 * one that does not exist). Always an attachment, never rendered inline by the browser.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { ForbiddenError } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { downloadHeaders, getDocumentForDownload } from "@/services/documents";

export const dynamic = "force-dynamic";
const H = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401, headers: H });
  const { id } = await params;
  try {
    const doc = await getDocumentForDownload(getDb(), toActor(user), id);
    if (!doc) return NextResponse.json({ error: "not found" }, { status: 404, headers: H });
    return new NextResponse(Buffer.from(doc.content), { headers: downloadHeaders(doc) });
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "forbidden" }, { status: 403, headers: H });
    throw e;
  }
}
