import type { Executor } from "@/db/client";
import { auditLog } from "@/db/schema";

export interface AuditEntry {
  actorUserId?: string | null;
  actorLabel: string;
  action: string;
  entityType: string;
  entityId: string;
  storeId?: string | null;
  oldValue?: unknown;
  newValue?: unknown;
  reason?: string | null;
}

export async function audit(db: Executor, e: AuditEntry | AuditEntry[]) {
  const list = Array.isArray(e) ? e : [e];
  if (!list.length) return;
  await db.insert(auditLog).values(
    list.map((x) => ({
      actorUserId: x.actorUserId ?? null,
      actorLabel: x.actorLabel,
      action: x.action,
      entityType: x.entityType,
      entityId: x.entityId,
      storeId: x.storeId ?? null,
      oldValue: (x.oldValue ?? null) as never,
      newValue: (x.newValue ?? null) as never,
      reason: x.reason ?? null,
    })),
  );
}
