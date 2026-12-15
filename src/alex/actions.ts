/**
 * Changes Alex can PROPOSE. A proposal is stored as a pending alex_actions row and shown
 * in the chat as a card; nothing happens until the user who asked clicks Confirm. The
 * change then runs through the same service function the screens use, under that user's
 * role and store scope, and the audit log records it as "<name> via Alex".
 *
 * Every action here edits Dispatch's own records only. None of them books or cancels AWBs,
 * fulfills Shopify orders, changes inventory, refunds, or messages anyone. User and token
 * administration and physical evidence (packing, handover proof) stay human-only.
 */
import { DB_BUSY_MESSAGE, errorText, isDbBusy } from "@/lib/errors";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { can, type Permission } from "@/auth/rbac";
import { requireCan, requireStore, ValidationError, type Actor } from "@/services/actor";
import * as A from "@/services/actions";
import { describeOutcome, retrySource } from "@/services/sync";
import { caseInWindow } from "@/services/queries";
import { inOpsWindow, tooOldMessage } from "@/domain/window";

const uuid = z.string().uuid();
const why = z.string().min(5).max(300);

async function obligationLabel(db: DB, actor: Actor, ids: string[]) {
  const rows = await db
    .select({ id: s.obligations.id, storeId: s.obligations.storeId, sku: s.obligations.componentSku, orderNumber: s.orders.orderNumber, createdAt: s.orders.sourceCreatedAt })
    .from(s.obligations)
    .innerJoin(s.orders, eq(s.orders.id, s.obligations.orderId))
    .where(inArray(s.obligations.id, ids));
  if (rows.length !== new Set(ids).size) throw new ValidationError("One or more items were not found — look them up again with the tools");
  for (const r of rows) requireStore(actor, r.storeId);
  if (rows.some((r) => !inOpsWindow(r.createdAt, new Date()))) throw new ValidationError(tooOldMessage());
  const parts = rows.slice(0, 4).map((r) => `${r.storeId.toUpperCase()} ${r.orderNumber} ${r.sku}`);
  return parts.join(", ") + (rows.length > 4 ? ` and ${rows.length - 4} more` : "");
}

async function userLabel(db: DB, id: string | null) {
  if (!id) return "nobody (unassign)";
  const [u] = await db.select({ name: s.users.name, role: s.users.role, active: s.users.active }).from(s.users).where(eq(s.users.id, id));
  if (!u || !u.active) throw new ValidationError("Assignee not found — use list_team to get user ids");
  const role = u.role.replace("_", " ");
  return u.name.toLowerCase().includes(role) ? u.name : `${u.name} (${role})`;
}

async function caseLabel(db: DB, actor: Actor, id: string) {
  const [c] = await db.select().from(s.reviewCases).where(eq(s.reviewCases.id, id));
  if (!c) throw new ValidationError("Case not found");
  if (c.storeId) requireStore(actor, c.storeId);
  const [inWindow] = await db.select({ id: s.reviewCases.id }).from(s.reviewCases).where(and(eq(s.reviewCases.id, c.id), caseInWindow(new Date())));
  if (!inWindow) throw new ValidationError(tooOldMessage());
  return `case "${c.title.slice(0, 80)}"`;
}

async function holdLabel(db: DB, actor: Actor, id: string) {
  const [h] = await db.select().from(s.holds).where(and(eq(s.holds.id, id), eq(s.holds.active, true)));
  if (!h) throw new ValidationError("Active hold not found");
  requireStore(actor, h.storeId);
  const [o] = h.orderId ? await db.select({ n: s.orders.orderNumber, createdAt: s.orders.sourceCreatedAt }).from(s.orders).where(eq(s.orders.id, h.orderId)) : [];
  if (o && !inOpsWindow(o.createdAt, new Date())) throw new ValidationError(tooOldMessage());
  return `the ${h.reasonCode.replace(/_/g, " ")} hold on ${h.storeId?.toUpperCase() ?? ""} ${o?.n ?? "order"}`;
}

interface ActionDef<P> {
  kind: string;
  title: string;
  description: string;
  permission: Permission;
  schema: z.ZodType<P>;
  /** Validates ids and scope and returns the sentence shown on the confirm card. */
  describe: (db: DB, actor: Actor, p: P) => Promise<string>;
  run: (db: DB, actor: Actor, p: P) => Promise<string>;
}

const def = <P,>(d: ActionDef<P>) => d;

export const ACTIONS = [
  def({
    kind: "assign_items",
    title: "Assign owner",
    description: "Set the owner (and optionally the next action) of one or more queue items. Use itemId values from list_queue/get_order and a user id from list_team (null to unassign).",
    permission: "queue.assign",
    schema: z.object({ itemIds: z.array(uuid).min(1).max(50), ownerUserId: uuid.nullable(), nextAction: z.string().max(200).optional() }),
    describe: async (db, actor, p) => `Assign ${await obligationLabel(db, actor, p.itemIds)} to ${await userLabel(db, p.ownerUserId)}${p.nextAction ? ` — next action: "${p.nextAction}"` : ""}`,
    run: async (db, actor, p) => {
      await A.assignObligations(db, actor, { obligationIds: p.itemIds, ownerUserId: p.ownerUserId, nextAction: p.nextAction });
      return `Assigned ${p.itemIds.length} item(s).`;
    },
  }),
  def({
    kind: "assign_case",
    title: "Assign case",
    description: "Set the owner (and optionally next action) of a review case. caseId from review_cases/get_order; user id from list_team.",
    permission: "case.assign",
    schema: z.object({ caseId: uuid, ownerUserId: uuid.nullable(), nextAction: z.string().max(200).optional() }),
    describe: async (db, actor, p) => `Assign ${await caseLabel(db, actor, p.caseId)} to ${await userLabel(db, p.ownerUserId)}${p.nextAction ? ` — next action: "${p.nextAction}"` : ""}`,
    run: async (db, actor, p) => {
      await A.assignCase(db, actor, { caseId: p.caseId, ownerUserId: p.ownerUserId, nextAction: p.nextAction });
      return "Case assigned.";
    },
  }),
  def({
    kind: "resolve_case",
    title: "Resolve case",
    description: "Resolve (or dismiss) a review case with a written resolution.",
    permission: "case.resolve",
    schema: z.object({ caseId: uuid, resolution: why, dismiss: z.boolean().optional() }),
    describe: async (db, actor, p) => `${p.dismiss ? "Dismiss" : "Resolve"} ${await caseLabel(db, actor, p.caseId)}: "${p.resolution}"`,
    run: async (db, actor, p) => {
      await A.resolveCase(db, actor, p);
      return p.dismiss ? "Case dismissed." : "Case resolved.";
    },
  }),
  def({
    kind: "place_hold",
    title: "Place hold",
    description: "Put an internal dispatch hold on one item (itemId) or a whole order (orderId). This only stops it appearing as ready in Dispatch; it does not touch Shopify.",
    permission: "hold.place",
    schema: z
      .object({ itemId: uuid.optional(), orderId: uuid.optional(), reasonCode: z.enum(["declared_value_correction", "refund_pending", "customer_request", "address", "stop_shipment", "other"]), reason: why })
      .refine((v) => !!v.itemId !== !!v.orderId, "Give exactly one of itemId or orderId"),
    describe: async (db, actor, p) => {
      let target: string;
      if (p.itemId) target = await obligationLabel(db, actor, [p.itemId]);
      else {
        const [o] = await db.select().from(s.orders).where(eq(s.orders.id, p.orderId!));
        if (!o) throw new ValidationError("Order not found");
        requireStore(actor, o.storeId);
        // An order placed before the window is not named on the confirm card at all.
        if (!inOpsWindow(o.sourceCreatedAt, new Date())) throw new ValidationError(tooOldMessage());
        target = `the whole order ${o.storeId.toUpperCase()} ${o.orderNumber}`;
      }
      return `Place a ${p.reasonCode.replace(/_/g, " ")} hold on ${target}: "${p.reason}"`;
    },
    run: async (db, actor, p) => {
      await A.placeHold(db, actor, { obligationId: p.itemId, orderId: p.orderId, reasonCode: p.reasonCode, reason: p.reason });
      return "Hold placed.";
    },
  }),
  def({
    kind: "confirm_hold",
    title: "Confirm hold",
    description: "Lead confirmation of an active hold (holdId from get_order or pending_decisions).",
    permission: "hold.confirm",
    schema: z.object({ holdId: uuid }),
    describe: async (db, actor, p) => `Confirm ${await holdLabel(db, actor, p.holdId)}`,
    run: async (db, actor, p) => {
      await A.confirmHold(db, actor, p);
      return "Hold confirmed.";
    },
  }),
  def({
    kind: "release_hold",
    title: "Release hold",
    description: "Release an active hold with a note.",
    permission: "hold.release",
    schema: z.object({ holdId: uuid, note: why }),
    describe: async (db, actor, p) => `Release ${await holdLabel(db, actor, p.holdId)}: "${p.note}"`,
    run: async (db, actor, p) => {
      await A.releaseHold(db, actor, p);
      return "Hold released.";
    },
  }),
  def({
    kind: "update_preorder_eta",
    title: "Update preorder ETA",
    description: "Change the promised date (YYYY-MM-DD, or null if unknown) of a preorder item, with the reason.",
    permission: "preorder.eta",
    schema: z.object({ itemId: uuid, promisedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), reason: why }),
    describe: async (db, actor, p) => `Set the promised date of ${await obligationLabel(db, actor, [p.itemId])} to ${p.promisedDate ?? "unknown"}: "${p.reason}"`,
    run: async (db, actor, p) => {
      await A.updatePreorderEta(db, actor, { obligationId: p.itemId, currentPromisedDate: p.promisedDate, reason: p.reason });
      return "ETA updated.";
    },
  }),
  def({
    kind: "release_preorder",
    title: "Release preorder",
    description: "Release a preorder item to the dispatch queue (stock has arrived).",
    permission: "preorder.release",
    schema: z.object({ itemId: uuid }),
    describe: async (db, actor, p) => `Release preorder ${await obligationLabel(db, actor, [p.itemId])} to the dispatch queue`,
    run: async (db, actor, p) => {
      await A.releasePreorder(db, actor, { obligationId: p.itemId });
      return "Preorder released.";
    },
  }),
  def({
    kind: "decide_restock",
    title: "Decide restock proposal",
    description: "Approve or reject a washer restock allocation proposal (proposalId from pending_decisions).",
    permission: "restock.decide",
    schema: z.object({ proposalId: uuid, decision: z.enum(["approved", "rejected"]) }),
    describe: async (db, actor, p) => {
      const [r] = await db.select().from(s.restockProposals).where(eq(s.restockProposals.id, p.proposalId));
      if (!r || r.status !== "proposed") throw new ValidationError("Open restock proposal not found");
      return `${p.decision === "approved" ? "Approve" : "Reject"} restock of ${r.qty} unit(s) for ${await obligationLabel(db, actor, [r.obligationId])}`;
    },
    run: async (db, actor, p) => {
      await A.decideRestockProposal(db, actor, p);
      return `Restock proposal ${p.decision}.`;
    },
  }),
  def({
    kind: "review_evidence",
    title: "Review evidence",
    description: "Accept or reject submitted evidence (evidenceId from pending_decisions).",
    permission: "evidence.review",
    schema: z.object({ evidenceId: uuid, decision: z.enum(["accepted", "rejected"]), note: z.string().max(300).optional() }),
    describe: async (db, actor, p) => {
      const [e] = await db.select().from(s.evidence).where(eq(s.evidence.id, p.evidenceId));
      if (!e || e.reviewStatus !== "pending") throw new ValidationError("Pending evidence not found");
      if (e.storeId) requireStore(actor, e.storeId);
      return `${p.decision === "accepted" ? "Accept" : "Reject"} ${e.kind.replace(/_/g, " ")} "${e.summary.slice(0, 80)}"${p.note ? ` — note: "${p.note}"` : ""}`;
    },
    run: async (db, actor, p) => {
      await A.reviewEvidence(db, actor, p);
      return `Evidence ${p.decision}.`;
    },
  }),
  def({
    kind: "decide_sop_experiment",
    title: "Decide SOP trial",
    description: "Approve or reject a proposed SOP experiment (experimentId from pending_decisions).",
    permission: "sop.approve",
    schema: z.object({ experimentId: uuid, decision: z.enum(["approved", "rejected"]) }),
    describe: async (db, _actor, p) => {
      const [e] = await db.select().from(s.sopExperiments).where(eq(s.sopExperiments.id, p.experimentId));
      if (!e || e.status !== "proposed") throw new ValidationError("Proposed experiment not found");
      return `${p.decision === "approved" ? "Approve" : "Reject"} SOP trial "${e.title.slice(0, 100)}"`;
    },
    run: async (db, actor, p) => {
      await A.decideSopExperiment(db, actor, p);
      return `SOP trial ${p.decision}.`;
    },
  }),
  def({
    kind: "retry_source_sync",
    title: "Retry source sync",
    description: "Re-run a read-only sync for one source connection (connectionId from sources_status). Reads data only.",
    permission: "sync.retry",
    schema: z.object({ connectionId: z.string().min(2).max(40) }),
    describe: async (db, _actor, p) => {
      const [c] = await db.select().from(s.sourceConnections).where(eq(s.sourceConnections.id, p.connectionId));
      if (!c) throw new ValidationError("Source not found");
      return `Retry the read-only sync for ${c.label}`;
    },
    run: async (db, actor, p) => {
      return describeOutcome(await retrySource(db, actor, p.connectionId));
    },
  }),
] as const;

export type ActionKind = (typeof ACTIONS)[number]["kind"];

export function actionDef(kind: string) {
  return ACTIONS.find((a) => a.kind === kind) as ActionDef<unknown> | undefined;
}

export function allowedActions(actor: Actor) {
  return ACTIONS.filter((a) => can(actor.role, a.permission));
}

/** Validate and store a proposal. Returns what the model should tell the user. */
export async function proposeAction(db: DB, actor: Actor, conversationId: string, kind: string, params: unknown) {
  const d = actionDef(kind);
  if (!d) return { proposed: false, error: "Unknown action" };
  if (!actor.id) return { proposed: false, error: "No user" };
  if (!can(actor.role, d.permission)) return { proposed: false, error: `The user's role (${actor.role}) cannot ${d.title.toLowerCase()}. Tell them who can.` };
  const parsed = d.schema.safeParse(params);
  if (!parsed.success) return { proposed: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  let summary: string;
  try {
    summary = await d.describe(db, actor, parsed.data);
  } catch (e) {
    return { proposed: false, error: e instanceof Error ? e.message : "Validation failed" };
  }
  const [row] = await db.insert(s.alexActions).values({ conversationId, userId: actor.id, kind, params: parsed.data as Record<string, unknown>, summary }).returning({ id: s.alexActions.id });
  return { proposed: true, actionId: row.id, summary, note: "Shown to the user as a confirm card. It has NOT happened yet: say it is waiting for their confirmation." };
}

export const ACTION_TTL_MS = 30 * 60_000;

/** Run a pending proposal for the user who asked. */
export async function executeAction(db: DB, actor: Actor, actionId: string) {
  // A user who lost Alex (e.g. Logistics) cannot confirm proposals that were pending before.
  requireCan(actor, "alex.use");
  const [row] = await db.select().from(s.alexActions).where(eq(s.alexActions.id, actionId));
  if (!row || row.userId !== actor.id) throw new ValidationError("Proposal not found");
  if (row.status !== "pending") throw new ValidationError(`This proposal is already ${row.status}`);
  if (Date.now() - +row.createdAt > ACTION_TTL_MS) {
    await db.update(s.alexActions).set({ status: "expired", decidedAt: new Date() }).where(eq(s.alexActions.id, row.id));
    throw new ValidationError("This proposal expired (30 minutes). Ask Alex again for fresh data.");
  }
  const d = actionDef(row.kind);
  if (!d) throw new ValidationError("Unknown action");
  // Claim it first so a double click cannot run it twice.
  const claimed = await db.update(s.alexActions).set({ status: "done", decidedAt: new Date() }).where(and(eq(s.alexActions.id, row.id), eq(s.alexActions.status, "pending"))).returning({ id: s.alexActions.id });
  if (!claimed.length) throw new ValidationError("This proposal was already handled");
  const viaAlex: Actor = { ...actor, name: `${actor.name} via Alex` };
  try {
    const parsed = d.schema.parse(row.params);
    const result = await d.run(db, viaAlex, parsed);
    await db.update(s.alexActions).set({ result }).where(eq(s.alexActions.id, row.id));
    await db.insert(s.alexActivity).values({ userId: actor.id, kind: "action", summary: `${d.title}: ${row.summary}`.slice(0, 500), detail: { actionId: row.id, kind: row.kind } });
    return { status: "done" as const, result };
  } catch (e) {
    const msg = isDbBusy(e) ? DB_BUSY_MESSAGE : e instanceof Error ? errorText(e, 300) : "Failed";
    await db.update(s.alexActions).set({ status: "failed", result: msg }).where(eq(s.alexActions.id, row.id));
    return { status: "failed" as const, result: msg };
  }
}

export async function cancelAction(db: DB, actor: Actor, actionId: string) {
  requireCan(actor, "alex.use");
  const r = await db
    .update(s.alexActions)
    .set({ status: "canceled", decidedAt: new Date() })
    .where(and(eq(s.alexActions.id, actionId), eq(s.alexActions.userId, actor.id ?? ""), eq(s.alexActions.status, "pending")))
    .returning({ id: s.alexActions.id });
  return r.length > 0;
}
