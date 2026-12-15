/**
 * Polling for "Chat with ALEX" (docs/PIVOT.md): GET /api/chat/{threadId}[?after=ISO] returns the
 * signed-in user's conversation as JSON, so the /chat page can show ALEX's replies within a few
 * seconds. Session only (never an agent token): 401 without a session, 403 without
 * openclaw.send, 404 for a conversation that is not the user's own (same as an unknown id).
 * Message text is DATA: the page renders it as plain text. Nothing here is logged.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { ForbiddenError } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { ValidationError } from "@/services/actor";
import { listMessages } from "@/services/openclaw-chat";

export const dynamic = "force-dynamic";
const H = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

export async function GET(req: NextRequest, { params }: { params: Promise<{ threadId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in again to see new messages." }, { status: 401, headers: H });
  const { threadId } = await params;
  const after = req.nextUrl.searchParams.get("after");
  try {
    const r = await listMessages(getDb(), toActor(user), { threadId: String(threadId ?? ""), after: after || null });
    return NextResponse.json(
      {
        thread: r.thread,
        waitingForAlex: r.waitingForAlex,
        messages: r.messages.map((m) => ({ id: m.id, role: m.role, body: m.body, author: m.author, createdAt: m.createdAt.toISOString(), notifyStatus: m.notifyStatus, notifyError: m.notifyError })),
      },
      { headers: H },
    );
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "Your role cannot chat with ALEX." }, { status: 403, headers: H });
    if (e instanceof ValidationError) {
      const notFound = /not found/i.test(e.message);
      return NextResponse.json({ error: notFound ? "Conversation not found." : e.message }, { status: notFound ? 404 : 400, headers: H });
    }
    throw e;
  }
}
