/**
 * Task cards pushed to ALEX (docs/PIVOT.md): validation and permissions, the recipient stored
 * encrypted, the hook message (exact shape, NO personal data), retries, ALEX's results moving
 * the card (AWB → tracked order-less parcel on the right account), cancel / done and the 30-day
 * purge of recipient details.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, schema as s } from "./helpers";
import { placeTask, UNTRACKED_TASK_STUCK_HOURS } from "@/domain/kanban";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError, type Actor } from "@/services/actor";
import { decryptSecret } from "@/lib/crypto";
import {
  buildTaskMessage,
  cancelTask,
  createTask,
  getTask,
  listTasks,
  markTaskDone,
  purgeExpiredDocuments,
  purgeTaskRecipients,
  pushTask,
  recordTaskResult,
  retryFailedTaskNotifies,
  taskIdempotencyKey,
  type CreateTaskInput,
} from "@/services/ops-tasks";
import { loadKanban } from "@/services/kanban";
import { agentUploadItemDocument, agentUploadTaskDocument, saveDocument } from "@/services/documents";
import { reconcile } from "@/reconcile/engine";

const HOOK_URL = "https://gw.example.test/hooks/agent";
const TOKEN = "tok-SECRET-do-not-leak-9917";
const BASE = "https://dispatch.example.test";
const KEY = Buffer.alloc(32, 7).toString("base64");
const RECIPIENT = { name: "Huda Al Mansouri", phone: "+971 50 123 4567", address: "Villa 12, Street 4, Al Barsha 2", city: "Dubai", country: "United Arab Emirates" };
const PII = [RECIPIENT.name, "Huda", "Mansouri", RECIPIENT.phone, "123 4567", "Villa 12", "Al Barsha", RECIPIENT.address];

let db: DB;
let maya: Actor;
let alexUser: Actor;
let tokenId: string;

beforeAll(async () => {
  db = await demoDb();
  maya = await actorFor(db, "ops@demo.local");
  alexUser = await actorFor(db, "alex.openclaw@demo.local");
  const lead = await actorFor(db, "lead@demo.local");
  const { createApiToken } = await import("@/services/actions");
  tokenId = (await createApiToken(db, lead, { label: "ALEX", userId: alexUser.id!, scopes: ["process"] })).id;
});
beforeEach(() => {
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", KEY);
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
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const ok = () => new Response(JSON.stringify({ ok: true, runId: "run-7" }), { status: 200 });
const foc = (extra: Partial<CreateTaskInput> = {}): CreateTaskInput => ({
  storeId: "me",
  kind: "foc_awb",
  title: "FOC sterilizer for influencer",
  instruction: "Create an SMSA AWB.\nShip from the Dubai warehouse.",
  lines: [{ sku: "brz0103", qty: 1 }, { sku: "BRZ0190", qty: "2" }],
  recipient: RECIPIENT,
  ...extra,
});
const row = async (id: string) => (await db.select().from(s.opsTasks).where(eq(s.opsTasks.id, id)))[0];
const noPii = (text: string) => {
  for (const p of PII) expect(text, `must not contain "${p}"`).not.toContain(p);
};

describe("creating a task", () => {
  it("only roles with openclaw.send, only in their stores", async () => {
    for (const email of ["dispatch@demo.local", "warehouse.me@demo.local", "cs@demo.local"]) {
      await expect(createTask(db, await actorFor(db, email), foc()), email).rejects.toBeInstanceOf(ForbiddenError);
    }
    await expect(createTask(db, { ...maya, storeIds: ["ksa"] }, foc())).rejects.toBeInstanceOf(ForbiddenError);
    const lead = await actorFor(db, "lead@demo.local");
    expect((await createTask(db, lead, foc())).stage).toBe("new");
  });

  it("validates title, SKUs, quantities, recipient and carrier", async () => {
    await expect(createTask(db, maya, foc({ title: "  " }))).rejects.toThrow("Give the task a short title");
    await expect(createTask(db, maya, foc({ title: "x".repeat(121) }))).rejects.toThrow("at most 120");
    await expect(createTask(db, maya, foc({ instruction: "y".repeat(2001) }))).rejects.toThrow("at most 2000");
    await expect(createTask(db, maya, foc({ lines: [] }))).rejects.toThrow("Add at least one SKU");
    await expect(createTask(db, maya, foc({ lines: [{ sku: "BRZ 01;03", qty: 1 }] }))).rejects.toThrow("is not valid");
    await expect(createTask(db, maya, foc({ lines: [{ sku: "BRZ0103", qty: 0 }] }))).rejects.toThrow("whole number");
    await expect(createTask(db, maya, foc({ lines: [{ sku: "BRZ0103", qty: 1.5 }] }))).rejects.toThrow("whole number");
    await expect(createTask(db, maya, foc({ lines: Array.from({ length: 21 }, (_, i) => ({ sku: `SKU${i}`, qty: 1 })) }))).rejects.toThrow("At most 20 SKUs");
    await expect(createTask(db, maya, foc({ recipient: null }))).rejects.toThrow("Add the recipient");
    await expect(createTask(db, maya, foc({ recipient: { ...RECIPIENT, city: "" } }))).rejects.toThrow("Recipient: fill in city");
    await expect(createTask(db, maya, foc({ recipient: { ...RECIPIENT, phone: "call me <b>" } }))).rejects.toThrow("Recipient phone");
    await expect(createTask(db, maya, foc({ carrierHint: "geohaul" }))).rejects.toThrow("GeoHaul does not ship for this store");
    await expect(createTask(db, maya, foc({ storeId: "nowhere" }))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createTask(db, maya, { storeId: "me", kind: "other", title: "Check the shelf" })).rejects.toThrow("Add the SKUs or an instruction");
    // "Other" tasks need no recipient.
    expect((await createTask(db, maya, { storeId: "ksa", kind: "other", title: "Collect the label copies", instruction: "Send them to the office" })).stage).toBe("new");
  });

  it("merges repeated SKUs, upper-cases them, and stores the recipient only encrypted (bound to the task)", async () => {
    const t = await createTask(db, maya, foc({ lines: [{ sku: "brz0103", qty: 1 }, { sku: "BRZ0103", qty: 2 }] }));
    const r = await row(t.taskId);
    expect(r.lines).toEqual([{ sku: "BRZ0103", qty: 3 }]);
    expect(r.recipientEnc).toMatch(/^v1:/);
    noPii(JSON.stringify(r));
    expect(JSON.parse(decryptSecret(r.recipientEnc!, `ops_task:${r.id}:recipient`, r.recipientKeyVersion!))).toEqual(RECIPIENT);
    // Copied to another task, the ciphertext does not open.
    const other = await createTask(db, maya, foc());
    await db.update(s.opsTasks).set({ recipientEnc: r.recipientEnc, recipientKeyVersion: r.recipientKeyVersion }).where(eq(s.opsTasks.id, other.taskId));
    const d = await getTask(db, maya, other.taskId);
    expect(d?.recipient).toBeNull();
    expect(d?.recipientError).toMatch(/cannot be opened/);
    // The creation audit has codes and counts only.
    const [a] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "ops_task_create"), eq(s.auditLog.entityId, t.taskId)));
    expect(a.newValue).toMatchObject({ code: t.code, kind: "foc_awb", lines: 1, units: 3, recipient: true });
    noPii(JSON.stringify(a));
    expect(JSON.stringify(a)).not.toContain("influencer");
  });

  it("refuses recipient details when the server has no encryption key", async () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "");
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", "");
    await expect(createTask(db, maya, foc())).rejects.toThrow("no encryption key");
  });
});

describe("reading tasks", () => {
  it("openclaw.view sees cards; only the detail has the recipient; other stores are not found", async () => {
    const t = await createTask(db, maya, foc());
    const list = await listTasks(db, maya);
    const card = list.find((x) => x.id === t.taskId)!;
    expect(card).toMatchObject({ code: t.code, stage: "new", boardStage: "new", hasRecipient: true, documentCount: 0 });
    expect(card).not.toHaveProperty("recipient");
    noPii(JSON.stringify(list));
    const cs = await actorFor(db, "cs@demo.local"); // openclaw.view, no send
    expect((await getTask(db, cs, t.taskId))?.recipient).toEqual(RECIPIENT);
    expect((await getTask(db, cs, t.taskId, { withRecipient: false }))?.recipient).toBeNull();
    expect(await getTask(db, await actorFor(db, "cs.ksa@demo.local"), t.taskId)).toBeNull();
    await expect(getTask(db, await actorFor(db, "dispatch@demo.local"), t.taskId)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listTasks(db, await actorFor(db, "dispatch@demo.local"))).rejects.toBeInstanceOf(ForbiddenError);
    expect(await getTask(db, maya, "not-a-uuid")).toBeNull();
  });
});

describe("pushing to ALEX", () => {
  it("sends one guarded POST whose message has the task, SKUs, instruction and URLs but NO personal data", async () => {
    configure();
    const t = await createTask(db, maya, foc());
    const before = await row(t.taskId);
    const f = fakeFetch(ok);
    const r = await pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: f.impl, now: new Date(Date.now() + 1000) });
    expect(r).toMatchObject({ stage: "sent_to_alex", notifyStatus: "sent", message: `Sent ${t.code} to ALEX.` });
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0];
    expect(url).toBe(HOOK_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "manual", cache: "no-store" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["idempotency-key"]).toBe(`bbd-task-${t.taskId}`);
    const body = JSON.parse(String(init.body));
    expect(Object.keys(body).sort()).toEqual(["deliver", "idempotencyKey", "message", "name", "timeoutSeconds", "wakeMode"]);
    expect(body).toMatchObject({ name: "BB Dispatch: task", idempotencyKey: `bbd-task-${t.taskId}`, wakeMode: "now" });
    const msg: string = body.message;
    expect(msg).toContain(`task ${t.code} (${t.taskId})`);
    expect(msg).toContain("Title: FOC sterilizer for influencer");
    expect(msg).toContain("- BRZ0103 ×1");
    expect(msg).toContain("- BRZ0190 ×2");
    expect(msg).toContain("Create an SMSA AWB.\nShip from the Dubai warehouse.");
    expect(msg).toContain(`GET ${BASE}/api/agent/v1/tasks/${t.taskId}`);
    expect(msg).toContain(`POST ${BASE}/api/agent/v1/tasks/${t.taskId}/result`);
    expect(msg).toContain(`POST ${BASE}/api/agent/v1/tasks/${t.taskId}/documents`);
    expect(msg).toContain("Created by Maya.");
    expect(msg).not.toContain("Operations Specialist");
    noPii(String(init.body));
    expect(String(init.body)).not.toContain("Dubai\n"); // no city line
    expect(String(init.body)).not.toContain(TOKEN);
    const after = await row(t.taskId);
    expect(after).toMatchObject({ stage: "sent_to_alex", notifyStatus: "sent", notifyAttempts: 1, openclawRunId: "run-7" });
    expect(after.stageChangedAt.getTime()).toBeGreaterThan(before.stageChangedAt.getTime());
    await expect(pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: f.impl })).rejects.toThrow("already sent");
    expect(f.calls).toHaveLength(1);
    // Audits: push + notify, without personal data or the token.
    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.entityId, t.taskId));
    expect(audits.map((a) => a.action).sort()).toEqual(["ops_task_create", "ops_task_notify", "ops_task_push"]);
    noPii(JSON.stringify(audits));
    expect(JSON.stringify(audits)).not.toContain(TOKEN);
  });

  it("the message builder stays under 8,000 characters and never includes the recipient even if given", () => {
    const msg = buildTaskMessage({ id: crypto.randomUUID(), seq: 9, storeId: "ksa", kind: "foc_awb", title: "T", instruction: "z".repeat(5000), lines: [{ sku: "A1", qty: 1 }], carrierHint: "geohaul", createdByName: "Maya (Operations Specialist)", createdAt: new Date(), ...({ recipient: RECIPIENT } as object) }, BASE);
    expect(msg.length).toBeLessThanOrEqual(8000);
    expect(msg).toContain("Store: KSA");
    expect(msg).toContain("Carrier: GeoHaul");
    noPii(msg);
  });

  it("without a hook the card still moves to Sent to ALEX (ALEX collects it); demo saves only", async () => {
    const t = await createTask(db, maya, foc());
    const f = fakeFetch(ok);
    const r = await pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: f.impl });
    expect(r).toMatchObject({ stage: "sent_to_alex", notifyStatus: "not_configured" });
    expect(f.calls).toHaveLength(0);
    await expect(pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: f.impl })).rejects.toThrow("not connected");
    vi.stubEnv("DEMO_MODE", "true");
    vi.stubEnv("OPENCLAW_HOOK_URL", HOOK_URL);
    vi.stubEnv("OPENCLAW_HOOK_TOKEN", TOKEN);
    const d = await createTask(db, maya, foc({ push: true }), { fetchImpl: f.impl });
    expect(d.notifyStatus).toBe("demo");
    expect(f.calls).toHaveLength(0);
  });

  it("a temporary failure is retried by the worker with the same key; a permanent one is not", async () => {
    configure();
    const t = await createTask(db, maya, foc());
    const bad = fakeFetch(() => new Response("upstream says: Huda", { status: 503 }));
    const r = await pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: bad.impl });
    expect(r.notifyStatus).toBe("failed");
    expect(r.message).toContain("Retry sending");
    expect((await row(t.taskId)).notifyError).toBe("ALEX is busy or unavailable – try again shortly");
    const later = new Date(Date.now() + 6 * 60_000);
    const good = fakeFetch(ok);
    expect(await retryFailedTaskNotifies(db, later, good.impl)).toBeGreaterThanOrEqual(1);
    const call = good.calls.find((c) => JSON.parse(String(c.init.body)).idempotencyKey === `bbd-task-${t.taskId}`);
    expect(call).toBeTruthy();
    expect((await row(t.taskId)).notifyStatus).toBe("sent");

    const t2 = await createTask(db, maya, foc());
    await pushTask(db, maya, { taskId: t2.taskId }, { fetchImpl: fakeFetch(() => new Response("", { status: 401 })).impl });
    const again = fakeFetch(ok);
    await retryFailedTaskNotifies(db, new Date(Date.now() + 12 * 60_000), again.impl);
    expect(again.calls.some((c) => JSON.parse(String(c.init.body)).idempotencyKey === `bbd-task-${t2.taskId}`)).toBe(false);
    // The team can still press Retry sending.
    const manual = fakeFetch(ok);
    expect((await pushTask(db, maya, { taskId: t2.taskId }, { fetchImpl: manual.impl })).notifyStatus).toBe("sent");
  });
});

describe("ALEX reports the result", () => {
  async function pushed(extra: Partial<CreateTaskInput> = {}) {
    const t = await createTask(db, maya, foc(extra));
    await pushTask(db, maya, { taskId: t.taskId });
    return t;
  }
  const report = (taskId: string, body: unknown, now?: Date) => recordTaskResult(db, alexUser, tokenId, { taskId, body }, now);

  it("acknowledged, then processed with an AWB: AWB created, tracked on the store's SMSA account; repeats are idempotent", async () => {
    const t = await pushed();
    expect((await report(t.taskId, { status: "acknowledged" })).task.status).toBe("acknowledged");
    expect((await row(t.taskId)).stage).toBe("sent_to_alex");
    const out = await report(t.taskId, { status: "processed", awb: "2909100001", note: "Booked with SMSA" });
    expect(out.task).toMatchObject({ stage: "awb_created", status: "processed", awb: "2909100001", carrierAccountId: "smsa-uae", note: "Booked with SMSA" });
    expect(out.tracking).toEqual({ tracked: true, carrierAccountId: "smsa-uae", reason: null });
    const r = await row(t.taskId);
    const [p] = await db.select().from(s.parcels).where(eq(s.parcels.id, r.parcelId!));
    expect(p).toMatchObject({ awb: "2909100001", carrierAccountId: "smsa-uae", carrier: "smsa", orderId: null, storeId: "me", pieceId: "" });
    const again = await report(t.taskId, { status: "processed", awb: "2909100001", note: "Booked with SMSA" });
    expect(again.task.stage).toBe("awb_created");
    await expect(report(t.taskId, { status: "processed", awb: "2909100002" })).rejects.toMatchObject({ status: 409 });
    await expect(report(t.taskId, { status: "failed" })).rejects.toMatchObject({ status: 409 });
    const audits = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "openclaw_task_result"), eq(s.auditLog.entityId, t.taskId)));
    expect(audits).toHaveLength(2);
    expect(audits.every((a) => a.actorLabel === "ALEX (OpenClaw)")).toBe(true);
    noPii(JSON.stringify(audits));

    // The card follows its parcel on the board; reconcile raises no "orphan parcel" case for it.
    await db.update(s.parcels).set({ physicalState: "in_transit", handoverAt: new Date() }).where(eq(s.parcels.id, p.id));
    expect((await getTask(db, maya, t.taskId))?.boardStage).toBe("in_transit");
    const board = await loadKanban(db, maya);
    const col = board.columns.find((c) => c.stage === "in_transit")!;
    expect(col.cards.some((c) => c.type === "task" && c.id === t.taskId)).toBe(true);
    await reconcile(db, { force: true });
    const cases = await db.select().from(s.reviewCases).where(and(eq(s.reviewCases.parcelId, p.id), eq(s.reviewCases.type, "orphan_parcel")));
    expect(cases).toHaveLength(0);
  });

  it("KSA: SMSA by default, GeoHaul when stated; a carrier that does not ship for the store saves the AWB untracked", async () => {
    const k1 = await pushed({ storeId: "ksa" });
    expect((await report(k1.taskId, { status: "processed", awb: "2909200001" })).tracking?.carrierAccountId).toBe("smsa-ksa");
    const k2 = await pushed({ storeId: "ksa" });
    // GeoHaul has no tracking connection here: the AWB is kept on the card, on GeoHaul's account, untracked.
    const g = await report(k2.taskId, { status: "processed", awb: "GH-77001", carrier: "geohaul" });
    expect(g.tracking).toMatchObject({ tracked: false, carrierAccountId: "geohaul-ksa", reason: expect.stringContaining("not tracked here") });
    expect(g.task).toMatchObject({ stage: "awb_created", awb: "GH-77001", carrierAccountId: "geohaul-ksa" });
    expect((await row(k2.taskId)).parcelId).toBeNull();
    expect(await db.select().from(s.parcels).where(eq(s.parcels.awb, "GH-77001"))).toEqual([]);
    const k3 = await pushed({ storeId: "ksa", carrierHint: "geohaul" });
    expect((await report(k3.taskId, { status: "processed", awb: "GH-77002" })).tracking?.carrierAccountId).toBe("geohaul-ksa");
    // An untracked AWB card is not stuck after 48 h (it cannot move on its own); once the parcel
    // should have been delivered it asks the team to mark it done.
    const placed = (h: number) => placeTask({ stage: "awb_created", stageChangedAt: new Date(ANCHOR.getTime() - h * 3_600_000), parcel: null }, ANCHOR)!;
    expect(placed(100)).toMatchObject({ stage: "awb_created", stuck: false, stuckReason: null });
    expect(placed(UNTRACKED_TASK_STUCK_HOURS + 1)).toMatchObject({ stuck: true, stuckReason: expect.stringContaining("mark done once delivered") });
    // A tracked AWB keeps the normal 48 h rule.
    const tracked = placeTask({ stage: "awb_created", stageChangedAt: new Date(ANCHOR.getTime() - 49 * 3_600_000), parcel: { physicalState: "booked", handoverAt: null, deliveredAt: null, exceptionOpen: false } }, ANCHOR)!;
    expect(tracked.stuck).toBe(true);
    const m = await pushed();
    const out = await report(m.taskId, { status: "processed", awb: "GH-77003", carrier: "geohaul" });
    expect(out.task).toMatchObject({ stage: "awb_created", awb: "GH-77003", carrierAccountId: null });
    expect(out.tracking).toMatchObject({ tracked: false, reason: expect.stringContaining("GeoHaul does not ship for this store") });
    expect((await row(m.taskId)).parcelId).toBeNull();
  });

  it("failed → Exception; the team sends it again with a new key; processed without an AWB closes it", async () => {
    configure();
    const t = await createTask(db, maya, foc({ kind: "other", recipient: null }));
    await pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: fakeFetch(ok).impl });
    const failed = await report(t.taskId, { status: "failed", note: "Out of\nstock" }, new Date(Date.now() + 1000));
    expect(failed.task).toMatchObject({ stage: "exception", status: "failed", note: "Out of stock" });
    await expect(report(t.taskId, { status: "acknowledged" })).rejects.toMatchObject({ status: 409 });
    const r1 = await row(t.taskId);
    expect(taskIdempotencyKey(r1)).not.toBe(`bbd-task-${t.taskId}`);
    const f = fakeFetch(ok);
    expect((await pushTask(db, maya, { taskId: t.taskId }, { fetchImpl: f.impl })).stage).toBe("sent_to_alex");
    expect(JSON.parse(String(f.calls[0].init.body)).idempotencyKey).toBe(taskIdempotencyKey(r1));
    const done = await report(t.taskId, { status: "processed", note: "Done" });
    expect(done.task.stage).toBe("done");
    expect((await row(t.taskId)).closedAt).not.toBeNull();
  });

  it("rejects bad bodies, unknown or unsent tasks and other stores", async () => {
    const t = await pushed();
    await expect(report(t.taskId, { status: "processed", extra: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(report(t.taskId, { status: "processed", awb: "12; DROP" })).rejects.toMatchObject({ status: 400 });
    await expect(report(t.taskId, { status: "failed", awb: "2909300001" })).rejects.toMatchObject({ status: 400 });
    await expect(report(t.taskId, { status: "failed", note: "n".repeat(281) })).rejects.toMatchObject({ status: 400 });
    await expect(report("nope", { status: "failed" })).rejects.toMatchObject({ status: 400 });
    await expect(report(crypto.randomUUID(), { status: "failed" })).rejects.toMatchObject({ status: 404 });
    const unsent = await createTask(db, maya, foc());
    await expect(report(unsent.taskId, { status: "acknowledged" })).rejects.toMatchObject({ status: 404 });
    await expect(recordTaskResult(db, { ...alexUser, storeIds: ["ksa"] }, tokenId, { taskId: t.taskId, body: { status: "failed" } })).rejects.toMatchObject({ status: 403 });
    await expect(recordTaskResult(db, maya, tokenId, { taskId: t.taskId, body: { status: "failed" } })).rejects.toBeInstanceOf(ForbiddenError);
    await cancelTask(db, maya, { taskId: t.taskId, reason: "Not needed" });
    await expect(report(t.taskId, { status: "processed", awb: "2909300002" })).rejects.toMatchObject({ status: 409, message: "The task was cancelled" });
  });
});

describe("cancel, done and the 30-day purge", () => {
  it("cancel needs a reason; done only after sending; closed cards leave the board", async () => {
    const t = await createTask(db, maya, foc());
    await expect(cancelTask(db, maya, { taskId: t.taskId, reason: " " })).rejects.toThrow("Give a reason");
    await expect(markTaskDone(db, maya, { taskId: t.taskId })).rejects.toThrow("cancel it instead");
    await expect(cancelTask(db, await actorFor(db, "cs@demo.local"), { taskId: t.taskId, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cancelTask(db, { ...maya, storeIds: ["ksa"] }, { taskId: t.taskId, reason: "x" })).rejects.toBeInstanceOf(ValidationError);
    expect((await cancelTask(db, maya, { taskId: t.taskId, reason: "Duplicate" })).stage).toBe("cancelled");
    await expect(cancelTask(db, maya, { taskId: t.taskId, reason: "again" })).rejects.toThrow("already closed");
    await expect(pushTask(db, maya, { taskId: t.taskId })).rejects.toThrow("is closed");
    const t2 = await createTask(db, maya, foc({ push: true }));
    expect((await markTaskDone(db, maya, { taskId: t2.taskId })).stage).toBe("done");
    const board = await loadKanban(db, maya);
    const ids = board.columns.flatMap((c) => c.cards.map((x) => x.id));
    expect(ids).not.toContain(t.taskId);
    expect(ids).not.toContain(t2.taskId);
  });

  it("wipes recipient details 30 days after closing (not before), and of delivered parcels after 30 days", async () => {
    const now = new Date();
    const oldClosed = await createTask(db, maya, foc());
    await cancelTask(db, maya, { taskId: oldClosed.taskId, reason: "Not needed" });
    await db.update(s.opsTasks).set({ closedAt: new Date(now.getTime() - 31 * 86_400_000) }).where(eq(s.opsTasks.id, oldClosed.taskId));
    const recentClosed = await createTask(db, maya, foc());
    await cancelTask(db, maya, { taskId: recentClosed.taskId, reason: "Not needed" });
    const open = await createTask(db, maya, foc());
    const delivered = await createTask(db, maya, foc({ push: true }));
    await recordTaskResult(db, alexUser, tokenId, { taskId: delivered.taskId, body: { status: "processed", awb: "2909400001" } });
    const pid = (await row(delivered.taskId)).parcelId!;
    await db.update(s.parcels).set({ physicalState: "delivered", deliveredAt: new Date(now.getTime() - 40 * 86_400_000) }).where(eq(s.parcels.id, pid));

    expect(await purgeTaskRecipients(db, now)).toBeGreaterThanOrEqual(2);
    expect(await row(oldClosed.taskId)).toMatchObject({ recipientEnc: null, recipientKeyVersion: null });
    expect((await row(oldClosed.taskId)).piiPurgedAt).not.toBeNull();
    expect((await row(delivered.taskId)).recipientEnc).toBeNull();
    expect((await row(recentClosed.taskId)).recipientEnc).not.toBeNull();
    expect((await row(open.taskId)).recipientEnc).not.toBeNull();
    const d = await getTask(db, maya, oldClosed.taskId);
    expect(d).toMatchObject({ recipient: null, recipientPurged: true, hasRecipient: false });
    // The prune job runs it.
    const { runJob } = await import("@/worker/jobs");
    const out = (await runJob(db, { type: "prune", payload: {} })) as { taskRecipientsPurged: number };
    expect(out.taskRecipientsPurged).toBe(0);
  });

  it("deletes the files ALEX uploaded once the retention period is over, and refuses new ones", async () => {
    const now = new Date();
    const pdf = (x: string) => new TextEncoder().encode(`%PDF-1.4\n% label ${x}\n%%EOF`);
    const up = (x: string) => ({ kind: "awb_label", filename: "label.pdf", contentType: "application/pdf", bytes: pdf(x) });
    const docsOf = async (ownerId: string) => db.select({ id: s.documents.id }).from(s.documents).where(eq(s.documents.ownerId, ownerId));

    const oldDone = await createTask(db, maya, foc({ push: true }));
    expect((await agentUploadTaskDocument(db, alexUser, tokenId, oldDone.taskId, up("old"))).created).toBe(true);
    await markTaskDone(db, maya, { taskId: oldDone.taskId });
    const recentDone = await createTask(db, maya, foc({ push: true }));
    await agentUploadTaskDocument(db, alexUser, tokenId, recentDone.taskId, up("recent"));
    await markTaskDone(db, maya, { taskId: recentDone.taskId });
    // A recently closed task still takes a late label.
    expect((await agentUploadTaskDocument(db, alexUser, tokenId, recentDone.taskId, up("late"))).created).toBe(true);
    await db.update(s.opsTasks).set({ closedAt: new Date(now.getTime() - 31 * 86_400_000) }).where(eq(s.opsTasks.id, oldDone.taskId));

    // An order hand-off item closed 31 days ago, and one still open.
    const [order] = await db.select({ id: s.orders.id, storeId: s.orders.storeId, orderNumber: s.orders.orderNumber }).from(s.orders).limit(1);
    const [req] = await db
      .insert(s.openclawRequests)
      .values({ requestedBy: maya.id, requestedByName: "Maya", storeIds: [order.storeId], itemCount: 1, idempotencyKey: `bbd-process-test-${crypto.randomUUID()}`, notifyStatus: "sent" })
      .returning({ id: s.openclawRequests.id });
    const [oldItem] = await db
      .insert(s.openclawRequestItems)
      .values({ requestId: req.id, orderId: order.id, storeId: order.storeId, orderNumber: order.orderNumber, pendingSummary: "X ×1", status: "processed", updatedAt: new Date(now.getTime() - 31 * 86_400_000) })
      .returning({ id: s.openclawRequestItems.id });
    await saveDocument(db, { ownerType: "request_item", ownerId: oldItem.id, storeId: order.storeId, kind: "awb_label", mime: "application/pdf", bytes: pdf("item") });

    const purged = await purgeExpiredDocuments(db, now);
    expect(purged.task).toBeGreaterThanOrEqual(1);
    expect(purged.requestItem).toBe(1);
    expect(await docsOf(oldDone.taskId)).toEqual([]);
    expect(await docsOf(recentDone.taskId)).toHaveLength(2);
    expect(await docsOf(oldItem.id)).toEqual([]);
    expect((await getTask(db, maya, oldDone.taskId))!.documents).toEqual([]);
    const [log] = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "document_purge"));
    expect(log.newValue).toMatchObject({ requestItem: 1 });
    expect(JSON.stringify(log)).not.toMatch(/label|Huda|Villa/);

    // No new files once the retention period is over.
    await expect(agentUploadTaskDocument(db, alexUser, tokenId, oldDone.taskId, up("again"))).rejects.toMatchObject({ status: 409 });
    await expect(agentUploadItemDocument(db, alexUser, tokenId, { requestId: req.id, orderId: order.id }, up("again"))).rejects.toMatchObject({ status: 409 });
    await purgeTaskRecipients(db, now);
    expect((await row(oldDone.taskId)).piiPurgedAt).not.toBeNull();
    await expect(agentUploadTaskDocument(db, alexUser, tokenId, oldDone.taskId, up("again2"))).rejects.toMatchObject({ status: 409 });
    expect(await docsOf(oldDone.taskId)).toEqual([]);
  });
});
