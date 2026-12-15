/**
 * Files ALEX uploads (docs/PIVOT.md): type checked by magic bytes, ≤ 4 MB, sha256 dedupe
 * (a repeat returns the same id), ≤ 10 per owner, cleaned filenames, and the signed-in
 * download route (session, openclaw.view + store, attachment, nosniff, no-store).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import type { DB } from "@/db/client";
import { actorFor, demoDb, order, schema as s } from "./helpers";
import { ForbiddenError } from "@/auth/rbac";
import type { Actor } from "@/services/actor";
import { agentUploadItemDocument, agentUploadTaskDocument, cleanFilename, downloadHeaders, getDocumentForDownload, listDocuments, listOrderDocuments, saveDocument, sniffMime } from "@/services/documents";
import { createTask, pushTask } from "@/services/ops-tasks";
import { sendOrdersToOpenClaw } from "@/services/openclaw";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user }));
import { GET as fileGET } from "@/app/api/files/[id]/route";

const PDF = (extra = "") => new TextEncoder().encode(`%PDF-1.4\n% label ${extra}\n%%EOF`);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);

let db: DB;
let maya: Actor;
let alexUser: Actor;
let taskId: string;
let tok: string;

beforeAll(async () => {
  db = await demoDb();
  maya = await actorFor(db, "ops@demo.local");
  alexUser = await actorFor(db, "alex.openclaw@demo.local");
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 3).toString("base64"));
  const t = await createTask(db, maya, { storeId: "me", kind: "other", title: "Print labels", instruction: "Upload the labels here" });
  taskId = t.taskId;
  const { createApiToken } = await import("@/services/actions");
  tok = (await createApiToken(db, await actorFor(db, "lead@demo.local"), { label: "ALEX", userId: alexUser.id!, scopes: ["process"] })).id;
});
afterEach(() => {
  h.user = null;
});

const owner = (id: string) => ({ ownerType: "task" as const, ownerId: id, storeId: "me", kind: "awb_label" as const });

describe("file checks", () => {
  it("detects PDF, PNG and JPEG by their first bytes only", () => {
    expect(sniffMime(PDF())).toBe("application/pdf");
    expect(sniffMime(PNG())).toBe("image/png");
    expect(sniffMime(JPEG())).toBe("image/jpeg");
    expect(sniffMime(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffMime(new TextEncoder().encode("%PD"))).toBeNull();
  });

  it("cleans filenames: no paths, no odd characters, the real type's extension, ≤ 120 characters", () => {
    expect(cleanFilename("../../etc/passwd", "application/pdf")).toBe("passwd.pdf");
    expect(cleanFilename("C:\\temp\\label 2901.PDF", "application/pdf")).toBe("label 2901.pdf");
    expect(cleanFilename('a"b<script>.png', "image/png")).toBe("a_b_script_.png");
    expect(cleanFilename("evil.html", "application/pdf")).toBe("evil.html.pdf");
    expect(cleanFilename("", "image/jpeg", "awb_label")).toBe("awb-label.jpg");
    expect(cleanFilename("\u202Egnp.exe", "image/png")).toBe("gnp.exe.png");
    expect(cleanFilename("x".repeat(300), "application/pdf").length).toBe(120);
  });

  it("download headers: attachment, nosniff, no-store, sandbox", () => {
    const hd = downloadHeaders({ filename: "label 1.pdf", mime: "application/pdf", sizeBytes: 10 });
    expect(hd).toMatchObject({ "content-type": "application/pdf", "x-content-type-options": "nosniff", "cache-control": "no-store", "content-length": "10" });
    expect(hd["content-disposition"]).toBe(`attachment; filename="label 1.pdf"; filename*=UTF-8''label%201.pdf`);
    expect(hd["content-security-policy"]).toContain("sandbox");
  });
});

describe("saving", () => {
  it("type, size and count limits; the same file again is the same document", async () => {
    const id = crypto.randomUUID();
    await expect(saveDocument(db, { ...owner(id), mime: "text/html", bytes: PDF() })).rejects.toMatchObject({ status: 415 });
    await expect(saveDocument(db, { ...owner(id), mime: "image/png", bytes: PDF() })).rejects.toMatchObject({ status: 415, message: expect.stringContaining("is a PDF") });
    await expect(saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: new TextEncoder().encode("not a pdf") })).rejects.toMatchObject({ status: 415 });
    await expect(saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: new Uint8Array(0) })).rejects.toMatchObject({ status: 400 });
    const big = new Uint8Array(s.DOCUMENT_MAX_BYTES + 1);
    big.set(PDF());
    await expect(saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: big })).rejects.toMatchObject({ status: 413 });
    await expect(saveDocument(db, { ...owner(id), kind: "selfie" as never, mime: "application/pdf", bytes: PDF() })).rejects.toMatchObject({ status: 400 });

    const a = await saveDocument(db, { ...owner(id), mime: "application/pdf; charset=binary", filename: "label.pdf", bytes: PDF("a") });
    expect(a.created).toBe(true);
    expect(a.document).toMatchObject({ filename: "label.pdf", mime: "application/pdf", url: `/api/files/${a.document.id}` });
    const again = await saveDocument(db, { ...owner(id), mime: "application/pdf", filename: "other-name.pdf", bytes: PDF("a") });
    expect(again).toMatchObject({ created: false, document: { id: a.document.id } });
    expect(await saveDocument(db, { ...owner(id), mime: "image/jpg", bytes: JPEG() })).toMatchObject({ created: true, document: { mime: "image/jpeg" } });
    for (let i = 0; i < 8; i++) await saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: PDF(`n${i}`) });
    await expect(saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: PDF("eleventh") })).rejects.toMatchObject({ status: 409 });
    // A repeat of an existing file still answers (the limit is about new files).
    expect((await saveDocument(db, { ...owner(id), mime: "application/pdf", bytes: PDF("a") })).created).toBe(false);
  });
});

describe("agent uploads and signed-in downloads", () => {
  it("task uploads need a task sent to ALEX, in the token's stores; audited without the filename", async () => {
    await expect(agentUploadTaskDocument(db, alexUser, tok, taskId, { kind: "awb_label", filename: "x.pdf", contentType: "application/pdf", bytes: PDF() })).rejects.toMatchObject({ status: 404 });
    await pushTask(db, maya, { taskId });
    await expect(agentUploadTaskDocument(db, { ...alexUser, storeIds: ["ksa"] }, tok, taskId, { kind: "awb_label", filename: "x.pdf", contentType: "application/pdf", bytes: PDF() })).rejects.toMatchObject({ status: 403 });
    await expect(agentUploadTaskDocument(db, maya, tok, taskId, { kind: "awb_label", filename: "x.pdf", contentType: "application/pdf", bytes: PDF() })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(agentUploadTaskDocument(db, alexUser, tok, taskId, { kind: "photo", filename: "x.pdf", contentType: "application/pdf", bytes: PDF() })).rejects.toMatchObject({ status: 400 });
    const up = await agentUploadTaskDocument(db, alexUser, tok, taskId, { kind: "awb_label", filename: "label Huda Villa 12.pdf", contentType: "application/pdf", bytes: PDF("task") });
    expect(up.created).toBe(true);
    const [a] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "openclaw_document"), eq(s.auditLog.entityId, taskId)));
    expect(a.newValue).toMatchObject({ documentId: up.document.id, ownerType: "task", kind: "awb_label", mime: "application/pdf" });
    expect(JSON.stringify(a)).not.toContain("Huda");
    const docs = await listDocuments(db, maya, { ownerType: "task", ownerId: taskId });
    expect(docs.map((d) => d.id)).toEqual([up.document.id]);
    await expect(listDocuments(db, await actorFor(db, "dispatch@demo.local"), { ownerType: "task", ownerId: taskId })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await listDocuments(db, await actorFor(db, "cs.ksa@demo.local"), { ownerType: "task", ownerId: taskId })).toEqual([]);
  });

  it("order hand-off items take files too, shown on the order", async () => {
    const o = await order(db, "me", "#1026");
    const rid = (await sendOrdersToOpenClaw(db, maya, { orderIds: [o.id] })).requestId;
    await expect(agentUploadItemDocument(db, alexUser, tok, { requestId: rid, orderId: crypto.randomUUID() }, { kind: "invoice", filename: null, contentType: "image/png", bytes: PNG() })).rejects.toMatchObject({ status: 404 });
    const up = await agentUploadItemDocument(db, alexUser, tok, { requestId: rid, orderId: o.id }, { kind: "invoice", filename: null, contentType: "image/png", bytes: PNG() });
    expect(up.document).toMatchObject({ ownerType: "request_item", storeId: "me", filename: "invoice.png" });
    expect((await listOrderDocuments(db, maya, o.id)).map((d) => d.id)).toEqual([up.document.id]);
  });

  it("GET /api/files/{id}: session, openclaw.view and store; attachment with safe headers", async () => {
    const [doc] = await db.select().from(s.documents).where(and(eq(s.documents.ownerType, "task"), eq(s.documents.ownerId, taskId)));
    const req = () => new NextRequest(`http://localhost/api/files/${doc.id}`);
    const p = (id: string) => ({ params: Promise.resolve({ id }) });
    expect((await fileGET(req(), p(doc.id))).status).toBe(401);
    h.user = { id: maya.id!, email: "ops@demo.local", name: maya.name, role: "ops_manager", storeIds: ["me", "ksa"] };
    const res = await fileGET(req(), p(doc.id));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="label Huda Villa 12.pdf"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(doc.content);
    h.user = { id: "x", email: "cs.ksa@demo.local", name: "Noura", role: "customer_service", storeIds: ["ksa"] };
    expect((await fileGET(req(), p(doc.id))).status).toBe(404);
    h.user = { id: "x", email: "dispatch@demo.local", name: "Priya", role: "dispatch", storeIds: ["me", "ksa"] };
    expect((await fileGET(req(), p(doc.id))).status).toBe(403);
    h.user = { id: maya.id!, email: "ops@demo.local", name: maya.name, role: "ops_manager", storeIds: ["me", "ksa"] };
    expect((await fileGET(req(), p("not-a-uuid"))).status).toBe(404);
    expect((await fileGET(req(), p(crypto.randomUUID()))).status).toBe(404);
    expect(await getDocumentForDownload(db, maya, doc.id)).toMatchObject({ mime: "application/pdf" });
    const downloads = await db.select().from(s.auditLog).where(and(eq(s.auditLog.action, "document_download"), eq(s.auditLog.entityId, doc.id)));
    expect(downloads.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(downloads)).not.toContain("Huda");
  });
});
