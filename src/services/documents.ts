/**
 * Files ALEX uploads for a task card or an order hand-off item (AWB labels, invoices), stored
 * in Postgres (`documents`, bytea) — docs/PIVOT.md "Data" and "Inbound".
 *
 * Rules:
 *  - only PDF, PNG and JPEG, checked by their first bytes (the declared Content-Type must
 *    match what the bytes are), at most 4 MB, at most 10 files per owner;
 *  - the same file again for the same owner (same sha256) is the same document: the upload
 *    returns the existing id (a repeat is safe);
 *  - the filename is cleaned (no paths, no control characters, ≤ 120 characters) and given the
 *    extension of its real type;
 *  - downloads need openclaw.view and the document's store; they are served as attachments
 *    (src/app/api/files/[id]/route.ts), never inline.
 * File content and filenames are never logged or audited (labels carry recipient details).
 * They are deleted 30 days after their task or hand-off item closes (purgeExpiredDocuments in
 * ops-tasks.ts, prune job), and no upload is accepted once that period is over.
 */
import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { audit } from "./audit";
import { requireCan, type Actor } from "./actor";
import { cleanText, isUuid, OpenClawApiError } from "./openclaw";
import { itemRetentionOver, taskRetentionOver } from "@/domain/retention";

export const DOCUMENT_KINDS: s.DocumentKind[] = ["awb_label", "invoice", "other"];
export const DOCUMENT_MIMES: s.DocumentMime[] = ["application/pdf", "image/png", "image/jpeg"];
export const DOCUMENT_KIND_LABEL: Record<s.DocumentKind, string> = { awb_label: "AWB label", invoice: "Invoice", other: "Document" };
const EXT: Record<s.DocumentMime, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };

export interface DocumentMeta {
  id: string;
  ownerType: s.DocumentOwnerType;
  ownerId: string;
  storeId: string;
  kind: s.DocumentKind;
  filename: string;
  mime: s.DocumentMime;
  sizeBytes: number;
  createdAt: Date;
  /** Same-origin download link for signed-in users. */
  url: string;
}

/** The real type of a file from its first bytes, or null when it is not PDF / PNG / JPEG. */
export function sniffMime(bytes: Uint8Array): s.DocumentMime | null {
  const b = bytes;
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "application/pdf"; // %PDF-
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  return null;
}

/** Normalises a Content-Type header to one of the allowed types (parameters ignored), or null. */
export function parseDocumentMime(contentType: string | null | undefined): s.DocumentMime | null {
  const v = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (v === "image/jpg") return "image/jpeg";
  return (DOCUMENT_MIMES as string[]).includes(v) ? (v as s.DocumentMime) : null;
}

/**
 * A safe filename: the last path segment only, letters / digits / space / . _ - ( ) kept,
 * ≤ 120 characters, ending in the extension of the file's real type.
 */
export function cleanFilename(raw: string | null | undefined, mime: s.DocumentMime, kind: s.DocumentKind = "other"): string {
  const ext = EXT[mime];
  let name = cleanText(String(raw ?? "").split(/[\\/]/).pop() ?? "")
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9 ._()-]+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^[.\s_-]+/, "")
    .trim();
  name = name.replace(/\.(pdf|png|jpe?g)$/i, "").replace(/[.\s]+$/, "");
  if (!name) name = kind === "awb_label" ? "awb-label" : kind === "invoice" ? "invoice" : "document";
  return `${name.slice(0, 120 - ext.length - 1)}.${ext}`;
}

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const metaCols = {
  id: s.documents.id,
  ownerType: s.documents.ownerType,
  ownerId: s.documents.ownerId,
  storeId: s.documents.storeId,
  kind: s.documents.kind,
  filename: s.documents.filename,
  mime: s.documents.mime,
  sizeBytes: s.documents.sizeBytes,
  createdAt: s.documents.createdAt,
};
type MetaRow = Omit<DocumentMeta, "url">;
const withUrl = (r: MetaRow): DocumentMeta => ({ ...r, url: `/api/files/${r.id}` });

export interface SaveDocumentInput {
  ownerType: s.DocumentOwnerType;
  ownerId: string;
  storeId: string;
  kind: s.DocumentKind;
  filename?: string | null;
  /** The declared type (Content-Type). Must match the bytes. */
  mime: string | null;
  bytes: Uint8Array;
  uploadedByTokenId?: string | null;
}

export interface SaveDocumentResult {
  document: DocumentMeta;
  /** false: the same file was already saved for this owner (a repeat). */
  created: boolean;
}

/**
 * Validates and stores one file. Errors are OpenClawApiError with the HTTP status the agent API
 * returns (400 bad input, 409 too many files, 413 too large, 415 wrong type). The caller checks
 * the owner, its store and who is uploading.
 */
export async function saveDocument(db: Executor, input: SaveDocumentInput): Promise<SaveDocumentResult> {
  if (!DOCUMENT_KINDS.includes(input.kind)) throw new OpenClawApiError(400, `kind must be one of ${DOCUMENT_KINDS.join(", ")}`);
  const declared = parseDocumentMime(input.mime);
  if (!declared) throw new OpenClawApiError(415, "Content-Type must be application/pdf, image/png or image/jpeg");
  const bytes = input.bytes;
  if (!bytes.byteLength) throw new OpenClawApiError(400, "The file is empty");
  if (bytes.byteLength > s.DOCUMENT_MAX_BYTES) throw new OpenClawApiError(413, `The file must be at most ${s.DOCUMENT_MAX_BYTES / 1024 / 1024} MB`);
  const real = sniffMime(bytes);
  if (!real) throw new OpenClawApiError(415, "The file is not a PDF, PNG or JPEG");
  if (real !== declared) throw new OpenClawApiError(415, `The file is a ${EXT[real].toUpperCase()}, but Content-Type says ${declared}`);
  const sha256 = sha256Hex(bytes);
  const owner = and(eq(s.documents.ownerType, input.ownerType), eq(s.documents.ownerId, input.ownerId));
  const [existing] = await db.select(metaCols).from(s.documents).where(and(owner, eq(s.documents.sha256, sha256)));
  if (existing) return { document: withUrl(existing), created: false };
  const [{ n }] = await db.select({ n: count() }).from(s.documents).where(owner);
  if (Number(n) >= s.DOCUMENT_MAX_PER_OWNER) throw new OpenClawApiError(409, `At most ${s.DOCUMENT_MAX_PER_OWNER} files can be attached here`);
  const [row] = await db
    .insert(s.documents)
    .values({
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      storeId: input.storeId,
      kind: input.kind,
      filename: cleanFilename(input.filename, real, input.kind),
      mime: real,
      sizeBytes: bytes.byteLength,
      sha256,
      content: bytes,
      uploadedByTokenId: input.uploadedByTokenId ?? null,
    })
    .onConflictDoNothing()
    .returning(metaCols);
  if (!row) {
    // The same file arrived at the same moment: return the one that was saved.
    const [again] = await db.select(metaCols).from(s.documents).where(and(owner, eq(s.documents.sha256, sha256)));
    if (again) return { document: withUrl(again), created: false };
    throw new OpenClawApiError(409, "The file could not be saved – try again");
  }
  // Two different files at the same moment can pass the count check together: undo the extra one.
  const [{ after }] = await db.select({ after: count() }).from(s.documents).where(owner);
  if (Number(after) > s.DOCUMENT_MAX_PER_OWNER) {
    await db.delete(s.documents).where(eq(s.documents.id, row.id));
    throw new OpenClawApiError(409, `At most ${s.DOCUMENT_MAX_PER_OWNER} files can be attached here`);
  }
  return { document: withUrl(row), created: true };
}

/** File list (no content) of one owner, oldest first. No permission check: callers check. */
export async function documentsOf(db: Executor, ownerType: s.DocumentOwnerType, ownerIds: string[]): Promise<DocumentMeta[]> {
  if (!ownerIds.length) return [];
  const rows = await db
    .select(metaCols)
    .from(s.documents)
    .where(and(eq(s.documents.ownerType, ownerType), inArray(s.documents.ownerId, ownerIds)))
    .orderBy(asc(s.documents.createdAt));
  return rows.map(withUrl);
}

/** Files of a task card or hand-off item the actor may see (openclaw.view and the store). */
export async function listDocuments(db: DB, actor: Actor, owner: { ownerType: s.DocumentOwnerType; ownerId: string }): Promise<DocumentMeta[]> {
  requireCan(actor, "openclaw.view");
  if (!isUuid(owner.ownerId)) return [];
  const docs = await documentsOf(db, owner.ownerType, [owner.ownerId]);
  return docs.filter((d) => actor.storeIds.includes(d.storeId));
}

/** Files ALEX uploaded for an order's hand-off items (newest item first), for the order page. */
export async function listOrderDocuments(db: DB, actor: Actor, orderId: string): Promise<DocumentMeta[]> {
  requireCan(actor, "openclaw.view");
  if (!isUuid(orderId)) return [];
  const items = await db.select({ id: s.openclawRequestItems.id, storeId: s.openclawRequestItems.storeId }).from(s.openclawRequestItems).where(eq(s.openclawRequestItems.orderId, orderId)).orderBy(desc(s.openclawRequestItems.createdAt));
  const visible = items.filter((i) => actor.storeIds.includes(i.storeId));
  return documentsOf(db, "request_item", visible.map((i) => i.id));
}

/**
 * One file for a signed-in download: openclaw.view and the document's store. A file in a store
 * the actor cannot see is answered as not found (null), like a file that does not exist.
 */
export async function getDocumentForDownload(db: DB, actor: Actor, id: string): Promise<{ filename: string; mime: s.DocumentMime; sizeBytes: number; content: Uint8Array } | null> {
  requireCan(actor, "openclaw.view");
  if (!isUuid(id)) return null;
  const [d] = await db.select().from(s.documents).where(eq(s.documents.id, id));
  if (!d || !actor.storeIds.includes(d.storeId)) return null;
  await audit(db, { actorUserId: actor.id, actorLabel: actor.name, action: "document_download", entityType: "document", entityId: d.id, storeId: d.storeId, newValue: { ownerType: d.ownerType, kind: d.kind, mime: d.mime, sizeBytes: d.sizeBytes } });
  return { filename: d.filename, mime: d.mime, sizeBytes: d.sizeBytes, content: d.content };
}

// ---------------------------------------------------------------- agent uploads (ALEX)

export interface AgentUpload {
  kind: string | null;
  filename: string | null;
  contentType: string | null;
  bytes: Uint8Array;
}

function uploadKind(kind: string | null): s.DocumentKind {
  const k = (kind ?? "other").trim() || "other";
  if (!(DOCUMENT_KINDS as string[]).includes(k)) throw new OpenClawApiError(400, `kind must be one of ${DOCUMENT_KINDS.join(", ")}`);
  return k as s.DocumentKind;
}

async function auditUpload(db: DB, actor: Actor, tokenId: string, owner: { ownerType: s.DocumentOwnerType; ownerId: string; storeId: string; entityType: string; entityId: string }, r: SaveDocumentResult) {
  if (!r.created) return; // a repeat changes nothing
  await audit(db, {
    actorUserId: actor.id,
    actorLabel: /\(OpenClaw\)/i.test(actor.name) ? actor.name : `${actor.name} (OpenClaw)`,
    action: "openclaw_document",
    entityType: owner.entityType,
    entityId: owner.entityId,
    storeId: owner.storeId,
    newValue: { documentId: r.document.id, ownerType: owner.ownerType, ownerId: owner.ownerId, kind: r.document.kind, mime: r.document.mime, sizeBytes: r.document.sizeBytes, tokenId },
  });
}

/** POST tasks/{id}/documents. The task must have been sent to ALEX and not be cancelled. */
export async function agentUploadTaskDocument(db: DB, actor: Actor, tokenId: string, taskId: string, up: AgentUpload, now = new Date()): Promise<SaveDocumentResult> {
  requireCan(actor, "openclaw.report");
  if (!isUuid(taskId)) throw new OpenClawApiError(400, "Task id must be a UUID");
  const kind = uploadKind(up.kind);
  const [t] = await db
    .select({ id: s.opsTasks.id, seq: s.opsTasks.seq, storeId: s.opsTasks.storeId, stage: s.opsTasks.stage, closedAt: s.opsTasks.closedAt, createdAt: s.opsTasks.createdAt, piiPurgedAt: s.opsTasks.piiPurgedAt, deliveredAt: s.parcels.deliveredAt })
    .from(s.opsTasks)
    .leftJoin(s.parcels, eq(s.parcels.id, s.opsTasks.parcelId))
    .where(eq(s.opsTasks.id, taskId));
  if (!t || t.stage === "new") throw new OpenClawApiError(404, "Unknown task");
  if (!actor.storeIds.includes(t.storeId)) throw new OpenClawApiError(403, "This task is not in the token's stores");
  if (t.stage === "cancelled") throw new OpenClawApiError(409, "The task was cancelled");
  // Past the retention period the task's personal data is wiped: no new labels either.
  if (taskRetentionOver(t, now)) throw new OpenClawApiError(409, "The task is closed and its retention period is over");
  const r = await saveDocument(db, { ownerType: "task", ownerId: t.id, storeId: t.storeId, kind, filename: up.filename, mime: up.contentType, bytes: up.bytes, uploadedByTokenId: tokenId });
  await auditUpload(db, actor, tokenId, { ownerType: "task", ownerId: t.id, storeId: t.storeId, entityType: "ops_task", entityId: t.id }, r);
  return r;
}

/** POST process-requests/{id}/items/{orderId}/documents (the latest item of that order in the request). */
export async function agentUploadItemDocument(db: DB, actor: Actor, tokenId: string, ref: { requestId: string; orderId: string }, up: AgentUpload, now = new Date()): Promise<SaveDocumentResult> {
  requireCan(actor, "openclaw.report");
  if (!isUuid(ref.requestId) || !isUuid(ref.orderId)) throw new OpenClawApiError(400, "Request id and order id must be UUIDs");
  const kind = uploadKind(up.kind);
  const [item] = await db
    .select({ id: s.openclawRequestItems.id, storeId: s.openclawRequestItems.storeId, status: s.openclawRequestItems.status, updatedAt: s.openclawRequestItems.updatedAt, createdAt: s.openclawRequestItems.createdAt })
    .from(s.openclawRequestItems)
    .where(and(eq(s.openclawRequestItems.requestId, ref.requestId), eq(s.openclawRequestItems.orderId, ref.orderId)))
    .orderBy(desc(s.openclawRequestItems.createdAt))
    .limit(1);
  if (!item) throw new OpenClawApiError(404, "Unknown request item");
  if (!actor.storeIds.includes(item.storeId)) throw new OpenClawApiError(403, "This order is not in the token's stores");
  if (item.status === "cancelled") throw new OpenClawApiError(409, "The item was cancelled");
  if (itemRetentionOver(item, now)) throw new OpenClawApiError(409, "The item is closed and its retention period is over");
  const r = await saveDocument(db, { ownerType: "request_item", ownerId: item.id, storeId: item.storeId, kind, filename: up.filename, mime: up.contentType, bytes: up.bytes, uploadedByTokenId: tokenId });
  await auditUpload(db, actor, tokenId, { ownerType: "request_item", ownerId: item.id, storeId: item.storeId, entityType: "order", entityId: ref.orderId }, r);
  return r;
}

/**
 * Response headers for a download: always an attachment (ASCII fallback name plus the
 * RFC 5987 form), the stored type, no sniffing, no caching, and a sandbox CSP in case a
 * browser opens it anyway.
 */
export function downloadHeaders(doc: { filename: string; mime: s.DocumentMime; sizeBytes: number }): Record<string, string> {
  const ascii = doc.filename.replace(/[^A-Za-z0-9 ._()-]/g, "_").replace(/"/g, "_") || "document";
  return {
    "content-type": doc.mime,
    "content-length": String(doc.sizeBytes),
    "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; sandbox",
  };
}
