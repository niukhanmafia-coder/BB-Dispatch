/**
 * Every service mutation takes an Actor and checks permission + store scope itself, so the
 * rules hold no matter which entry point (server action, agent API, worker, seed) calls it.
 */
import type { Role } from "@/db/schema";
import { can, ForbiddenError, type Permission } from "@/auth/rbac";

export interface Actor {
  id: string | null;
  name: string;
  role: Role;
  storeIds: string[];
}

/**
 * The demo/seed system actor (the demo data has exactly the ME and KSA stores). Scheduled work
 * on a live install uses systemActor(db) (src/services/stores.ts), which sees every store.
 */
export const SYSTEM_ACTOR: Actor = { id: null, name: "system", role: "admin", storeIds: ["me", "ksa"] };

export function requireCan(actor: Actor, p: Permission) {
  if (!can(actor.role, p)) throw new ForbiddenError(p);
}

export function requireStore(actor: Actor, storeId: string | null | undefined) {
  if (storeId && !actor.storeIds.includes(storeId)) throw new ForbiddenError(`store ${storeId}`);
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}
