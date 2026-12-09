import "server-only";
import { requireUser, type CurrentUser } from "./session";
import type { Actor } from "@/services/actor";

export function toActor(u: CurrentUser): Actor {
  return { id: u.id, name: u.name, role: u.role, storeIds: u.storeIds };
}

export async function requireActor(): Promise<{ user: CurrentUser; actor: Actor }> {
  const user = await requireUser();
  return { user, actor: toActor(user) };
}
