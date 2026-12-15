/**
 * One colour per board stage, shared by the board columns, the funnel (3D rings, flat bars and
 * legend) and the order page, so a stage looks the same everywhere. Built from the design
 * tokens' palette (zinc, amber, the link blue, the indigo accent, teal, green, red).
 *
 * Also the stage wording for people without ALEX access (Logistics): the owner asked that
 * Logistics never sees ALEX, so "Sent to ALEX" reads "AWB requested" for them and stuck
 * reasons do not name ALEX. Pure: no React, no DB.
 */
import type { KanbanStage } from "@/domain/kanban";

export const STAGE_HEX: Record<KanbanStage, string> = {
  new: "#71717a",
  preorder_hold: "#f59e0b",
  ready: "#3451d1",
  sent_to_alex: "#8b5cf6",
  awb_created: "#4f46e5",
  picked_up: "#0891b2",
  in_transit: "#14897d",
  delivered: "#10b981",
  exception: "#dc2626",
};

/** Stage label and help for roles without openclaw.view (only the stages that name ALEX differ). */
const NO_ALEX: Partial<Record<KanbanStage, { label: string; help: string }>> = {
  ready: { label: "Ready to process", help: "Paid and checked. Needs an AWB." },
  sent_to_alex: { label: "AWB requested", help: "The AWB is being created." },
};

/** The stage's label as this person sees it. */
export function stageLabelFor(stage: KanbanStage, label: string, alex: boolean): string {
  return alex ? label : (NO_ALEX[stage]?.label ?? label);
}

/** The stage's help text as this person sees it. */
export function stageHelpFor(stage: KanbanStage, help: string, alex: boolean): string {
  return alex ? help : (NO_ALEX[stage]?.help ?? help);
}

/** A stuck reason as this person sees it: "With ALEX for 5 h – no AWB yet" → "AWB requested 5 h ago – not created yet". */
export function stuckReasonFor(reason: string | null, alex: boolean): string | null {
  if (alex || !reason) return reason;
  const m = /^With ALEX for (.+?) – no AWB yet$/.exec(reason);
  if (m) return `AWB requested ${m[1]} ago – not created yet`;
  return /\bALEX\b/.test(reason) ? "Waiting for the AWB" : reason;
}
