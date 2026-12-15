/**
 * Role permissions (docs/ROLES_AND_TRACKING.md §A, owner decisions §I). Enforced server-side
 * in every action, query, page loader and the agent API; the UI only hides controls.
 *   Admin / Owner          setup account: users, tokens, credentials, calendars, status
 *                          mappings, component maps, SOP approval, stores (add a store,
 *                          "Connect store" to Shopify); can also send to ALEX
 *   Operations Specialist  runs the day and is the person who creates AWBs through ALEX
 *                          ("Send to ALEX"); can also update AWBs / Shopify tracking
 *   Logistics (dispatch)   updates order AWBs and pushes them to Shopify as tracking (the
 *                          customer is notified by Shopify); confirms the SKUs in each KSA
 *                          AWB (awb.contents); carrier handover, splits. No
 *                          access to ALEX
 *   Warehouse              confirms physical SKU/quantity and allocation (packing, restock)
 *   Customer Service       owns ETA follow-up and refund exceptions
 *   ALEX agent             service account the owner's OpenClaw agent token acts as: reads
 *                          the queue and reports results. Cannot sign in
 */
import type { Role } from "@/db/schema";

export type Permission =
  | "queue.view"
  | "queue.assign"
  | "evidence.packing"
  | "evidence.handover.submit"
  | "evidence.review"
  | "evidence.closure.submit"
  | "hold.place"
  | "hold.confirm"
  | "hold.release"
  | "stock.notice"
  | "restock.decide"
  | "preorder.eta"
  | "preorder.release"
  | "split.record"
  | "split.approve"
  | "case.resolve"
  | "case.assign"
  | "sync.retry"
  | "import.ledger"
  | "import.manifest"
  | "import.orders"
  | "admin.users"
  | "admin.calendars"
  | "admin.mappings"
  | "admin.components"
  | "admin.tokens"
  | "admin.credentials"
  | "sop.approve"
  | "docs.download"
  | "parcel.match"
  // OpenClaw hand-off ("Send to ALEX") and the plain-language team pages
  | "openclaw.view"
  | "openclaw.send"
  | "openclaw.report"
  | "kpi.team"
  | "kpi.people"
  // Save an AWB on an order and push it to Shopify as tracking (customer notified)
  | "tracking.update"
  // Add / edit stores and connect or disconnect their Shopify ("Connect store"): Admin / Owner only
  | "stores.manage"
  // KSA AWB check: confirm which SKUs (and how many) went in each AWB (Logistics, Ops, Admin)
  | "awb.contents";

const ALL: Permission[] = [
  "queue.view", "queue.assign", "evidence.packing", "evidence.handover.submit", "evidence.review", "evidence.closure.submit",
  "hold.place", "hold.confirm", "hold.release", "stock.notice", "restock.decide", "preorder.eta", "preorder.release",
  "split.record", "split.approve", "case.resolve", "case.assign", "sync.retry", "import.ledger", "import.manifest", "import.orders",
  "admin.users", "admin.calendars", "admin.mappings", "admin.components", "admin.tokens", "admin.credentials", "sop.approve", "docs.download", "parcel.match",
  "openclaw.view", "openclaw.send", "openclaw.report", "kpi.team", "kpi.people", "tracking.update", "stores.manage", "awb.contents",
];

/** Admin-only configuration and security rights the Operations Specialist does not get. */
const LEAD_ONLY: Permission[] = ["admin.users", "admin.calendars", "admin.mappings", "admin.components", "admin.tokens", "admin.credentials", "sop.approve", "stores.manage"];
/** Only the ALEX service account reports processing results. */
const AGENT_ONLY: Permission[] = ["openclaw.report"];

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  // Owner decision (§I.2): the Admin / Owner keeps "Send to ALEX".
  admin: ALL.filter((p) => !AGENT_ONLY.includes(p)),
  ops_manager: ALL.filter((p) => !LEAD_ONLY.includes(p) && !AGENT_ONLY.includes(p)),
  warehouse: ["queue.view", "queue.assign", "evidence.packing", "hold.place", "stock.notice", "import.manifest", "import.ledger", "split.record", "case.resolve", "docs.download", "openclaw.view", "kpi.team"],
  // Logistics: no openclaw.* (owner request: no access to ALEX).
  dispatch: ["queue.view", "queue.assign", "evidence.handover.submit", "hold.place", "split.record", "case.resolve", "case.assign", "docs.download", "parcel.match", "import.manifest", "kpi.team", "tracking.update", "awb.contents"],
  customer_service: ["queue.view", "queue.assign", "evidence.closure.submit", "preorder.eta", "hold.place", "case.resolve", "openclaw.view", "kpi.team"],
  openclaw_agent: ["queue.view", "openclaw.report"],
};

export const ROLE_LABEL: Record<Role, string> = {
  admin: "Admin / Owner",
  ops_manager: "Operations Specialist",
  warehouse: "Warehouse",
  dispatch: "Logistics",
  customer_service: "Customer Service",
  openclaw_agent: "ALEX agent (service account)",
};

/** Roles a person can sign in with (openclaw_agent is agent-token only). */
export const SIGN_IN_ROLES: Role[] = ["admin", "ops_manager", "dispatch", "warehouse", "customer_service"];

export function canSignIn(role: Role | string | null | undefined): boolean {
  return SIGN_IN_ROLES.includes(role as Role);
}

export function can(role: Role, p: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(p) ?? false;
}

export class ForbiddenError extends Error {
  constructor(p: string) {
    super(`Not permitted: ${p}`);
    this.name = "ForbiddenError";
  }
}
