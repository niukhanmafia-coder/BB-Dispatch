"use server";
/**
 * KSA AWB check action (docs/PIVOT.md "KSA AWB check"). The service checks awb.contents, store
 * scope, the window and quantities; this only authenticates and reads the form.
 * Form fields: parcelId, then repeated sku / qty pairs (same order; blank rows are skipped,
 * qty 0 means "not in this AWB"); othersEmpty=1 when the coordinator says nothing went in the
 * order's other unchecked AWBs.
 */
import { getDb } from "@/db/client";
import { requireActor } from "@/auth/actor";
import type { ActionResult } from "@/components/action-form";
import { confirmAwbContents } from "@/services/awb-contents";
import { run, str } from "./run";

const PATHS = ["/", "/awb-check", "/funnel", "/pod"];

export async function confirmAwbContentsAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    const skus = fd.getAll("sku").map((v) => String(v ?? "").trim());
    const qtys = fd.getAll("qty").map((v) => String(v ?? "").trim());
    const lines = skus
      .map((sku, i) => ({ sku, qty: qtys[i] ?? "" }))
      .filter((l) => l.sku && l.qty !== "" && l.qty !== "0")
      .map((l) => ({ sku: l.sku, qty: /^\d+$/.test(l.qty) ? Number(l.qty) : NaN }));
    const r = await confirmAwbContents(getDb(), actor, str(fd, "parcelId"), lines, { othersEmpty: str(fd, "othersEmpty") === "1" });
    return r.status === "already_confirmed" ? `AWB ${r.awb} was already confirmed` : `AWB ${r.awb} confirmed for order ${r.orderNumber}`;
  }, PATHS);
}
