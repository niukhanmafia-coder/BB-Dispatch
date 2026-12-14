/**
 * Roles (docs/ROLES_AND_TRACKING.md §A, §F, owner decisions §I): the full permission matrix,
 * and server-side enforcement for Logistics (no ALEX, no Alex) in services, server actions,
 * page loaders and the agent API. The Admin / Owner and the Operations Specialist can send
 * to ALEX (§I.2); only the ALEX service account reports, and it cannot sign in.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order, schema as s } from "./helpers";

// Server actions and page loaders read the signed-in user through these modules.
const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] }, cookie: null as string | null }));
vi.mock("@/auth/actor", () => ({
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
  toActor: (u: { id: string; name: string; role: string; storeIds: string[] }) => ({ id: u.id, name: u.name, role: u.role, storeIds: u.storeIds }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (k === "bbd_session" && h.cookie ? { value: h.cookie } : undefined), set: vi.fn(), delete: vi.fn() }),
  headers: async () => new Headers(),
}));

import { can, ForbiddenError, ROLE_LABEL, SIGN_IN_ROLES, type Permission } from "@/auth/rbac";
import type { Role } from "@/db/schema";
import { ValidationError, type Actor } from "@/services/actor";
import { getCurrentUser, hashToken, login } from "@/auth/session";
import * as A from "@/services/actions";
import { overview } from "@/services/queries";
import { orderBoard } from "@/services/board";
import { cancelOpenClawItem, listOpenClawRequests, previewOpenClaw, retryOpenClawNotify, sendOrdersToOpenClaw } from "@/services/openclaw";
import { briefPayload, chatWithAlex, deleteConversation, generateBrief, getConversation, listConversations, recentActivity, recentBriefs } from "@/alex/alex";
import { cancelAction, executeAction, proposeAction } from "@/alex/actions";
import { forgetNote, listNotes, saveNote } from "@/alex/memory";
import { AgentError, authenticate, handle, handlePost, withoutOpenClaw } from "@/agent/api";
import { agentReportResult } from "@/services/openclaw";
import {
  alexChatAction,
  alexDecideAction,
  briefAction,
  deleteConversationAction,
  forgetNoteAction,
  previewOpenClawAction,
  previewTrackingUpdateAction,
  pushTrackingUpdateAction,
  sendToOpenClawAction,
} from "@/app/actions";
import { Forbidden } from "@/components/ui";
import AlexPage from "@/app/(app)/alex/page";
import AlexConversationPage from "@/app/(app)/alex/c/[id]/page";
import AlexBriefsPage from "@/app/(app)/alex/briefs/page";
import OpenClawPage from "@/app/(app)/openclaw/page";

// ---------------------------------------------------------------- the matrix

const ROLES: Role[] = ["admin", "ops_manager", "dispatch", "warehouse", "customer_service", "openclaw_agent"];
/**
 * A literal copy of §A.3 with the owner decisions of §I applied (admin keeps openclaw.send).
 * Columns: admin, ops_manager, dispatch, warehouse, customer_service, openclaw_agent.
 * Any change here must be deliberate.
 */
const MATRIX: Record<Permission, string> = {
  "queue.view": "XXXXXX",
  "queue.assign": "XXXXX.",
  "evidence.packing": "XX.X..",
  "evidence.handover.submit": "XXX...",
  "evidence.review": "XX....",
  "evidence.closure.submit": "XX..X.",
  "hold.place": "XXXXX.",
  "hold.confirm": "XX....",
  "hold.release": "XX....",
  "stock.notice": "XX.X..",
  "restock.decide": "XX....",
  "preorder.eta": "XX..X.",
  "preorder.release": "XX....",
  "split.record": "XXXX..",
  "split.approve": "XX....",
  "case.resolve": "XXXXX.",
  "case.assign": "XXX...",
  "sync.retry": "XX....",
  "import.ledger": "XX.X..",
  "import.manifest": "XXXX..",
  "import.orders": "XX....",
  "admin.users": "X.....",
  "admin.calendars": "X.....",
  "admin.mappings": "X.....",
  "admin.components": "X.....",
  "admin.tokens": "X.....",
  "admin.credentials": "X.....",
  "sop.approve": "X.....",
  "docs.download": "XXXX..",
  "alex.use": "XX.XX.",
  "parcel.match": "XXX...",
  "openclaw.view": "XX.XX.",
  "openclaw.send": "XX....",
  "openclaw.report": ".....X",
  "kpi.team": "XXXXX.",
  "kpi.people": "XX....",
  "tracking.update": "XXX...",
  "stores.manage": "X.....",
};

describe("permission matrix", () => {
  it("can(role, permission) equals the table for every role and permission", () => {
    const wrong: string[] = [];
    for (const [p, row] of Object.entries(MATRIX) as [Permission, string][]) {
      ROLES.forEach((r, i) => {
        if (can(r, p) !== (row[i] === "X")) wrong.push(`${r} ${p}: expected ${row[i] === "X"}`);
      });
    }
    expect(wrong).toEqual([]);
  });

  it("labels and sign-in roles", () => {
    expect(ROLE_LABEL).toMatchObject({ admin: "Admin / Owner", ops_manager: "Operations Specialist", dispatch: "Logistics", openclaw_agent: "ALEX agent (service account)" });
    expect(SIGN_IN_ROLES).not.toContain("openclaw_agent");
    expect([...SIGN_IN_ROLES].sort()).toEqual(ROLES.filter((r) => r !== "openclaw_agent").sort());
  });
});

// ---------------------------------------------------------------- services

let db: DB;
let priya: Actor; // Logistics
let maya: Actor; // Operations Specialist
let lena: Actor; // Admin / Owner
const userOf = async (email: string) => {
  const a = await actorFor(db, email);
  return { id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds };
};

beforeAll(async () => {
  db = await demoDb();
  priya = await actorFor(db, "dispatch@demo.local");
  maya = await actorFor(db, "ops@demo.local");
  lena = await actorFor(db, "lead@demo.local");
});
beforeEach(() => {
  h.user = null;
  h.cookie = null;
});

describe("Logistics has no ALEX hand-off and no Alex assistant (services)", () => {
  it("every Send-to-ALEX service is Forbidden", async () => {
    const id = (await order(db, "me", "#1026")).id;
    await expect(previewOpenClaw(db, priya, { orderIds: [id] }, ANCHOR)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(sendOrdersToOpenClaw(db, priya, { orderIds: [id] }, { now: ANCHOR })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(retryOpenClawNotify(db, priya, { requestId: crypto.randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelOpenClawItem(db, priya, { itemId: crypto.randomUUID(), reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listOpenClawRequests(db, priya)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("every Alex service is Forbidden, including proposals made before the role change", async () => {
    const conv = await chatWithAlex(db, maya, { question: "What is overdue right now?" });
    await expect(chatWithAlex(db, priya, { question: "hi" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listConversations(db, priya)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getConversation(db, priya, conv.conversationId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(deleteConversation(db, priya, conv.conversationId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(briefPayload(db, priya, "all")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(generateBrief(db, priya, { slot: "adhoc", store: "all" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(recentBriefs(db, priya)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(recentActivity(db, priya)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listNotes(db, priya)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(saveNote(db, priya, { content: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(forgetNote(db, priya, crypto.randomUUID())).rejects.toBeInstanceOf(ForbiddenError);
    // A proposal Priya made while she still had Alex cannot be confirmed or cancelled now.
    const [c] = await db.insert(s.alexConversations).values({ userId: priya.id!, title: "old" }).returning();
    const proposal = await proposeAction(db, { ...priya, role: "ops_manager" }, c.id, "retry_source_sync", { connectionId: "shopify-me" });
    expect(proposal.proposed).toBe(true);
    const pid = (proposal as { actionId: string }).actionId;
    await expect(executeAction(db, priya, pid)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelAction(db, priya, pid)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await db.select().from(s.alexActions).where(eq(s.alexActions.id, pid)))[0].status).toBe("pending");
    await expect(executeAction(db, priya, crypto.randomUUID())).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelAction(db, priya, crypto.randomUUID())).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("overview: no brief for Logistics; others only get a brief within their stores", async () => {
    expect((await overview(db, priya, "all")).brief).toBeNull();
    expect((await overview(db, maya, "all")).brief).not.toBeNull();
    // A brief that covers a store Noura (KSA only) cannot see is never shown to her.
    const noura = await actorFor(db, "cs.ksa@demo.local");
    const b = (await overview(db, noura, "all")).brief as { scopeStores: string[] } | null;
    if (b) expect(b.scopeStores.every((x) => noura.storeIds.includes(x))).toBe(true);
  });

  it("board: Logistics rows carry no ALEX data or wording, and the ALEX filters are ignored", async () => {
    const forMaya = await orderBoard(db, maya, { store: "all", stage: "all", withOpenClaw: true, pageSize: 100 }, ANCHOR);
    expect(forMaya.rows.length).toBeGreaterThan(0);
    expect(forMaya.rows.some((r) => r.openclaw)).toBe(true);
    const all = await orderBoard(db, priya, { store: "all", stage: "all", pageSize: 100 }, ANCHOR);
    const filtered = await orderBoard(db, priya, { store: "all", stage: "all", withOpenClaw: true, alexState: "with", pageSize: 100 }, ANCHOR);
    expect(filtered.total).toBe(all.total);
    for (const r of [...all.rows, ...filtered.rows]) {
      expect(r.openclaw).toBeNull();
      expect(`${r.reason ?? ""} ${r.nextStep ?? ""}`).not.toMatch(/ALEX/);
    }
    const fresh = all.rows.find((r) => r.stage === "new");
    if (fresh?.nextStep) expect(fresh.nextStep).toMatch(/Waiting for the Operations Specialist to create the AWB/);
  });
});

describe("who can send to ALEX (§I.2)", () => {
  it("the Admin / Owner and the Operations Specialist can preview and send; Logistics cannot", async () => {
    const [a, b] = [(await order(db, "me", "#1026")).id, (await order(db, "ksa", "#1016")).id];
    expect((await previewOpenClaw(db, lena, { orderIds: [a] }, ANCHOR)).toSend).toHaveLength(1);
    expect((await previewOpenClaw(db, maya, { orderIds: [b] }, ANCHOR)).toSend).toHaveLength(1);
    expect(await listOpenClawRequests(db, lena)).toBeTruthy();
  });

  it("nobody but the ALEX service account can report a result", async () => {
    for (const a of [lena, maya, priya]) {
      await expect(agentReportResult(db, a, crypto.randomUUID(), { requestId: crypto.randomUUID(), orderId: crypto.randomUUID(), body: { status: "acknowledged" } })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});

// ---------------------------------------------------------------- server actions

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const FORBIDDEN = /permission/i;

describe("server actions check permissions themselves", () => {
  it("Logistics gets Forbidden from every Alex and ALEX action", async () => {
    h.user = await userOf("dispatch@demo.local");
    expect(await alexChatAction({ question: "hello" })).toMatchObject({ ok: false, error: expect.stringMatching(FORBIDDEN) });
    expect(await alexDecideAction({ actionId: crypto.randomUUID(), decision: "confirm" })).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await alexDecideAction({ actionId: crypto.randomUUID(), decision: "cancel" })).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await briefAction(null as never, fd({ store: "all" }))).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await forgetNoteAction(null as never, fd({ id: crypto.randomUUID() }))).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await deleteConversationAction(null as never, fd({ id: crypto.randomUUID() }))).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    const id = (await order(db, "me", "#1026")).id;
    const itemsBefore = (await db.select().from(s.openclawRequestItems).where(eq(s.openclawRequestItems.orderId, id))).length;
    expect(await previewOpenClawAction({ orderIds: [id] })).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await sendToOpenClawAction(null as never, fd({ orderId: id }))).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    expect(await db.select().from(s.openclawRequestItems).where(eq(s.openclawRequestItems.orderId, id))).toHaveLength(itemsBefore);
  });

  it("the Admin / Owner and the Operations Specialist can preview Send to ALEX through the action", async () => {
    const id = (await order(db, "me", "#1026")).id;
    for (const email of ["lead@demo.local", "ops@demo.local"]) {
      h.user = await userOf(email);
      const r = await previewOpenClawAction({ orderIds: [id] });
      expect(r.ok, email).toBe(true);
    }
  });

  it("tracking actions: Warehouse and Customer Service are Forbidden; Logistics may (demo: saved in app only)", async () => {
    const id = (await order(db, "ksa", "#1016")).id;
    for (const email of ["warehouse.ksa@demo.local", "cs.ksa@demo.local"]) {
      h.user = await userOf(email);
      expect(await previewTrackingUpdateAction({ orderId: id, carrier: "geohaul", awb: "GH55550001" }), email).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
      expect(await pushTrackingUpdateAction(null, fd({ orderId: id, carrier: "geohaul", awb: "GH55550001" })), email).toMatchObject({ ok: false, message: expect.stringMatching(FORBIDDEN) });
    }
    h.user = await userOf("dispatch@demo.local");
    const p = await previewTrackingUpdateAction({ orderId: id, carrier: "geohaul", awb: "GH55550001" });
    expect(p.ok).toBe(true);
    // Kill switch off by default: saved in the app, nothing sent.
    expect(await pushTrackingUpdateAction(null, fd({ orderId: id, carrier: "geohaul", awb: "GH55550001" }))).toMatchObject({ ok: true, status: "saved", code: "disabled" });
  });
});

describe("page loaders refuse before any query", () => {
  it("Logistics gets Forbidden on /alex, /alex/c/[id], /alex/briefs and /openclaw", async () => {
    h.user = await userOf("dispatch@demo.local");
    const sp = Promise.resolve({});
    const pages = [
      await AlexPage({ searchParams: sp } as never),
      await AlexConversationPage({ params: Promise.resolve({ id: crypto.randomUUID() }), searchParams: sp }),
      await AlexBriefsPage({ searchParams: sp }),
      await OpenClawPage({ searchParams: sp }),
    ] as { type: unknown }[];
    for (const el of pages) expect(el.type).toBe(Forbidden);
  });

  it("the Operations Specialist is not refused on /openclaw", async () => {
    h.user = await userOf("ops@demo.local");
    const el = (await OpenClawPage({ searchParams: Promise.resolve({}) })) as { type: unknown };
    expect(el.type).not.toBe(Forbidden);
  });
});

// ---------------------------------------------------------------- agent API and sign-in

describe("agent API", () => {
  it("Logistics read token: 403 on brief/latest, no openclaw* fields on orders; the ALEX agent token reads briefs and requests", async () => {
    const t = await A.createApiToken(db, lena, { label: "priya reader", userId: priya.id! });
    const pr = await authenticate(db, `Bearer ${t.token}`);
    await expect(handle(db, pr.actor, ["brief", "latest"], new URLSearchParams(), pr)).rejects.toMatchObject({ status: 403 });
    // An order ALEX worked on still shows no ALEX data to Logistics.
    const [item] = await db.select().from(s.openclawRequestItems).limit(1);
    const [o] = await db.select().from(s.orders).where(eq(s.orders.id, item.orderId));
    const out = (await handle(db, pr.actor, ["orders", o.orderNumber.replace(/^#/, "")], new URLSearchParams(`store=${o.storeId}`), pr)) as Record<string, unknown>;
    expect(out.found).toBe(true);
    expect(Object.keys(out).filter((k) => /openclaw/i.test(k))).toEqual([]);
    expect(JSON.stringify(out)).not.toMatch(/"openclaw/i);
    expect(out).toHaveProperty("shopifyTracking");

    const ms = await authenticate(db, `Bearer ${(await A.createApiToken(db, lena, { label: "maya reader", userId: maya.id! })).token}`);
    expect(((await handle(db, ms.actor, ["orders", o.orderNumber.replace(/^#/, "")], new URLSearchParams(`store=${o.storeId}`), ms)) as { found: boolean }).found).toBe(true);
    // The payload filter itself: openclaw* fields are dropped only for roles without openclaw.view.
    const payload = { order: "#1", openclaw: { status: "processed" }, openclawItems: [1] };
    expect(withoutOpenClaw(payload, priya)).toEqual({ order: "#1" });
    expect(withoutOpenClaw(payload, maya)).toEqual(payload);

    const alexUser = await actorFor(db, "alex.openclaw@demo.local");
    const at = await A.createApiToken(db, lena, { label: "ALEX", userId: alexUser.id!, scopes: ["process"] });
    const al = await authenticate(db, `Bearer ${at.token}`);
    await expect(handle(db, al.actor, ["brief", "latest"], new URLSearchParams(), al)).resolves.toBeTruthy();
    await expect(handle(db, al.actor, ["process-requests"], new URLSearchParams(), al)).resolves.toBeTruthy();
    // The agent API has no tracking write route.
    await expect(handlePost(db, al, ["orders", o.id, "tracking"], { contentType: "application/json", contentLength: null, bodyText: "{}" })).rejects.toBeInstanceOf(AgentError);
  });

  it("a process token only for a user who can report", async () => {
    await expect(A.createApiToken(db, lena, { label: "x", userId: priya.id!, scopes: ["process"] })).rejects.toBeInstanceOf(ValidationError);
    await expect(A.createApiToken(db, lena, { label: "x", userId: maya.id!, scopes: ["process"] })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("sign-in", () => {
  it("the ALEX service account cannot sign in (same message as a wrong password)", async () => {
    const r = await login("alex.openclaw@demo.local", "test-password-123");
    expect(r).toEqual({ ok: false, error: "Email or password is incorrect." });
    expect(await login("ops@demo.local", "test-password-123")).toEqual({ ok: true });
  });

  it("a user changed to the ALEX agent role loses the open session; their process token keeps working", async () => {
    const userId = await A.createUser(db, lena, { email: "temp.logistics@demo.local", name: "Temp", role: "dispatch", storeIds: ["me"], password: "another-password-1" });
    const token = "session-token-for-test";
    await db.insert(s.sessions).values({ id: hashToken(token), userId, expiresAt: new Date(Date.now() + 3_600_000) });
    h.cookie = token;
    expect((await getCurrentUser())?.id).toBe(userId);
    await A.updateUser(db, lena, { userId, role: "openclaw_agent" });
    expect(await db.select().from(s.sessions).where(eq(s.sessions.userId, userId))).toHaveLength(0);
    // Even a session row that survived would not sign them in: the role is re-read.
    await db.insert(s.sessions).values({ id: hashToken(token), userId, expiresAt: new Date(Date.now() + 3_600_000) });
    expect(await getCurrentUser()).toBeNull();
    const pt = await A.createApiToken(db, lena, { label: "agent", userId, scopes: ["process"] });
    const auth = await authenticate(db, `Bearer ${pt.token}`);
    await expect(handle(db, auth.actor, ["process-requests"], new URLSearchParams(), auth)).resolves.toBeTruthy();
    const [aud] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "user_role_change"), eq(s.auditLog.entityId, userId)));
    expect(aud?.newValue).toMatchObject({ to: "openclaw_agent" });
  });
});
