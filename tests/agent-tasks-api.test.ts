/**
 * The agent API's task, document and chat endpoints (docs/PIVOT.md "Inbound"): process scope,
 * recipient details only on GET tasks/{id} (audited, without the details), result reports,
 * raw-body uploads with a hard size cap, chat pending / reply, and the removed brief endpoint.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import type { DB } from "@/db/client";
import { actorFor, demoDb, order, schema as s } from "./helpers";
import { authenticate, ENDPOINTS, handle, handlePost, postBodySpec, UPLOAD_BODY_MAX, type AgentAuth } from "@/agent/api";
import * as A from "@/services/actions";
import { createTask, pushTask } from "@/services/ops-tasks";
import { sendOrdersToOpenClaw } from "@/services/openclaw";
import { sendChatMessage } from "@/services/openclaw-chat";
import { GET, POST } from "@/app/api/agent/v1/[[...path]]/route";

const RECIPIENT = { name: "Khalid Al Harbi", phone: "+966 55 765 4321", address: "Building 7, King Fahd Road", city: "Riyadh", country: "Saudi Arabia" };
const pdf = (tag: string) => new TextEncoder().encode(`%PDF-1.7\n% ${tag}\n%%EOF`);

let db: DB;
let alexToken: string;
let alex: AgentAuth;
let reader: AgentAuth;
let taskId: string;
let code: string;

beforeAll(async () => {
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  vi.stubEnv("APP_BASE_URL", "https://dispatch.example.test");
  db = await demoDb();
  const lead = await actorFor(db, "lead@demo.local");
  const alexUser = await actorFor(db, "alex.openclaw@demo.local");
  alexToken = (await A.createApiToken(db, lead, { label: "ALEX", userId: alexUser.id!, scopes: ["process"] })).token;
  alex = await authenticate(db, `Bearer ${alexToken}`);
  const priya = await actorFor(db, "dispatch@demo.local");
  reader = await authenticate(db, `Bearer ${(await A.createApiToken(db, lead, { label: "reader", userId: priya.id! })).token}`);
  const maya = await actorFor(db, "ops@demo.local");
  const t = await createTask(db, maya, { storeId: "ksa", kind: "foc_awb", title: "FOC for the Riyadh event", instruction: "Book GeoHaul", lines: [{ sku: "BRZ0103", qty: 2 }], recipient: RECIPIENT, carrierHint: "geohaul" });
  await pushTask(db, maya, { taskId: t.taskId });
  taskId = t.taskId;
  code = t.code;
});

const json = (body: unknown) => ({ contentType: "application/json", contentLength: null, bodyText: JSON.stringify(body) });
const params = (path: string[]) => ({ params: Promise.resolve({ path }) });
const PII = [RECIPIENT.name, RECIPIENT.phone, RECIPIENT.address, "Khalid", "King Fahd"];

describe("index and scopes", () => {
  it("lists the new endpoints, not brief/latest", async () => {
    const root = (await handle(db, alex.actor, [], new URLSearchParams(), alex)) as { endpoints: { path: string }[]; writes: string[] };
    const paths = root.endpoints.map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(["tasks", "tasks/{id}", "tasks/{id}/result", "tasks/{id}/documents", "process-requests/{id}/items/{orderId}/documents", "chat/pending", "chat/{threadId}/messages"]));
    expect(paths).not.toContain("brief/latest");
    expect(ENDPOINTS.length).toBe(paths.length);
    await expect(handle(db, alex.actor, ["brief", "latest"], new URLSearchParams(), alex)).rejects.toMatchObject({ status: 404 });
  });

  it("a read token (Logistics) gets 403 on tasks, chat and every write", async () => {
    for (const p of [["tasks"], ["tasks", taskId], ["chat", "pending"]]) await expect(handle(db, reader.actor, p, new URLSearchParams(), reader), p.join("/")).rejects.toMatchObject({ status: 403 });
    await expect(handlePost(db, reader, ["tasks", taskId, "result"], json({ status: "acknowledged" }))).rejects.toMatchObject({ status: 403 });
    await expect(handlePost(db, reader, ["tasks", taskId, "documents"], { contentType: "application/pdf", contentLength: null, body: pdf("x") })).rejects.toMatchObject({ status: 403 });
    await expect(handlePost(db, reader, ["chat", crypto.randomUUID(), "messages"], json({ text: "hi" }))).rejects.toMatchObject({ status: 403 });
  });
});

describe("tasks", () => {
  it("the list has no recipient; the detail has it and every read is audited without it", async () => {
    const list = (await handle(db, alex.actor, ["tasks"], new URLSearchParams("status=open"), alex)) as { tasks: Record<string, unknown>[]; notice: string };
    const card = list.tasks.find((t) => t.id === taskId)!;
    expect(card).toMatchObject({ code, store: "ksa", carrierHint: "geohaul", stage: "sent_to_alex", lines: [{ sku: "BRZ0103", qty: 2 }], resultUrl: `https://dispatch.example.test/api/agent/v1/tasks/${taskId}/result` });
    expect(card).not.toHaveProperty("recipient");
    for (const p of PII) expect(JSON.stringify(list)).not.toContain(p);
    await expect(handle(db, alex.actor, ["tasks"], new URLSearchParams("status=closed"), alex)).rejects.toMatchObject({ status: 400 });
    expect(((await handle(db, alex.actor, ["tasks"], new URLSearchParams("store=me"), alex)) as { tasks: { id: string }[] }).tasks.some((t) => t.id === taskId)).toBe(false);

    const one = (await handle(db, alex.actor, ["tasks", taskId], new URLSearchParams(), alex)) as { recipient: typeof RECIPIENT; recipientNote: string; notice: string };
    expect(one.recipient).toEqual(RECIPIENT);
    expect(one.recipientNote).toMatch(/Never post them back/);
    const reads = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "openclaw_task_read"), eq(s.auditLog.entityId, taskId)));
    expect(reads).toHaveLength(1);
    expect(reads[0].newValue).toMatchObject({ code, recipient: true, tokenId: alex.tokenId });
    for (const p of PII) expect(JSON.stringify(reads)).not.toContain(p);
    await expect(handle(db, alex.actor, ["tasks", crypto.randomUUID()], new URLSearchParams(), alex)).rejects.toMatchObject({ status: 404 });
    await expect(handle(db, alex.actor, ["tasks", "nope"], new URLSearchParams(), alex)).rejects.toMatchObject({ status: 400 });
    await expect(handle(db, alex.actor, ["tasks", taskId, "extra"], new URLSearchParams(), alex)).rejects.toMatchObject({ status: 404 });
  });

  it("POST tasks/{id}/result: content type, size, strict body; processed moves the card and keeps the GeoHaul AWB (untracked)", async () => {
    const p = ["tasks", taskId, "result"];
    await expect(handlePost(db, alex, p, { contentType: "text/plain", contentLength: null, bodyText: "{}" })).rejects.toMatchObject({ status: 415 });
    await expect(handlePost(db, alex, p, { contentType: "application/json", contentLength: "5000", bodyText: "{}" })).rejects.toMatchObject({ status: 413 });
    await expect(handlePost(db, alex, p, { ...json({}), bodyText: "{bad" })).rejects.toMatchObject({ status: 400 });
    await expect(handlePost(db, alex, p, json({ status: "processed", awb: "GH-1", extra: true }))).rejects.toMatchObject({ status: 400 });
    const out = (await handlePost(db, alex, p, json({ status: "processed", awb: "gh-900100" }))) as { task: { stage: string; awb: string; carrierAccountId: string }; tracking: { tracked: boolean } };
    expect(out.task).toMatchObject({ stage: "awb_created", awb: "GH-900100", carrierAccountId: "geohaul-ksa" });
    // Dispatch has no GeoHaul tracking: the AWB stays on the card, the team marks it done.
    expect(out.tracking.tracked).toBe(false);
    const again = (await handlePost(db, alex, p, json({ status: "processed", awb: "GH-900100" }))) as { task: { stage: string } };
    expect(again.task.stage).toBe("awb_created");
  });
});

describe("documents", () => {
  it("raw uploads for a task: type from the bytes, dedupe, 415 / 413 / 400", async () => {
    const p = ["tasks", taskId, "documents"];
    const q = new URLSearchParams("kind=awb_label&filename=../label.pdf");
    const up = (await handlePost(db, alex, p, { contentType: "application/pdf", contentLength: null, body: pdf("one"), query: q })) as { document: { id: string; filename: string; kind: string }; created: boolean };
    expect(up).toMatchObject({ created: true, document: { filename: "label.pdf", kind: "awb_label" } });
    const rep = (await handlePost(db, alex, p, { contentType: "application/pdf", contentLength: null, body: pdf("one"), query: q })) as { document: { id: string }; created: boolean };
    expect(rep).toMatchObject({ created: false, document: { id: up.document.id } });
    await expect(handlePost(db, alex, p, { contentType: "text/html", contentLength: null, body: pdf("two"), query: q })).rejects.toMatchObject({ status: 415 });
    await expect(handlePost(db, alex, p, { contentType: "image/png", contentLength: null, body: pdf("two"), query: q })).rejects.toMatchObject({ status: 415 });
    await expect(handlePost(db, alex, p, { contentType: "application/pdf", contentLength: String(UPLOAD_BODY_MAX + 1), body: pdf("two"), query: q })).rejects.toMatchObject({ status: 413 });
    await expect(handlePost(db, alex, p, { contentType: "application/pdf", contentLength: null, body: pdf("two"), query: new URLSearchParams("kind=passport") })).rejects.toMatchObject({ status: 400 });
    const detail = (await handle(db, alex.actor, ["tasks", taskId], new URLSearchParams(), alex)) as { documents: { id: string }[] };
    expect(detail.documents.map((d) => d.id)).toEqual([up.document.id]);
  });

  it("uploads for an order hand-off item", async () => {
    const maya = await actorFor(db, "ops@demo.local");
    const o = await order(db, "me", "#1026");
    const rid = (await sendOrdersToOpenClaw(db, maya, { orderIds: [o.id] })).requestId;
    const out = (await handlePost(db, alex, ["process-requests", rid, "items", o.id, "documents"], { contentType: "application/pdf", contentLength: null, body: pdf("item"), query: new URLSearchParams("kind=invoice") })) as { document: { filename: string } };
    expect(out.document.filename).toBe("invoice.pdf");
    await expect(handlePost(db, alex, ["process-requests", rid, "items", crypto.randomUUID(), "documents"], { contentType: "application/pdf", contentLength: null, body: pdf("x") })).rejects.toMatchObject({ status: 404 });
  });
});

describe("chat", () => {
  it("pending threads and replies through the API", async () => {
    const lena = await actorFor(db, "lead@demo.local");
    const sent = await sendChatMessage(db, lena, { text: "Which KSA AWBs are still unscanned?" });
    const pending = (await handle(db, alex.actor, ["chat", "pending"], new URLSearchParams(), alex)) as { threads: { threadId: string; from: string; replyUrl: string }[] };
    const th = pending.threads.find((t) => t.threadId === sent.threadId)!;
    expect(th.from).toBe("Lena");
    expect(th.replyUrl).toBe(`https://dispatch.example.test/api/agent/v1/chat/${sent.threadId}/messages`);
    await expect(handle(db, alex.actor, ["chat"], new URLSearchParams(), alex)).rejects.toMatchObject({ status: 404 });
    const r = (await handlePost(db, alex, ["chat", sent.threadId, "messages"], json({ text: "Two: GH-1 and GH-2." }))) as { created: boolean };
    expect(r.created).toBe(true);
    await expect(handlePost(db, alex, ["chat", sent.threadId, "messages"], json({ message: "x" }))).rejects.toMatchObject({ status: 400 });
  });
});

describe("route", () => {
  it("POST paths and their caps", () => {
    expect(postBodySpec(["tasks", "x", "result"])).toMatchObject({ max: 4096, raw: false, template: "tasks/:id/result" });
    expect(postBodySpec(["tasks", "x", "documents"])).toMatchObject({ max: UPLOAD_BODY_MAX, raw: true });
    expect(postBodySpec(["chat", "x", "messages"])?.raw).toBe(false);
    expect(postBodySpec(["tasks", "x"])).toBeNull();
    expect(postBodySpec(["summary"])).toBeNull();
  });

  it("upload end to end; a body over 4 MB is refused (declared or actual)", async () => {
    const path = ["tasks", taskId, "documents"];
    const url = `http://localhost/api/agent/v1/${path.join("/")}?kind=invoice&filename=inv.pdf`;
    const auth = { authorization: `Bearer ${alexToken}` };
    const res = await POST(new NextRequest(url, { method: "POST", headers: { ...auth, "content-type": "application/pdf" }, body: pdf("route") }), params(path));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).data.document.filename).toBe("inv.pdf");
    const big = new Uint8Array(UPLOAD_BODY_MAX + 10);
    big.set(pdf("big"));
    const tooBig = await POST(new NextRequest(url, { method: "POST", headers: { ...auth, "content-type": "application/pdf" }, body: big }), params(path));
    expect(tooBig.status).toBe(413);
    const declared = await POST(new NextRequest(url, { method: "POST", headers: { ...auth, "content-type": "application/pdf", "content-length": String(UPLOAD_BODY_MAX + 1) }, body: pdf("small") }), params(path));
    expect(declared.status).toBe(413);
    const anon = await POST(new NextRequest(url, { method: "POST", headers: { "content-type": "application/pdf" }, body: pdf("anon") }), params(path));
    expect(anon.status).toBe(401);
    const notPost = await POST(new NextRequest(`http://localhost/api/agent/v1/tasks/${taskId}`, { method: "POST", headers: auth, body: "{}" }), params(["tasks", taskId]));
    expect(notPost.status).toBe(405);
    const get = await GET(new NextRequest(`http://localhost/api/agent/v1/tasks/${taskId}`, { headers: auth }), params(["tasks", taskId]));
    expect(get.status).toBe(200);
    expect((await get.json()).data.recipient).toEqual(RECIPIENT);
  });

  it("result and chat reply end to end through the route", async () => {
    const maya = await actorFor(db, "ops@demo.local");
    const t = await createTask(db, maya, { storeId: "me", kind: "other", title: "Count washers", instruction: "Count and report" });
    await pushTask(db, maya, { taskId: t.taskId });
    const path = ["tasks", t.taskId, "result"];
    const res = await POST(new NextRequest(`http://localhost/api/agent/v1/${path.join("/")}`, { method: "POST", headers: { authorization: `Bearer ${alexToken}`, "content-type": "application/json" }, body: JSON.stringify({ status: "acknowledged" }) }), params(path));
    expect(res.status).toBe(200);
    expect((await res.json()).data.task.status).toBe("acknowledged");
    const big = await POST(new NextRequest(`http://localhost/api/agent/v1/${path.join("/")}`, { method: "POST", headers: { authorization: `Bearer ${alexToken}`, "content-type": "application/json" }, body: JSON.stringify({ status: "failed", note: "q".repeat(5000) }) }), params(path));
    expect(big.status).toBe(413);
  });
});
