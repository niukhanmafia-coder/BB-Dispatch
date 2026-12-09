import type * as s from "@/db/schema";
import { modelLabel } from "@/alex/config";
import type { ChatTurn } from "@/components/alex-chat";

/** Stored messages + proposals -> the chat component's turns. */
export function toTurns(messages: (typeof s.alexMessages.$inferSelect)[], actions: (typeof s.alexActions.$inferSelect)[]): ChatTurn[] {
  return messages.map((m) => ({
    key: `m${m.id}`,
    role: m.role,
    content: m.content,
    mode: m.mode,
    modelLabel: m.model ? modelLabel(m.model) : null,
    tools: m.tools,
    durationMs: m.durationMs,
    actions: actions.filter((a) => a.messageId === m.id).map((a) => ({ id: a.id, kind: a.kind, summary: a.summary, status: a.status === "pending" && Date.now() - +a.createdAt > 30 * 60_000 ? "expired" : a.status, result: a.result })),
  }));
}
