"use server";
/**
 * Pre-order SKU actions (docs/PIVOT.md "Pre-orders"). The service checks preorder.release and
 * store scope; these only authenticate and read the form.
 * Form fields: sku, store ("all" or a store id), eta (YYYY-MM-DD, optional), note, id.
 */
import { getDb } from "@/db/client";
import { requireActor } from "@/auth/actor";
import type { ActionResult } from "@/components/action-form";
import { addPreorderSku, releasePreorderSku, updatePreorderSkuEta } from "@/services/preorder-skus";
import { run, str } from "./run";

const PATHS = ["/", "/preorders", "/funnel"];

export async function addPreorderSkuAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    const store = str(fd, "store");
    const r = await addPreorderSku(getDb(), actor, { sku: str(fd, "sku"), storeId: !store || store === "all" ? null : store, eta: str(fd, "eta") || null, note: str(fd, "note") || null });
    return r.created ? "SKU marked as pre-order" : "Pre-order SKU updated";
  }, PATHS);
}

export async function updatePreorderSkuEtaAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    await updatePreorderSkuEta(getDb(), actor, { id: str(fd, "id"), eta: str(fd, "eta") || null, ...(fd.has("note") ? { note: str(fd, "note") || null } : {}) });
    return "ETA updated";
  }, PATHS);
}

export async function releasePreorderSkuAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    const r = await releasePreorderSku(getDb(), actor, { id: str(fd, "id") });
    return r.released === 1 ? "Released – 1 item is ready to process" : `Released – ${r.released} items are ready to process`;
  }, PATHS);
}
