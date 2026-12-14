/**
 * Role permissions. Enforced server-side in every action and query; the UI only hides
 * controls for convenience.
 *   Warehouse        confirms physical SKU/quantity and allocation (packing evidence, restock)
 *   Dispatch         owns AWBs and carrier handover checks (handover proof submission, splits)
 *   Customer Service owns ETA follow-up and refund exceptions
 *   Operations Manager  runs the day: everything except users, tokens, credentials,
 *                    calendars, status mappings, component maps and SOP approval; sends
 *                    pending orders to the owner's OpenClaw agent ALEX ("Send to ALEX")
 *   Admin / Lead     roles, calendars, verified closures, SOP changes, evidence review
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
  | "alex.use"
  | "parcel.match"
  // OpenClaw hand-off ("Send to ALEX") and the plain-language team pages
  | "openclaw.view"
  | "openclaw.send"
  | "openclaw.report"
  | "kpi.team"
  | "kpi.people";

const ALL: Permission[] = [
  "queue.view", "queue.assign", "evidence.packing", "evidence.handover.submit", "evidence.review", "evidence.closure.submit",
  "hold.place", "hold.confirm", "hold.release", "stock.notice", "restock.decide", "preorder.eta", "preorder.release",
  "split.record", "split.approve", "case.resolve", "case.assign", "sync.retry", "import.ledger", "import.manifest", "import.orders",
  "admin.users", "admin.calendars", "admin.mappings", "admin.components", "admin.tokens", "admin.credentials", "sop.approve", "docs.download", "alex.use", "parcel.match",
  "openclaw.view", "openclaw.send", "openclaw.report", "kpi.team", "kpi.people",
];

/** Lead-only configuration and security rights an Operations Manager does not get. */
const LEAD_ONLY: Permission[] = ["admin.users", "admin.calendars", "admin.mappings", "admin.components", "admin.tokens", "admin.credentials", "sop.approve"];

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  admin: ALL,
  ops_manager: ALL.filter((p) => !LEAD_ONLY.includes(p)),
  warehouse: ["queue.view", "queue.assign", "evidence.packing", "hold.place", "stock.notice", "import.manifest", "import.ledger", "split.record", "case.resolve", "docs.download", "alex.use", "openclaw.view", "kpi.team"],
  dispatch: ["queue.view", "queue.assign", "evidence.handover.submit", "hold.place", "split.record", "case.resolve", "case.assign", "docs.download", "alex.use", "parcel.match", "import.manifest", "openclaw.view", "openclaw.report", "kpi.team"],
  customer_service: ["queue.view", "queue.assign", "evidence.closure.submit", "preorder.eta", "hold.place", "case.resolve", "alex.use", "openclaw.view", "kpi.team"],
};

export const ROLE_LABEL: Record<Role, string> = {
  admin: "Logistics Lead / Admin",
  ops_manager: "Operations Manager",
  warehouse: "Warehouse",
  dispatch: "Dispatch",
  customer_service: "Customer Service",
};

export function can(role: Role, p: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(p) ?? false;
}

export class ForbiddenError extends Error {
  constructor(p: string) {
    super(`Not permitted: ${p}`);
    this.name = "ForbiddenError";
  }
}
