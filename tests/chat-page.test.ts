/**
 * Chat with ALEX page (/chat, docs/PIVOT.md "Chat with ALEX"): the text rules (plain text, only
 * this app's order links), the actions through the page's form fields (permission and thread
 * ownership), the polling route GET /api/chat/{threadId} (session, permission, ownership) and
 * the rendered page (ALEX's text escaped, the "not connected" notice).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { actorFor, demoDb } from "./helpers";
import type { Actor } from "@/services/actor";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }) }));

import { agentReplyChat, listMessages } from "@/services/openclaw-chat";
import { composerKey, deliveryLine, hasNewAlexMessage, hookNotice, messageSegments, sendableText, CHAT_TEXT_MAX, type ChatMessageJson } from "@/components/chat/chat-rules";
import { pollChatMessages, retryChatMessageAction, sendChatMessageAction } from "@/app/actions/openclaw-chat";
import { GET as chatGET } from "@/app/api/chat/[threadId]/route";
import ChatPage from "@/app/(app)/chat/page";

let db: DB;
let alex: Actor;
let tokenId: string;
let mayaThread: string;
let mayaMessage: string;
const ORDER_ID = "3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";

const userOf = async (email: string) => {
  const a = await actorFor(db, email);
  return { id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds };
};
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
};
const get = (threadId: string, qs = "") => chatGET(new NextRequest(`http://localhost/api/chat/${threadId}${qs}`), { params: Promise.resolve({ threadId }) });
const renderPage = async (t?: string) => renderToStaticMarkup((await ChatPage({ searchParams: Promise.resolve(t === undefined ? {} : { t }) })) as never);

beforeAll(async () => {
  db = await demoDb();
  const lena = await actorFor(db, "lead@demo.local");
  alex = await actorFor(db, "alex.openclaw@demo.local");
  const { createApiToken } = await import("@/services/actions");
  tokenId = (await createApiToken(db, lena, { label: "ALEX", userId: alex.id!, scopes: ["process"] })).id;
});
beforeEach(() => {
  h.user = null;
});

describe("chat text rules (pure)", () => {
  const ORIGIN = "https://dispatch.example.com";

  it("links only this app's order pages; the link is always a relative /orders/{id}", () => {
    expect(messageSegments(`See /orders/${ORDER_ID} now`, [ORIGIN])).toEqual([
      { type: "text", text: "See " },
      { type: "order", text: `/orders/${ORDER_ID}`, href: `/orders/${ORDER_ID}` },
      { type: "text", text: " now" },
    ]);
    expect(messageSegments(`${ORIGIN}/orders/${ORDER_ID.toUpperCase()}.`, [ORIGIN])).toEqual([
      { type: "order", text: `${ORIGIN}/orders/${ORDER_ID.toUpperCase()}`, href: `/orders/${ORDER_ID}` },
      { type: "text", text: "." },
    ]);
    // Another site, or a host without a scheme: plain text.
    for (const t of [`https://evil.example/orders/${ORDER_ID}`, `evil.example/orders/${ORDER_ID}`, `/orders/${ORDER_ID}x`, "javascript:alert(1)", "/orders/not-a-uuid"]) {
      expect(messageSegments(t, [ORIGIN])).toEqual([{ type: "text", text: t }]);
    }
    expect(messageSegments("<b>hi</b>\nline 2", [])).toEqual([{ type: "text", text: "<b>hi</b>\nline 2" }]);
  });

  it("delivery line, composer keys, the length cap, the hook notice and new-reply detection", () => {
    expect(deliveryLine("sent")).toMatchObject({ text: "Sent to ALEX", canRetry: false });
    expect(deliveryLine("failed", "HTTP 502")).toEqual({ text: "Not delivered: HTTP 502", tone: "red", canRetry: true });
    expect(deliveryLine("not_configured").text).toBe("Saved – ALEX will pick it up when it checks in");
    expect(composerKey({ key: "Enter", shiftKey: false })).toBe("send");
    expect(composerKey({ key: "Enter", shiftKey: true })).toBe("newline");
    expect(composerKey({ key: "Enter", shiftKey: false, isComposing: true })).toBeNull();
    expect(composerKey({ key: "a", shiftKey: false })).toBeNull();
    expect(sendableText("   ")).toEqual({ ok: false, reason: "Write a message first" });
    expect(sendableText("x".repeat(CHAT_TEXT_MAX)).ok).toBe(true);
    expect(sendableText("x".repeat(CHAT_TEXT_MAX + 1)).ok).toBe(false);
    expect(hookNotice("configured")).toBeNull();
    expect(hookNotice("not_configured")).toMatch(/ALEX will pick these up when it checks in/);
    const m = (id: string, role: "user" | "alex"): ChatMessageJson => ({ id, role, body: "", author: "", createdAt: "", notifyStatus: null, notifyError: null });
    expect(hasNewAlexMessage([m("1", "user")], [m("1", "user"), m("2", "alex")])).toBe(true);
    expect(hasNewAlexMessage([m("1", "user"), m("2", "alex")], [m("1", "user"), m("2", "alex")])).toBe(false);
  });
});

describe("chat actions (the page's form fields)", () => {
  it("Maya starts a conversation; the message is saved for ALEX to collect", async () => {
    h.user = await userOf("ops@demo.local");
    const r = await sendChatMessageAction(null, form({ threadId: "", text: "Where is order #1001?" }));
    expect(r).toMatchObject({ ok: true, message: "Saved – ALEX is not connected yet, so ALEX will pick it up." });
    mayaThread = r!.threadId!;
    mayaMessage = r!.messageId!;
    expect(mayaThread).toMatch(/^[0-9a-f-]{36}$/);
    const again = await sendChatMessageAction(null, form({ threadId: mayaThread, text: "Line one\nLine two" }));
    expect(again).toMatchObject({ ok: true, threadId: mayaThread });
    expect(await sendChatMessageAction(null, form({ threadId: mayaThread, text: "   " }))).toEqual({ ok: false, message: "Write a message first" });
    expect((await sendChatMessageAction(null, form({ threadId: mayaThread, text: "x".repeat(CHAT_TEXT_MAX + 1) })))?.ok).toBe(false);
    // Retry is refused while the hook is not set up (the message is already saved).
    expect(await retryChatMessageAction(null, form({ messageId: mayaMessage }))).toEqual({ ok: false, message: "ALEX is not connected yet – ALEX will pick the message up" });
  });

  it("another person cannot write to, retry in or read Maya's conversation; roles without openclaw.send cannot chat", async () => {
    h.user = await userOf("lead@demo.local");
    expect(await sendChatMessageAction(null, form({ threadId: mayaThread, text: "hello" }))).toEqual({ ok: false, message: "Conversation not found" });
    expect(await retryChatMessageAction(null, form({ messageId: mayaMessage }))).toEqual({ ok: false, message: "Message not found" });
    expect(await pollChatMessages(mayaThread)).toEqual({ ok: false, message: "Conversation not found" });
    for (const email of ["warehouse.me@demo.local", "cs@demo.local", "dispatch@demo.local"]) {
      h.user = await userOf(email);
      expect(await sendChatMessageAction(null, form({ threadId: "", text: "hello" }))).toEqual({ ok: false, message: "You do not have permission for this action." });
    }
    const maya = await actorFor(db, "ops@demo.local");
    expect((await listMessages(db, maya, { threadId: mayaThread })).messages).toHaveLength(2);
  });
});

describe("GET /api/chat/{threadId} (polling)", () => {
  it("401 without a session, 403 without openclaw.send, 404 for someone else's or an unknown conversation", async () => {
    let res = await get(mayaThread);
    expect(res.status).toBe(401);
    h.user = await userOf("warehouse.me@demo.local");
    res = await get(mayaThread);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain("Where is order");
    h.user = await userOf("lead@demo.local");
    res = await get(mayaThread);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("Where is order");
    expect((await get("not-a-uuid")).status).toBe(404);
    expect((await get("00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("returns the owner's messages as JSON (no-store), ALEX's reply included; ?after= gives only newer ones", async () => {
    await agentReplyChat(db, alex, tokenId, { threadId: mayaThread, body: { text: `<script>alert(1)</script> See /orders/${ORDER_ID}` } }, new Date(Date.now() + 5_000));
    h.user = await userOf("ops@demo.local");
    const res = await get(mayaThread);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as { thread: { id: string; code: string }; messages: ChatMessageJson[]; waitingForAlex: boolean };
    expect(body.thread.id).toBe(mayaThread);
    expect(body.waitingForAlex).toBe(false);
    expect(body.messages.map((m) => [m.role, m.author])).toEqual([
      ["user", "Maya"],
      ["user", "Maya"],
      ["alex", "ALEX"],
    ]);
    expect(body.messages[0]).toMatchObject({ body: "Where is order #1001?", notifyStatus: "not_configured" });
    expect(typeof body.messages[0].createdAt).toBe("string");
    const newer = (await (await get(mayaThread, `?after=${encodeURIComponent(body.messages[1].createdAt)}`)).json()) as { messages: ChatMessageJson[] };
    expect(newer.messages.map((m) => m.role)).toEqual(["alex"]);
    expect((await get(mayaThread, "?after=yesterday")).status).toBe(400);
  });
});

describe("/chat page", () => {
  it("roles without openclaw.send get Not permitted", async () => {
    for (const email of ["warehouse.me@demo.local", "cs@demo.local", "dispatch@demo.local"]) {
      h.user = await userOf(email);
      const html = await renderPage();
      expect(html).toContain("Not permitted");
      expect(html).toContain("chat with ALEX");
    }
  });

  it("shows the owner's conversation as plain text, with the not-connected notice", async () => {
    h.user = await userOf("ops@demo.local");
    const html = await renderPage(mayaThread);
    expect(html).toContain("Chat with ALEX");
    expect(html).toContain("Where is order #1001?");
    expect(html).toContain("Line one\nLine two");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain(`href="/orders/${ORDER_ID}"`);
    expect(html).toContain("ALEX will pick these up when it checks in");
    expect(html).toContain("Saved – ALEX will pick it up when it checks in");
    expect(html).toContain("New chat");
    expect(html).toContain('aria-current="page"');
  });

  it("someone else's conversation is not shown; a new-chat page has the composer", async () => {
    h.user = await userOf("lead@demo.local");
    const html = await renderPage(mayaThread);
    expect(html).toContain("That conversation was not found");
    expect(html).not.toContain("Where is order");
    expect(await renderPage("garbage")).toContain("That conversation was not found");
    const fresh = await renderPage();
    expect(fresh).toContain("Ask ALEX");
    expect(fresh).toContain("Message to ALEX");
    expect(fresh).not.toContain("That conversation was not found");
  });
});
