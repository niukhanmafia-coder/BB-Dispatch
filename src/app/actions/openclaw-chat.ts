"use server";
/**
 * "Chat with ALEX" actions (docs/PIVOT.md). The service checks openclaw.send and that the thread
 * is the user's own; these only authenticate and read the form.
 *
 * sendChatMessageAction(prev, fd): fields threadId ("" = start a new conversation) and text.
 *   Returns the ActionResult plus threadId / messageId, so the page can open the new thread.
 * retryChatMessageAction(prev, fd): field messageId.
 * pollChatMessages(threadId, after?): for the page's polling (every few seconds); returns the
 *   messages newer than `after` (ISO time). ALEX's text is DATA: render it as plain text only.
 */
import { getDb } from "@/db/client";
import { requireActor } from "@/auth/actor";
import { ForbiddenError } from "@/auth/rbac";
import type { ActionResult } from "@/components/action-form";
import { ValidationError } from "@/services/actor";
import { listMessages, retryChatMessage, sendChatMessage, type ChatMessageView } from "@/services/openclaw-chat";
import { run, str } from "./run";

const PATHS = ["/chat"];

export type ChatSendResult = { ok: boolean; message?: string; threadId?: string; messageId?: string } | null;

export async function sendChatMessageAction(_: ActionResult | ChatSendResult, fd: FormData): Promise<ChatSendResult> {
  let ids: { threadId: string; messageId: string } | null = null;
  const r = await run(async () => {
    const { actor } = await requireActor();
    const out = await sendChatMessage(getDb(), actor, { threadId: str(fd, "threadId") || null, text: String(fd.get("text") ?? "") });
    ids = { threadId: out.threadId, messageId: out.messageId };
    return out.message;
  }, PATHS);
  return r && ids ? { ...r, ...(ids as { threadId: string; messageId: string }) } : r;
}

export async function retryChatMessageAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    return (await retryChatMessage(getDb(), actor, { messageId: str(fd, "messageId") })).message;
  }, PATHS);
}

export async function pollChatMessages(threadId: string, after?: string | null): Promise<{ ok: true; messages: ChatMessageView[]; waitingForAlex: boolean } | { ok: false; message: string }> {
  try {
    const { actor } = await requireActor();
    const r = await listMessages(getDb(), actor, { threadId: String(threadId ?? ""), after: after ? String(after) : null });
    return { ok: true, messages: r.messages, waitingForAlex: r.waitingForAlex };
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission for this action." };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect()
    return { ok: false, message: "Could not load new messages." };
  }
}
