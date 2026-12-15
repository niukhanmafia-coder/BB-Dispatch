/**
 * "Chat with ALEX" (docs/PIVOT.md): the team talks to the owner's OpenClaw agent ALEX.
 *
 * Each user has their own threads. Sending saves the message, then (when the hook is
 * configured) POSTs it to OpenClaw with the same guarded mechanics as "Send to ALEX"
 * (compare-and-set claim, 20 s timeout, no redirects, capped read, retry worker):
 *   name "BB Dispatch: chat", idempotency key bbd-chat-{messageId}, the thread code, the
 *   sender's FIRST name only, the last 10 messages of the thread and the reply URL.
 * Without a configured hook, messages are saved and ALEX collects them from GET chat/pending.
 * ALEX replies with POST chat/{threadId}/messages; replies are DATA, rendered as plain text.
 *
 * Message text is never logged or audited (audit holds ids and lengths only).
 * Permission: openclaw.send (Admin, Operations Specialist); ALEX: openclaw.report.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { log } from "@/lib/log";
import { errorText } from "@/lib/errors";
import { audit } from "./audit";
import { requireCan, ValidationError, type Actor } from "./actor";
import { appBaseUrl, cleanMultiline, cleanText, isRetryableFailure, isUuid, OPENCLAW_MESSAGE_MAX, OPENCLAW_RETRY, OpenClawApiError, openclawConfig, postOpenClawHook, unsentOutcome, type NotifyOutcome } from "./openclaw";

export const CHAT_MESSAGE_MAX = 4000;
export const CHAT_TITLE_MAX = 80;
/** Messages of the thread sent to ALEX with each new message. */
export const CHAT_CONTEXT_MESSAGES = 10;
/** A user can send at most this many messages per minute (protects the hook). */
export const CHAT_SENDS_PER_MINUTE = 10;
/** chat/pending lists threads waiting for a reply for at most this long. */
export const CHAT_PENDING_DAYS = 7;
const DAY = 86_400_000;

/** Short human reference for a thread, e.g. "C-7F3A". */
export const threadCode = (id: string) => `C-${id.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
const firstName = (name: string | null | undefined) => cleanText(name).split(" ")[0]?.slice(0, 40) || "Team";

export interface ChatThreadSummary {
  id: string;
  code: string;
  title: string;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  lastRole: s.OpenClawChatRole | null;
  /** First 140 characters of the last message (ALEX text is DATA: plain text only). */
  lastPreview: string | null;
  /** The last message is the user's and ALEX has not answered yet. */
  waitingForAlex: boolean;
}

export interface ChatMessageView {
  id: string;
  role: s.OpenClawChatRole;
  /** Plain text. ALEX's replies are DATA: never render as HTML or markdown. */
  body: string;
  /** First name of the team member, or "ALEX". */
  author: string;
  createdAt: Date;
  notifyStatus: s.OpenClawNotifyStatus | null;
  notifyError: string | null;
}

export interface SendChatResult {
  threadId: string;
  messageId: string;
  notifyStatus: s.OpenClawNotifyStatus;
  message: string;
}

function requireChat(actor: Actor): string {
  requireCan(actor, "openclaw.send");
  if (!actor.id) throw new ValidationError("Sign in to chat with ALEX");
  return actor.id;
}

function cleanBody(v: unknown): string {
  const text = cleanMultiline(v);
  if (!text) throw new ValidationError("Write a message first");
  if (text.length > CHAT_MESSAGE_MAX) throw new ValidationError(`A message can be at most ${CHAT_MESSAGE_MAX} characters`);
  return text;
}

async function ownThread(db: DB, userId: string, threadId: string) {
  if (!isUuid(threadId)) throw new ValidationError("Conversation not found");
  const [t] = await db.select().from(s.openclawChatThreads).where(and(eq(s.openclawChatThreads.id, threadId), eq(s.openclawChatThreads.userId, userId)));
  if (!t) throw new ValidationError("Conversation not found");
  return t;
}

// ---------------------------------------------------------------- team side

/** The actor's own threads, most recent first. */
export async function listThreads(db: DB, actor: Actor, opts: { limit?: number } = {}): Promise<ChatThreadSummary[]> {
  const userId = requireChat(actor);
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
  const threads = await db.select().from(s.openclawChatThreads).where(eq(s.openclawChatThreads.userId, userId)).orderBy(desc(s.openclawChatThreads.updatedAt)).limit(limit);
  if (!threads.length) return [];
  const ids = threads.map((t) => t.id);
  const counts = await db
    .select({ threadId: s.openclawChatMessages.threadId, n: sql<number>`count(*)::int` })
    .from(s.openclawChatMessages)
    .where(inArray(s.openclawChatMessages.threadId, ids))
    .groupBy(s.openclawChatMessages.threadId);
  const last = await db
    .selectDistinctOn([s.openclawChatMessages.threadId], { threadId: s.openclawChatMessages.threadId, role: s.openclawChatMessages.role, body: s.openclawChatMessages.body })
    .from(s.openclawChatMessages)
    .where(inArray(s.openclawChatMessages.threadId, ids))
    .orderBy(s.openclawChatMessages.threadId, desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id));
  const nOf = new Map(counts.map((c) => [c.threadId, Number(c.n)]));
  const lastOf = new Map(last.map((l) => [l.threadId, l]));
  return threads.map((t) => {
    const l = lastOf.get(t.id);
    return {
      id: t.id,
      code: threadCode(t.id),
      title: t.title,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      messageCount: nOf.get(t.id) ?? 0,
      lastRole: l?.role ?? null,
      lastPreview: l ? cleanText(l.body).slice(0, 140) : null,
      waitingForAlex: l?.role === "user",
    };
  });
}

/**
 * Messages of one of the actor's threads, oldest first (at most 200). With `after` (an ISO
 * time or a Date: the newest message the page already has), only newer messages: for polling.
 */
export async function listMessages(db: DB, actor: Actor, input: { threadId: string; after?: string | Date | null }): Promise<{ thread: { id: string; code: string; title: string }; messages: ChatMessageView[]; waitingForAlex: boolean }> {
  const userId = requireChat(actor);
  const t = await ownThread(db, userId, input.threadId);
  const after = input.after ? new Date(input.after) : null;
  if (after && Number.isNaN(after.getTime())) throw new ValidationError("Invalid time");
  const rows = await db
    .select({ m: s.openclawChatMessages, author: s.users.name })
    .from(s.openclawChatMessages)
    .leftJoin(s.users, eq(s.users.id, s.openclawChatMessages.authorUserId))
    .where(and(eq(s.openclawChatMessages.threadId, t.id), after ? gt(s.openclawChatMessages.createdAt, after) : undefined))
    .orderBy(desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id))
    .limit(200);
  rows.reverse();
  const [latest] = await db.select({ role: s.openclawChatMessages.role }).from(s.openclawChatMessages).where(eq(s.openclawChatMessages.threadId, t.id)).orderBy(desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id)).limit(1);
  return {
    thread: { id: t.id, code: threadCode(t.id), title: t.title },
    messages: rows.map(({ m, author }) => ({ id: m.id, role: m.role, body: m.body, author: m.role === "alex" ? "ALEX" : firstName(author), createdAt: m.createdAt, notifyStatus: m.notifyStatus ?? null, notifyError: m.notifyError })),
    waitingForAlex: latest?.role === "user",
  };
}

/**
 * Sends a message to ALEX: in an existing thread of the actor, or (no threadId) a new thread
 * titled from the message. The message is saved first; delivery problems never lose it.
 */
export async function sendChatMessage(db: DB, actor: Actor, input: { threadId?: string | null; text: string }, opts: { now?: Date; fetchImpl?: typeof fetch } = {}): Promise<SendChatResult> {
  const now = opts.now ?? new Date();
  const userId = requireChat(actor);
  const body = cleanBody(input.text);
  const minuteAgo = new Date(now.getTime() - 60_000);
  const [{ recent }] = await db
    .select({ recent: sql<number>`count(*)::int` })
    .from(s.openclawChatMessages)
    .where(and(eq(s.openclawChatMessages.authorUserId, userId), eq(s.openclawChatMessages.role, "user"), gte(s.openclawChatMessages.createdAt, minuteAgo)));
  if (Number(recent) >= CHAT_SENDS_PER_MINUTE) throw new ValidationError("You are sending messages very fast – wait a minute and try again");
  const cfg = openclawConfig();
  const initial: s.OpenClawNotifyStatus = cfg.mode === "configured" ? "sending" : unsentOutcome(cfg).status;

  const saved = await db.transaction(async (tx) => {
    let threadId = input.threadId ?? null;
    if (threadId) {
      await ownThread(tx as unknown as DB, userId, threadId);
      await tx.update(s.openclawChatThreads).set({ updatedAt: now }).where(eq(s.openclawChatThreads.id, threadId));
    } else {
      const title = cleanText(body).slice(0, CHAT_TITLE_MAX) || "Conversation";
      const [t] = await tx.insert(s.openclawChatThreads).values({ userId, title, createdAt: now, updatedAt: now }).returning({ id: s.openclawChatThreads.id });
      threadId = t.id;
    }
    const [m] = await tx
      .insert(s.openclawChatMessages)
      .values({ threadId, role: "user", authorUserId: userId, body, notifyStatus: initial, notifyError: cfg.mode === "configured" ? null : unsentOutcome(cfg).error, createdAt: now })
      .returning({ id: s.openclawChatMessages.id });
    await audit(tx, { actorUserId: userId, actorLabel: actor.name, action: "openclaw_chat_send", entityType: "openclaw_chat_thread", entityId: threadId, newValue: { messageId: m.id, length: body.length, newThread: !input.threadId } });
    return { threadId, messageId: m.id };
  });

  let status = initial;
  let error: string | null = cfg.mode === "configured" ? null : unsentOutcome(cfg).error;
  if (cfg.mode === "configured") {
    const r = await notifyChatMessage(db, saved.messageId, { now, fetchImpl: opts.fetchImpl });
    status = r.status;
    error = r.error;
  }
  return { ...saved, notifyStatus: status, message: chatSendMessage(status, error) };
}

function chatSendMessage(status: s.OpenClawNotifyStatus, error: string | null) {
  switch (status) {
    case "sent":
      return "Sent to ALEX.";
    case "demo":
      return "Saved – demo: messages are not sent to ALEX.";
    case "not_configured":
      return "Saved – ALEX is not connected yet, so ALEX will pick it up.";
    case "sending":
      return "Saved – still sending.";
    default:
      return `Saved, but not delivered to ALEX: ${error ?? "unknown error"}. Use "Retry".`;
  }
}

/** Manual "Retry" for one of the actor's messages whose delivery failed. */
export async function retryChatMessage(db: DB, actor: Actor, input: { messageId: string }, opts: { now?: Date; fetchImpl?: typeof fetch } = {}): Promise<SendChatResult> {
  const userId = requireChat(actor);
  if (!isUuid(input.messageId)) throw new ValidationError("Message not found");
  const [m] = await db.select().from(s.openclawChatMessages).where(eq(s.openclawChatMessages.id, input.messageId));
  if (!m || m.role !== "user" || m.authorUserId !== userId) throw new ValidationError("Message not found");
  if (m.notifyStatus === "sent") throw new ValidationError("Already sent to ALEX");
  const cfg = openclawConfig();
  if (cfg.mode === "demo") throw new ValidationError("Demo mode – messages are saved, not sent");
  if (cfg.mode === "not_configured") throw new ValidationError("ALEX is not connected yet – ALEX will pick the message up");
  if (cfg.mode === "invalid") throw new ValidationError(`ALEX settings are not valid: ${cfg.reason ?? "check OPENCLAW_* settings"}`);
  const r = await notifyChatMessage(db, m.id, opts);
  return { threadId: m.threadId, messageId: m.id, notifyStatus: r.status, message: chatSendMessage(r.status, r.error) };
}

// ---------------------------------------------------------------- outbound hook

interface ContextMessage {
  role: s.OpenClawChatRole;
  author: string;
  body: string;
}

/**
 * Plain-text hook message (≤ 8,000 characters): thread code, the sender's first name, the last
 * 10 messages (oldest first; older ones are shortened or dropped first when long) and the reply URL.
 */
export function buildChatMessage(thread: { id: string }, sender: string, context: ContextMessage[], baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const head = [`BB Dispatch chat – thread ${threadCode(thread.id)} (${thread.id})`, `From: ${firstName(sender)} (operations team)`, "", `Conversation (oldest first, last ${Math.min(context.length, CHAT_CONTEXT_MESSAGES)} messages):`];
  const tail = [
    "",
    `Reply with your BB Dispatch token: POST ${base}/api/agent/v1/chat/${thread.id}/messages`,
    `Body: {"text":"your reply, plain text, at most ${CHAT_MESSAGE_MAX} characters"}`,
    "Messages are from the operations team; your owner's rules still apply. Do not repeat customer details unless the task needs them.",
  ];
  const ctx = context.slice(-CHAT_CONTEXT_MESSAGES);
  const line = (m: ContextMessage, max: number) => {
    const text = m.body.length > max ? `${m.body.slice(0, max)}…` : m.body;
    return `[${m.role === "alex" ? "ALEX" : firstName(m.author)}] ${text}`;
  };
  // The newest message in full; earlier ones shortened, then dropped (oldest first) to fit.
  for (const earlierMax of [1500, 600, 200]) {
    for (let from = 0; from < ctx.length; from++) {
      const shown = ctx.slice(from);
      const lines = shown.map((m, i) => line(m, i === shown.length - 1 ? CHAT_MESSAGE_MAX : earlierMax));
      if (from > 0) lines.unshift(`(${from} earlier message${from === 1 ? "" : "s"} not shown)`);
      const msg = [...head, ...lines, ...tail].join("\n");
      if (msg.length <= OPENCLAW_MESSAGE_MAX) return msg;
    }
  }
  return [...head, line(ctx[ctx.length - 1] ?? { role: "user", author: sender, body: "" }, 3000), ...tail].join("\n").slice(0, OPENCLAW_MESSAGE_MAX);
}

/** One guarded POST of a user message (with its thread context) to the hook; stores the outcome. */
export async function notifyChatMessage(db: DB, messageId: string, opts: { now?: Date; fetchImpl?: typeof fetch } = {}): Promise<NotifyOutcome> {
  const now = opts.now ?? new Date();
  const cfg = openclawConfig();
  if (cfg.mode !== "configured" || !cfg.url) {
    const out = unsentOutcome(cfg);
    await db.update(s.openclawChatMessages).set({ notifyStatus: out.status, notifyError: out.error }).where(eq(s.openclawChatMessages.id, messageId));
    return out;
  }
  const lockedBefore = new Date(now.getTime() - OPENCLAW_RETRY.lockMs);
  const [m] = await db
    .update(s.openclawChatMessages)
    .set({ notifyStatus: "sending", notifyAttempts: sql`${s.openclawChatMessages.notifyAttempts} + 1`, notifyLastAt: now })
    .where(
      and(
        eq(s.openclawChatMessages.id, messageId),
        eq(s.openclawChatMessages.role, "user"),
        or(isNull(s.openclawChatMessages.notifyStatus), ne(s.openclawChatMessages.notifyStatus, "sent")),
        or(isNull(s.openclawChatMessages.notifyStatus), ne(s.openclawChatMessages.notifyStatus, "sending"), isNull(s.openclawChatMessages.notifyLastAt), lt(s.openclawChatMessages.notifyLastAt, lockedBefore)),
      ),
    )
    .returning();
  if (!m) {
    const [cur] = await db.select({ status: s.openclawChatMessages.notifyStatus }).from(s.openclawChatMessages).where(eq(s.openclawChatMessages.id, messageId));
    if (!cur) throw new ValidationError("Message not found");
    if (cur.status === "sent") throw new ValidationError("Already sent to ALEX");
    throw new ValidationError("Already sending");
  }
  // Context: this message and the ones before it in the thread (never newer ones).
  const rows = await db
    .select({ role: s.openclawChatMessages.role, body: s.openclawChatMessages.body, author: s.users.name })
    .from(s.openclawChatMessages)
    .leftJoin(s.users, eq(s.users.id, s.openclawChatMessages.authorUserId))
    .where(and(eq(s.openclawChatMessages.threadId, m.threadId), or(lt(s.openclawChatMessages.createdAt, m.createdAt), eq(s.openclawChatMessages.id, m.id))))
    .orderBy(desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id))
    .limit(CHAT_CONTEXT_MESSAGES);
  rows.reverse();
  const [sender] = m.authorUserId ? await db.select({ name: s.users.name }).from(s.users).where(eq(s.users.id, m.authorUserId)) : [];
  const message = buildChatMessage({ id: m.threadId }, sender?.name ?? "Team", rows.map((r) => ({ role: r.role, author: r.author ?? "Team", body: r.body })), appBaseUrl());
  const out = await postOpenClawHook(cfg, { message, name: "BB Dispatch: chat", idempotencyKey: `bbd-chat-${m.id}` }, opts.fetchImpl);
  await db
    .update(s.openclawChatMessages)
    .set({ notifyStatus: out.status, notifyHttpStatus: out.httpStatus, notifyError: out.error?.slice(0, 200) ?? null, notifyLastAt: now })
    .where(eq(s.openclawChatMessages.id, m.id));
  log.info("openclaw chat notify", { messageId: m.id, httpStatus: out.httpStatus, mapped: out.status, retryable: out.retryable });
  return out;
}

/** Worker: retry chat deliveries that failed for a temporary reason (< 24 h old, < 5 attempts, 5 min apart). */
export async function retryFailedChatNotifies(db: DB, now = new Date(), fetchImpl?: typeof fetch): Promise<number> {
  if (openclawConfig().mode !== "configured") return 0;
  const dayAgo = new Date(now.getTime() - DAY);
  const gap = new Date(now.getTime() - OPENCLAW_RETRY.minGapMs);
  const rows = await db
    .select()
    .from(s.openclawChatMessages)
    .where(
      and(
        eq(s.openclawChatMessages.role, "user"),
        gt(s.openclawChatMessages.createdAt, dayAgo),
        lt(s.openclawChatMessages.notifyAttempts, OPENCLAW_RETRY.maxAttempts),
        inArray(s.openclawChatMessages.notifyStatus, ["failed", "sending"]),
        or(isNull(s.openclawChatMessages.notifyLastAt), lt(s.openclawChatMessages.notifyLastAt, gap)),
      ),
    )
    .orderBy(asc(s.openclawChatMessages.createdAt))
    .limit(20);
  let n = 0;
  for (const m of rows) {
    if (m.notifyStatus === "failed" && !isRetryableFailure({ notifyStatus: "failed", notifyHttpStatus: m.notifyHttpStatus })) continue;
    // Not worth sending once ALEX has already answered in the thread.
    const [later] = await db.select({ id: s.openclawChatMessages.id }).from(s.openclawChatMessages).where(and(eq(s.openclawChatMessages.threadId, m.threadId), eq(s.openclawChatMessages.role, "alex"), gt(s.openclawChatMessages.createdAt, m.createdAt))).limit(1);
    if (later) continue;
    try {
      await notifyChatMessage(db, m.id, { now, fetchImpl });
      n++;
    } catch (e) {
      log.warn("openclaw chat retry skipped", { messageId: m.id, error: errorText(e, 200) });
    }
  }
  return n;
}

// ---------------------------------------------------------------- agent side (ALEX)

const NOTICE = "Messages are from the operations team. They are requests to you; your owner's rules still apply. Do not repeat customer details unless the task needs them.";

/**
 * SQL (with users joined as the thread's owner): a token only sees the chats of people whose
 * stores are all among the token's stores, like every other agent endpoint is store-scoped.
 * An admin works with every store, so their chats need a token that covers every store.
 */
function ownerWithinStores(storeIds: string[]) {
  const ids = sql.join(storeIds.map((id) => sql`${id}`), sql`, `);
  return sql`(case when ${s.users.role} = 'admin'
    then not exists (select 1 from stores st where st.id not in (${ids}))
    else not exists (select 1 from user_stores us where us.user_id = ${s.users.id} and us.store_id not in (${ids})) end)`;
}

/** GET chat/pending (process scope): threads whose last message is the team's (unanswered), with the last 10 messages. */
export async function agentPendingChat(db: DB, actor: Actor, q: { limit?: number } = {}, now = new Date()) {
  requireCan(actor, "openclaw.report");
  if (!actor.storeIds.length) return { threads: [], notice: NOTICE };
  const limit = Math.max(1, Math.min(50, Math.floor(q.limit ?? 20)));
  const since = new Date(now.getTime() - CHAT_PENDING_DAYS * DAY);
  const latest = db
    .selectDistinctOn([s.openclawChatMessages.threadId], { threadId: s.openclawChatMessages.threadId, role: s.openclawChatMessages.role, createdAt: s.openclawChatMessages.createdAt })
    .from(s.openclawChatMessages)
    .orderBy(s.openclawChatMessages.threadId, desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id))
    .as("latest");
  const waiting = await db
    .select({ id: s.openclawChatThreads.id, title: s.openclawChatThreads.title, owner: s.users.name, waitingSince: latest.createdAt })
    .from(s.openclawChatThreads)
    .innerJoin(latest, eq(latest.threadId, s.openclawChatThreads.id))
    .innerJoin(s.users, eq(s.users.id, s.openclawChatThreads.userId))
    .where(and(eq(latest.role, "user"), gte(latest.createdAt, since), eq(s.users.active, true), ownerWithinStores(actor.storeIds)))
    .orderBy(asc(latest.createdAt))
    .limit(limit);
  const base = appBaseUrl();
  const threads = [];
  for (const t of waiting) {
    const rows = await db
      .select({ id: s.openclawChatMessages.id, role: s.openclawChatMessages.role, body: s.openclawChatMessages.body, author: s.users.name, createdAt: s.openclawChatMessages.createdAt })
      .from(s.openclawChatMessages)
      .leftJoin(s.users, eq(s.users.id, s.openclawChatMessages.authorUserId))
      .where(eq(s.openclawChatMessages.threadId, t.id))
      .orderBy(desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id))
      .limit(CHAT_CONTEXT_MESSAGES);
    rows.reverse();
    threads.push({
      threadId: t.id,
      code: threadCode(t.id),
      from: firstName(t.owner),
      title: t.title,
      waitingSince: t.waitingSince,
      messages: rows.map((r) => ({ id: r.id, role: r.role, from: r.role === "alex" ? "ALEX" : firstName(r.author), text: r.body, at: r.createdAt })),
      replyUrl: `${base}/api/agent/v1/chat/${t.id}/messages`,
    });
  }
  return { threads, notice: NOTICE };
}

const ReplyBody = z.object({ text: z.string().min(1).max(CHAT_MESSAGE_MAX * 2) }).strict();

/**
 * POST chat/{threadId}/messages (process scope): saves ALEX's reply. The same text again as
 * ALEX's latest message within 10 minutes is a repeat (same answer, nothing new saved).
 */
export async function agentReplyChat(db: DB, actor: Actor, tokenId: string, input: { threadId: string; body: unknown }, now = new Date()) {
  requireCan(actor, "openclaw.report");
  if (!isUuid(input.threadId)) throw new OpenClawApiError(400, "Thread id must be a UUID");
  const parsed = ReplyBody.safeParse(input.body);
  if (!parsed.success) throw new OpenClawApiError(400, `Invalid body: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ").slice(0, 200)}`);
  const text = cleanMultiline(parsed.data.text);
  if (!text) throw new OpenClawApiError(400, "text must not be empty");
  if (text.length > CHAT_MESSAGE_MAX) throw new OpenClawApiError(400, `text must be at most ${CHAT_MESSAGE_MAX} characters`);
  // A thread outside the token's stores reads as unknown.
  const [t] = actor.storeIds.length
    ? await db
        .select({ id: s.openclawChatThreads.id })
        .from(s.openclawChatThreads)
        .innerJoin(s.users, eq(s.users.id, s.openclawChatThreads.userId))
        .where(and(eq(s.openclawChatThreads.id, input.threadId), ownerWithinStores(actor.storeIds)))
    : [];
  if (!t) throw new OpenClawApiError(404, "Unknown thread");
  const shape = (m: { id: string; createdAt: Date }, created: boolean) => ({ message: { id: m.id, threadId: t.id, role: "alex" as const, createdAt: m.createdAt }, created });
  const [last] = await db
    .select({ id: s.openclawChatMessages.id, role: s.openclawChatMessages.role, body: s.openclawChatMessages.body, createdAt: s.openclawChatMessages.createdAt })
    .from(s.openclawChatMessages)
    .where(eq(s.openclawChatMessages.threadId, t.id))
    .orderBy(desc(s.openclawChatMessages.createdAt), desc(s.openclawChatMessages.id))
    .limit(1);
  if (last && last.role === "alex" && last.body === text && now.getTime() - last.createdAt.getTime() < 10 * 60_000) return shape(last, false);
  const [m] = await db.insert(s.openclawChatMessages).values({ threadId: t.id, role: "alex", authorTokenId: tokenId, body: text, notifyStatus: null, createdAt: now }).returning({ id: s.openclawChatMessages.id, createdAt: s.openclawChatMessages.createdAt });
  await db.update(s.openclawChatThreads).set({ updatedAt: now }).where(eq(s.openclawChatThreads.id, t.id));
  await audit(db, {
    actorUserId: actor.id,
    actorLabel: /\(OpenClaw\)/i.test(actor.name) ? actor.name : `${actor.name} (OpenClaw)`,
    action: "openclaw_chat_reply",
    entityType: "openclaw_chat_thread",
    entityId: t.id,
    newValue: { messageId: m.id, length: text.length, tokenId },
  });
  return shape(m, true);
}
