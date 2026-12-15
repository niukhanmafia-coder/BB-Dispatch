"use server";
/**
 * Task card actions (docs/PIVOT.md): create, send to ALEX (also "Retry sending" and "Send
 * again" after a failure), cancel, mark done. The service checks openclaw.send and store scope;
 * these only authenticate and read the form.
 *
 * Form fields for createTaskAction: store, kind ("foc_awb" | "other"), title, instruction,
 * carrier ("" | "smsa" | "geohaul"), push ("1" = send to ALEX now), repeated sku / qty pairs
 * (same order; blank rows skipped), recipient_name, recipient_phone, recipient_address,
 * recipient_city, recipient_country. Other actions: taskId (+ reason for cancel).
 * Recipient values are never logged or echoed back in messages.
 */
import { getDb } from "@/db/client";
import { requireActor } from "@/auth/actor";
import type { ActionResult } from "@/components/action-form";
import { cancelTask, createTask, markTaskDone, pushTask } from "@/services/ops-tasks";
import { run, str } from "./run";

const PATHS = ["/", "/funnel"];

export async function createTaskAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    const skus = fd.getAll("sku").map((v) => String(v ?? "").trim());
    const qtys = fd.getAll("qty").map((v) => String(v ?? "").trim());
    const lines = skus.map((sku, i) => ({ sku, qty: qtys[i] ?? "" })).filter((l) => l.sku || l.qty);
    const kind = str(fd, "kind") === "foc_awb" ? "foc_awb" : "other";
    const carrier = str(fd, "carrier");
    const r = await createTask(getDb(), actor, {
      storeId: str(fd, "store"),
      kind,
      title: str(fd, "title"),
      instruction: String(fd.get("instruction") ?? ""),
      lines,
      recipient: { name: str(fd, "recipient_name"), phone: str(fd, "recipient_phone"), address: str(fd, "recipient_address"), city: str(fd, "recipient_city"), country: str(fd, "recipient_country") },
      carrierHint: carrier === "smsa" || carrier === "geohaul" ? carrier : null,
      push: str(fd, "push") === "1",
    });
    return r.message;
  }, PATHS);
}

export async function pushTaskAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    return (await pushTask(getDb(), actor, { taskId: str(fd, "taskId") })).message;
  }, PATHS);
}

export async function cancelTaskAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    return (await cancelTask(getDb(), actor, { taskId: str(fd, "taskId"), reason: str(fd, "reason") })).message;
  }, PATHS);
}

export async function markTaskDoneAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    return (await markTaskDone(getDb(), actor, { taskId: str(fd, "taskId") })).message;
  }, PATHS);
}
