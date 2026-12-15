"use server";
/**
 * Board actions (docs/PIVOT.md "Kanban stages"). The task detail panel loads one task card on
 * demand, so recipient details are never part of the board page itself: they are read only
 * when a person with openclaw.view opens that card (getTask checks the permission and the
 * store). Changing a task card uses the actions in ./ops-tasks.ts.
 *
 * Nothing here is logged with task content: errors are logged with errorText() only.
 */
import { requireActor } from "@/auth/actor";
import { can, ForbiddenError } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { KANBAN_META } from "@/domain/kanban";
import { errorText } from "@/lib/errors";
import { log } from "@/lib/log";
import { ValidationError } from "@/services/actor";
import { DOCUMENT_KIND_LABEL } from "@/services/documents";
import { getTask, TASK_KIND_LABEL, type TaskDetail } from "@/services/ops-tasks";
import { taskButtons, taskTimeline, type TaskButtons, type TimelineEntry } from "@/components/board/task-rules";

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** One task card for the detail panel: plain strings only (ALEX's note and carrier text are data, shown as text). */
export interface TaskPanelData {
  id: string;
  code: string;
  storeId: string;
  kind: "foc_awb" | "other";
  kindLabel: string;
  title: string;
  instruction: string | null;
  lines: { sku: string; qty: number }[];
  carrierHint: "smsa" | "geohaul" | null;
  stage: TaskDetail["stage"];
  /** Board column label, e.g. "In transit"; null once closed. */
  columnLabel: string | null;
  stageChangedAt: string;
  awb: string | null;
  carrierAccountId: string | null;
  notifyStatus: TaskDetail["notifyStatus"];
  notifyError: string | null;
  resultStatus: TaskDetail["resultStatus"];
  resultNote: string | null;
  createdByName: string;
  createdAt: string;
  /** Only for openclaw.view (every caller of this action has it); null when none was given or it was wiped. */
  recipient: { name: string; phone: string; address: string; city: string; country: string } | null;
  recipientError: string | null;
  recipientPurged: boolean;
  documents: { id: string; filename: string; kindLabel: string; size: string; createdAt: string; url: string }[];
  parcel: { awb: string; state: string; latestEvent: string | null; latestEventAt: string | null } | null;
  timeline: TimelineEntry[];
  /** What the signed-in user may do (all false without openclaw.send). */
  buttons: TaskButtons;
}

export type TaskPanelResult = { ok: true; task: TaskPanelData } | { ok: false; message: string };

/** Shapes a task for the panel (exported for tests). */
export async function taskPanelData(t: TaskDetail, canSend: boolean): Promise<TaskPanelData> {
  const parcel = t.parcel ? { handoverAt: iso(t.parcel.handoverAt), deliveredAt: iso(t.parcel.deliveredAt), latestEvent: t.parcel.latestEvent, latestEventAt: iso(t.parcel.latestEventAt) } : null;
  const buttons = canSend ? taskButtons({ stage: t.stage, notifyStatus: t.notifyStatus, recipientPurged: t.recipientPurged }) : { push: null, cancel: false, done: false };
  return {
    id: t.id,
    code: t.code,
    storeId: t.storeId,
    kind: t.kind,
    kindLabel: TASK_KIND_LABEL[t.kind],
    title: t.title,
    instruction: t.instruction,
    lines: t.lines.map((l) => ({ sku: l.sku, qty: l.qty })),
    carrierHint: t.carrierHint,
    stage: t.stage,
    columnLabel: t.boardStage ? KANBAN_META[t.boardStage].label : null,
    stageChangedAt: t.stageChangedAt.toISOString(),
    awb: t.awb,
    carrierAccountId: t.carrierAccountId,
    notifyStatus: t.notifyStatus,
    notifyError: t.notifyError,
    resultStatus: t.resultStatus,
    resultNote: t.resultNote,
    createdByName: t.createdByName,
    createdAt: t.createdAt.toISOString(),
    recipient: t.recipient,
    recipientError: t.recipientError,
    recipientPurged: t.recipientPurged,
    documents: t.documents.map((d) => ({ id: d.id, filename: d.filename, kindLabel: DOCUMENT_KIND_LABEL[d.kind], size: kb(d.sizeBytes), createdAt: d.createdAt.toISOString(), url: d.url })),
    parcel: t.parcel ? { awb: t.parcel.awb, state: t.parcel.state, latestEvent: t.parcel.latestEvent, latestEventAt: iso(t.parcel.latestEventAt) } : null,
    timeline: taskTimeline({
      createdAt: t.createdAt.toISOString(),
      createdByName: t.createdByName,
      stage: t.stage,
      stageChangedAt: t.stageChangedAt.toISOString(),
      acknowledgedAt: iso(t.acknowledgedAt),
      resultStatus: t.resultStatus,
      resultAt: iso(t.resultAt),
      awb: t.awb,
      closedAt: iso(t.closedAt),
      parcel,
    }),
    buttons,
  };
}

/** Task detail for the board's panel (openclaw.view, the task's store; another store reads as not found). */
export async function taskDetailAction(taskId: string): Promise<TaskPanelResult> {
  try {
    const { user, actor } = await requireActor();
    if (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId)) return { ok: false, message: "Task not found" };
    const t = await getTask(getDb(), actor, taskId);
    if (!t) return { ok: false, message: "Task not found. It may be in another store." };
    return { ok: true, task: await taskPanelData(t, can(user.role, "openclaw.send")) };
  } catch (e) {
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission to see task cards." };
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect() to the login page
    log.error("task detail failed", { error: errorText(e) });
    return { ok: false, message: "Could not load the task. Try again." };
  }
}
