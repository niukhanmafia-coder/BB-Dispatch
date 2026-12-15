/**
 * "Chat with ALEX" (docs/PIVOT.md): own threads only, openclaw.send, the hook message (name,
 * idempotency key, first name only, last 10 messages, reply URL), saving without a hook, the
 * retry worker, and ALEX's side (pending threads, replies, idempotent repeat).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { actorFor, demoDb, schema as s } from "./helpers";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError, type Actor } from "@/services/actor";
import { agentPendingChat, agentReplyChat, buildChatMessage, CHAT_SENDS_PER_MINUTE, listMessages, listThreads, retryChatMessage, retryFailedChatNotifies, sendChatMessage, threadCode } from "@/services/openclaw-chat";

const HOOK_URL = "https://gw.example.test/hooks/agent";
const TOKEN = "tok-SECRET-chat-4410";
const BASE = "https://dispatch.example.test";

let db: DB;
let maya: Actor;
let lena: Actor;
let alexUser: Actor;
let tokenId: string;
let t0 = Date.now();
const tick = () => new Date((t0 += 1000));

beforeAll(async () => {
  db = await demoDb();
  maya = await actorFor(db, "ops@demo.local");
  lena = await actorFor(db, "lead@demo.local");
  alexUser = await actorFor(db, "alex.openclaw@demo.local");
  const { createApiToken } = await import("@/services/actions");
  tokenId = (await createApiToken(db, lena, { label: "ALEX", userId: alexUser.id!, scopes: ["process"] })).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function configure() {
  vi.stubEnv("OPENCLAW_HOOK_URL", HOOK_URL);
  vi.stubEnv("OPENCLAW_HOOK_TOKEN", TOKEN);
  vi.stubEnv("APP_BASE_URL", BASE);
}
type Call = { url: string; init: RequestInit };
function fakeFetch(respond: () => Response) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

describe("who can chat", () => {
  it("openclaw.send only (Admin, Operations Specialist); Logistics, Warehouse and CS cannot", async () => {
    for (const email of ["dispatch@demo.local", "warehouse.me@demo.local", "cs@demo.local"]) {
      const a = await actorFor(db, email);
      await expect(sendChatMessage(db, a, { text: "hi" }), email).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listThreads(db, a), email).rejects.toBeInstanceOf(ForbiddenError);
    }
    await expect(sendChatMessage(db, { ...maya, id: null }, { text: "hi" })).rejects.toBeInstanceOf(ValidationError);
    await expect(sendChatMessage(db, maya, { text: "   \n " })).rejects.toThrow("Write a message first");
    await expect(sendChatMessage(db, maya, { text: "x".repeat(4001) })).rejects.toThrow("at most 4000");
  });
});

describe("sending", () => {
  it("without a hook: saved, ALEX collects it from chat/pending, replies show up; threads are per user", async () => {
    const r = await sendChatMessage(db, maya, { text: "Hi ALEX,\n\nhow many FOC labels are pending?" }, { now: tick() });
    expect(r).toMatchObject({ notifyStatus: "not_configured", message: expect.stringContaining("ALEX will pick it up") });
    const threads = await listThreads(db, maya);
    expect(threads[0]).toMatchObject({ id: r.threadId, code: threadCode(r.threadId), title: "Hi ALEX, how many FOC labels are pending?", messageCount: 1, waitingForAlex: true, lastRole: "user" });
    // Lena (admin) cannot read Maya's thread, nor post into it.
    await expect(listMessages(db, lena, { threadId: r.threadId })).rejects.toThrow("Conversation not found");
    await expect(sendChatMessage(db, lena, { threadId: r.threadId, text: "me too" })).rejects.toThrow("Conversation not found");
    expect((await listThreads(db, lena)).some((t) => t.id === r.threadId)).toBe(false);

    const pending = await agentPendingChat(db, alexUser);
    const p = pending.threads.find((t) => t.threadId === r.threadId)!;
    expect(p).toMatchObject({ code: threadCode(r.threadId), from: "Maya", messages: [{ role: "user", from: "Maya", text: "Hi ALEX,\n\nhow many FOC labels are pending?" }] });
    expect(pending.notice).toMatch(/owner's rules/);
    await expect(agentPendingChat(db, maya)).rejects.toBeInstanceOf(ForbiddenError);

    const before = await listMessages(db, maya, { threadId: r.threadId });
    const reply = await agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "Three labels: <b>T-1</b>, T-2 and T-3." } }, tick());
    expect(reply.created).toBe(true);
    const again = await agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "Three labels: <b>T-1</b>, T-2 and T-3." } }, tick());
    expect(again).toMatchObject({ created: false, message: { id: reply.message.id } });
    const newer = await listMessages(db, maya, { threadId: r.threadId, after: before.messages[0].createdAt.toISOString() });
    expect(newer.messages.map((m) => [m.role, m.author, m.body])).toEqual([["alex", "ALEX", "Three labels: <b>T-1</b>, T-2 and T-3."]]);
    expect(newer.waitingForAlex).toBe(false);
    expect((await agentPendingChat(db, alexUser)).threads.some((t) => t.threadId === r.threadId)).toBe(false);
    // Audits: ids and lengths only, never the text.
    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, r.threadId));
    expect(audits.map((a) => a.action).sort()).toEqual(["openclaw_chat_reply", "openclaw_chat_send"]);
    expect(JSON.stringify(audits)).not.toMatch(/FOC labels|Three labels/);
  });

  it("with a hook: one guarded POST named 'BB Dispatch: chat', key bbd-chat-{id}, first name only, last 10 messages", async () => {
    configure();
    const f = fakeFetch(ok);
    const first = await sendChatMessage(db, maya, { text: "Message 1" }, { now: tick(), fetchImpl: f.impl });
    for (let i = 2; i <= 11; i++) {
      if (i % 2 === 0) await agentReplyChat(db, alexUser, tokenId, { threadId: first.threadId, body: { text: `Reply ${i}` } }, tick());
      else await sendChatMessage(db, maya, { threadId: first.threadId, text: `Message ${i}` }, { now: tick(), fetchImpl: f.impl });
    }
    const last = await sendChatMessage(db, maya, { threadId: first.threadId, text: "Message 12, the newest" }, { now: tick(), fetchImpl: f.impl });
    expect(last.notifyStatus).toBe("sent");
    const call = f.calls[f.calls.length - 1];
    expect(call.url).toBe(HOOK_URL);
    expect(call.init).toMatchObject({ method: "POST", redirect: "manual", cache: "no-store" });
    expect((call.init.headers as Record<string, string>)["idempotency-key"]).toBe(`bbd-chat-${last.messageId}`);
    const body = JSON.parse(String(call.init.body));
    expect(body).toMatchObject({ name: "BB Dispatch: chat", idempotencyKey: `bbd-chat-${last.messageId}`, wakeMode: "now" });
    const msg: string = body.message;
    expect(msg).toContain(`thread ${threadCode(first.threadId)} (${first.threadId})`);
    expect(msg).toContain("From: Maya (operations team)");
    expect(msg).not.toContain("Operations Specialist");
    expect(msg).toContain("[Maya] Message 12, the newest");
    expect(msg).toContain("[ALEX] Reply 10");
    expect(msg).not.toContain("Message 1\n");
    expect(msg).not.toContain("Reply 2");
    expect((msg.match(/^\[(Maya|ALEX)\]/gm) ?? []).length).toBe(10);
    expect(msg).toContain(`POST ${BASE}/api/agent/v1/chat/${first.threadId}/messages`);
    expect(String(call.init.body)).not.toContain(TOKEN);
    const [m] = await db.select().from(s.openclawChatMessages).where(eq(s.openclawChatMessages.id, last.messageId));
    expect(m).toMatchObject({ notifyStatus: "sent", notifyAttempts: 1 });
    await expect(retryChatMessage(db, maya, { messageId: last.messageId }, { fetchImpl: f.impl })).rejects.toThrow("Already sent");
  });

  it("long threads stay under 8,000 characters, the newest message kept in full", () => {
    const ctx = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? "alex" : "user") as "alex" | "user", author: "Maya Example", body: `${i}:` + "w".repeat(3990) }));
    const msg = buildChatMessage({ id: crypto.randomUUID() }, "Maya Example", ctx, BASE);
    expect(msg.length).toBeLessThanOrEqual(8000);
    expect(msg).toContain(ctx[9].body);
  });

  it("a failed delivery keeps the message; the worker retries temporary failures (not once ALEX answered)", async () => {
    configure();
    const bad = fakeFetch(() => new Response("nope", { status: 502 }));
    const r = await sendChatMessage(db, lena, { text: "Are you there?" }, { now: tick(), fetchImpl: bad.impl });
    expect(r.notifyStatus).toBe("failed");
    expect(r.message).toContain("Retry");
    const good = fakeFetch(ok);
    expect(await retryFailedChatNotifies(db, new Date(t0 + 6 * 60_000), good.impl)).toBeGreaterThanOrEqual(1);
    expect(good.calls.some((c) => JSON.parse(String(c.init.body)).idempotencyKey === `bbd-chat-${r.messageId}`)).toBe(true);

    const r2 = await sendChatMessage(db, lena, { text: "Second try" }, { now: tick(), fetchImpl: bad.impl });
    await agentReplyChat(db, alexUser, tokenId, { threadId: r2.threadId, body: { text: "Got it" } }, tick());
    const g2 = fakeFetch(ok);
    await retryFailedChatNotifies(db, new Date(t0 + 12 * 60_000), g2.impl);
    expect(g2.calls.some((c) => JSON.parse(String(c.init.body)).idempotencyKey === `bbd-chat-${r2.messageId}`)).toBe(false);
    // Someone else cannot retry Lena's message.
    await expect(retryChatMessage(db, maya, { messageId: r2.messageId })).rejects.toThrow("Message not found");
  });

  it("limits how fast one person can send", async () => {
    const now = new Date(t0 + 3_600_000);
    const sara = { ...maya, id: lena.id, name: "Lena" };
    for (let i = 0; i < CHAT_SENDS_PER_MINUTE; i++) await sendChatMessage(db, sara, { text: `burst ${i}` }, { now });
    await expect(sendChatMessage(db, sara, { text: "one more" }, { now })).rejects.toThrow("very fast");
  });
});

describe("ALEX replies", () => {
  it("strict body, size limit, unknown thread, process role only", async () => {
    const r = await sendChatMessage(db, maya, { text: "Quick question" }, { now: tick() });
    await expect(agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "ok", html: "<b>" } })).rejects.toMatchObject({ status: 400 });
    await expect(agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "" } })).rejects.toMatchObject({ status: 400 });
    await expect(agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "z".repeat(4001) } })).rejects.toMatchObject({ status: 400 });
    await expect(agentReplyChat(db, alexUser, tokenId, { threadId: crypto.randomUUID(), body: { text: "hi" } })).rejects.toMatchObject({ status: 404 });
    await expect(agentReplyChat(db, alexUser, tokenId, { threadId: "nope", body: { text: "hi" } })).rejects.toMatchObject({ status: 400 });
    await expect(agentReplyChat(db, maya, tokenId, { threadId: r.threadId, body: { text: "hi" } })).rejects.toBeInstanceOf(ForbiddenError);
    const ok1 = await agentReplyChat(db, alexUser, tokenId, { threadId: r.threadId, body: { text: "Line one\r\nLine two\u0007" } }, tick());
    const [m] = await db.select().from(s.openclawChatMessages).where(and(eq(s.openclawChatMessages.id, ok1.message.id), eq(s.openclawChatMessages.role, "alex")));
    expect(m).toMatchObject({ body: "Line one\nLine two", authorTokenId: tokenId, notifyStatus: null });
  });

  it("a token limited to some stores only sees and answers chats of people within those stores", async () => {
    t0 += 2 * 3_600_000; // past the per-minute send limit of earlier tests (one burst is at t0 + 1 h)
    // Ops specialist working with KSA only.
    const [u] = await db.insert(s.users).values({ email: "ops.ksa.chat@demo.local", name: "Rana (Ops KSA)", role: "ops_manager", passwordHash: "x" }).returning({ id: s.users.id });
    await db.insert(s.userStores).values({ userId: u.id, storeId: "ksa" });
    const rana = await actorFor(db, "ops.ksa.chat@demo.local");
    const ksaThread = await sendChatMessage(db, rana, { text: "KSA question" }, { now: tick() });
    const bothThread = await sendChatMessage(db, maya, { text: "ME and KSA question" }, { now: tick() });
    const adminThread = await sendChatMessage(db, lena, { text: "Admin question" }, { now: tick() });

    const ksaToken = { ...alexUser, storeIds: ["ksa"] };
    const meToken = { ...alexUser, storeIds: ["me"] };
    const seen = async (a: typeof alexUser) => (await agentPendingChat(db, a, { limit: 50 })).threads.map((t) => t.threadId);
    const ksaSees = await seen(ksaToken);
    expect(ksaSees).toContain(ksaThread.threadId);
    expect(ksaSees).not.toContain(bothThread.threadId);
    expect(ksaSees).not.toContain(adminThread.threadId);
    const meSees = await seen(meToken);
    expect(meSees).not.toContain(ksaThread.threadId);
    expect(meSees).not.toContain(bothThread.threadId);
    const allSees = await seen(alexUser);
    expect(allSees).toEqual(expect.arrayContaining([ksaThread.threadId, bothThread.threadId, adminThread.threadId]));
    expect((await agentPendingChat(db, { ...alexUser, storeIds: [] })).threads).toEqual([]);

    await expect(agentReplyChat(db, ksaToken, tokenId, { threadId: bothThread.threadId, body: { text: "hi" } }, tick())).rejects.toMatchObject({ status: 404 });
    await expect(agentReplyChat(db, meToken, tokenId, { threadId: ksaThread.threadId, body: { text: "hi" } }, tick())).rejects.toMatchObject({ status: 404 });
    await expect(agentReplyChat(db, ksaToken, tokenId, { threadId: adminThread.threadId, body: { text: "hi" } }, tick())).rejects.toMatchObject({ status: 404 });
    expect((await agentReplyChat(db, ksaToken, tokenId, { threadId: ksaThread.threadId, body: { text: "Answer" } }, tick())).created).toBe(true);
    expect((await agentReplyChat(db, alexUser, tokenId, { threadId: bothThread.threadId, body: { text: "Answer" } }, tick())).created).toBe(true);
  });
});
