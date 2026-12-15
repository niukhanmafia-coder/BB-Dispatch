/**
 * Pure rules for task cards on the board (docs/PIVOT.md): the "New task card" form check that
 * runs in the browser before anything is sent (the server checks everything again in
 * src/services/ops-tasks.ts createTask), which buttons a card offers in each stage, the
 * delivery status wording and the task timeline.
 *
 * Error messages name the field only. They never repeat what was typed into the recipient
 * fields (personal data).
 */
import { normalizeSku, PREORDER_SKU_RE } from "@/domain/preorder-skus";

export const TASK_TITLE_MAX = 120;
export const TASK_INSTRUCTION_MAX = 2000;
export const TASK_LINES_MAX = 20;
export const TASK_QTY_MAX = 999;

export type TaskKindValue = "foc_awb" | "other";
export type NotifyStatusValue = "not_configured" | "demo" | "sending" | "sent" | "failed";
export type TaskStageValue = "new" | "sent_to_alex" | "awb_created" | "exception" | "done" | "cancelled";

export interface TaskFormValues {
  kind: TaskKindValue;
  store: string;
  title: string;
  instruction: string;
  carrier: string;
  lines: { sku: string; qty: string }[];
  recipient: { name: string; phone: string; address: string; city: string; country: string };
}

export type TaskFormField = "kind" | "store" | "title" | "instruction" | "carrier" | "lines" | `sku-${number}` | `qty-${number}` | "recipient_name" | "recipient_phone" | "recipient_address" | "recipient_city" | "recipient_country";

export interface TaskFormError {
  field: TaskFormField;
  message: string;
}

const PHONE_RE = /^\+?[0-9][0-9 ()./-]{4,29}$/;
const RECIPIENT_FIELDS = [
  ["name", "name", 100],
  ["phone", "phone", 30],
  ["address", "address", 300],
  ["city", "city", 80],
  ["country", "country", 56],
] as const;

/** Browser-side check of the New task card form; [] when it can be sent to the server. */
export function validateTaskForm(v: TaskFormValues, stores: readonly string[]): TaskFormError[] {
  const errors: TaskFormError[] = [];
  const add = (field: TaskFormField, message: string) => errors.push({ field, message });
  if (v.kind !== "foc_awb" && v.kind !== "other") add("kind", "Choose the type of task");
  if (!v.store || !stores.includes(v.store)) add("store", "Choose a store");
  const title = v.title.trim();
  if (!title) add("title", "Give the task a short title");
  else if (title.length > TASK_TITLE_MAX) add("title", `Title: at most ${TASK_TITLE_MAX} characters`);
  const instruction = v.instruction.trim();
  if (instruction.length > TASK_INSTRUCTION_MAX) add("instruction", `Instruction: at most ${TASK_INSTRUCTION_MAX} characters`);
  if (v.carrier && v.carrier !== "smsa" && v.carrier !== "geohaul") add("carrier", "Choose a carrier from the list");

  let filled = 0;
  v.lines.forEach((l, i) => {
    const sku = normalizeSku(l.sku);
    const qty = l.qty.trim();
    if (!sku && !qty) return;
    filled++;
    if (!sku) add(`sku-${i}`, `Line ${i + 1}: enter the SKU`);
    else if (!PREORDER_SKU_RE.test(sku)) add(`sku-${i}`, `Line ${i + 1}: the SKU can use letters, digits and . _ / - only`);
    const n = Number(qty);
    if (!qty || !Number.isInteger(n) || n < 1 || n > TASK_QTY_MAX) add(`qty-${i}`, `Line ${i + 1}: quantity is a whole number from 1 to ${TASK_QTY_MAX}`);
  });
  if (filled > TASK_LINES_MAX) add("lines", `At most ${TASK_LINES_MAX} SKU lines`);

  const r = v.recipient;
  const given = RECIPIENT_FIELDS.filter(([k]) => r[k].trim());
  if (given.length && given.length < RECIPIENT_FIELDS.length) {
    for (const [k, words] of RECIPIENT_FIELDS) if (!r[k].trim()) add(`recipient_${k}`, `Recipient ${words}: required when any recipient detail is given`);
  }
  for (const [k, words, max] of RECIPIENT_FIELDS) if (r[k].trim().length > max) add(`recipient_${k}`, `Recipient ${words}: at most ${max} characters`);
  if (r.phone.trim() && r.phone.trim().length <= 30 && !PHONE_RE.test(r.phone.trim())) add("recipient_phone", "Recipient phone: use digits, spaces and + ( ) - only");

  if (v.kind === "foc_awb") {
    if (!filled) add("lines", "Add at least one SKU and quantity");
    if (!given.length) for (const [k, words] of RECIPIENT_FIELDS) add(`recipient_${k}`, `Recipient ${words}: required to create an AWB`);
  }
  if (!filled && !instruction) add("instruction", "Add the SKUs or an instruction for ALEX");
  return errors;
}

/** Buttons a task card offers to someone with openclaw.send, by stored stage and delivery status. */
export interface TaskButtons {
  /** "Send to ALEX", "Retry sending" or "Send again"; null when sending is not possible. */
  push: string | null;
  cancel: boolean;
  done: boolean;
}

export function taskButtons(t: { stage: TaskStageValue; notifyStatus: NotifyStatusValue | null; recipientPurged?: boolean }): TaskButtons {
  switch (t.stage) {
    case "new":
      return { push: "Send to ALEX", cancel: true, done: false };
    case "sent_to_alex":
      return { push: t.notifyStatus === "failed" ? "Retry sending" : null, cancel: true, done: true };
    case "awb_created":
      return { push: null, cancel: true, done: true };
    case "exception":
      return { push: t.recipientPurged ? null : "Send again", cancel: true, done: true };
    default:
      return { push: null, cancel: false, done: false };
  }
}

/** Delivery of the task to ALEX, in words, with a badge tone. */
export function notifyText(stage: TaskStageValue, s: NotifyStatusValue | null): { text: string; tone: "neutral" | "green" | "amber" | "red" | "blue" } {
  if (stage === "new" || !s) return { text: "Not sent yet", tone: "neutral" };
  switch (s) {
    case "sent":
      return { text: "Sent to ALEX", tone: "green" };
    case "sending":
      return { text: "Sending…", tone: "blue" };
    case "failed":
      return { text: "Not delivered", tone: "red" };
    case "demo":
      return { text: "Demo – saved, not sent", tone: "blue" };
    case "not_configured":
      return { text: "Saved – ALEX collects it", tone: "amber" };
  }
}

export const TASK_STAGE_TEXT: Record<TaskStageValue, string> = {
  new: "New – not sent yet",
  sent_to_alex: "With ALEX",
  awb_created: "ALEX created the AWB",
  exception: "ALEX could not do it",
  done: "Done",
  cancelled: "Cancelled",
};

export interface TimelineInput {
  createdAt: string;
  createdByName: string;
  stage: TaskStageValue;
  stageChangedAt: string;
  acknowledgedAt: string | null;
  resultStatus: "acknowledged" | "processed" | "failed" | null;
  resultAt: string | null;
  awb: string | null;
  closedAt: string | null;
  parcel: { handoverAt: string | null; deliveredAt: string | null; latestEvent: string | null; latestEventAt: string | null } | null;
}

export interface TimelineEntry {
  at: string;
  text: string;
}

/** What happened to a task, oldest first (only what the stored timestamps prove). */
export function taskTimeline(t: TimelineInput): TimelineEntry[] {
  const out: TimelineEntry[] = [{ at: t.createdAt, text: `Created by ${t.createdByName}` }];
  const stageAt = t.stageChangedAt !== t.createdAt ? t.stageChangedAt : null;
  if (t.stage === "sent_to_alex" && stageAt) out.push({ at: stageAt, text: "Sent to ALEX" });
  if (t.acknowledgedAt) out.push({ at: t.acknowledgedAt, text: "ALEX confirmed it has the task" });
  if (t.resultAt && t.resultStatus === "processed") out.push({ at: t.resultAt, text: t.awb ? `ALEX reported AWB ${t.awb}` : "ALEX reported it done" });
  if (t.resultAt && t.resultStatus === "failed") out.push({ at: t.resultAt, text: "ALEX reported it could not do it" });
  if (t.parcel?.handoverAt) out.push({ at: t.parcel.handoverAt, text: "Carrier picked it up" });
  if (t.parcel?.latestEvent && t.parcel.latestEventAt) out.push({ at: t.parcel.latestEventAt, text: `Carrier: ${t.parcel.latestEvent}` });
  if (t.parcel?.deliveredAt) out.push({ at: t.parcel.deliveredAt, text: "Delivered" });
  if (t.closedAt) out.push({ at: t.closedAt, text: t.stage === "cancelled" ? "Cancelled" : "Marked done" });
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
