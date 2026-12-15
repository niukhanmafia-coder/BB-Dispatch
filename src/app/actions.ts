"use server";
/**
 * Server actions: authenticate, then delegate to the service layer, which enforces role
 * permissions and store scope itself. Errors are returned as messages, never stack traces.
 */
import { DB_BUSY_MESSAGE, errorText, isDbBusy } from "@/lib/errors";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getDb } from "@/db/client";
import { getCurrentUser, login, logout } from "@/auth/session";
import { requireActor, toActor } from "@/auth/actor";
import { can, ForbiddenError } from "@/auth/rbac";
import { requireCan, ValidationError } from "@/services/actor";
import * as A from "@/services/actions";
import { continueLabel, describeOutcome, retrySource } from "@/services/sync";
import { checkLiveCredentials, type LiveCheckReport } from "@/services/credential-check";
import { addStore, updateStore } from "@/services/stores";
import { disconnectShopifyStore } from "@/services/shopify-connect";
import { log } from "@/lib/log";
import type { ActionResult } from "@/components/action-form";
import { cancelOpenClawItem, previewOpenClaw, retryOpenClawNotify, sendOrdersToOpenClaw, type OpenClawPreview } from "@/services/openclaw";
import type { BoardFilters } from "@/services/board";
import { parseStoreFilter } from "@/services/queries";
import { previewTrackingUpdate, pushTrackingUpdate, retryTrackingUpdate, type TrackingPreview } from "@/services/tracking";

const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

async function run(fn: () => Promise<string | void>, paths: string[] = ["/"]): Promise<ActionResult> {
  try {
    const msg = await fn();
    for (const p of paths) revalidatePath(p, "layout");
    return { ok: true, message: msg || "Saved" };
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission for this action." };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect()
    log.error("action failed", { error: errorText(e) });
    if (isDbBusy(e)) return { ok: false, message: DB_BUSY_MESSAGE };
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}

// ---------------------------------------------------------------- auth & prefs

export async function loginAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  const email = str(fd, "email");
  const password = String(fd.get("password") ?? "");
  if (!email || !password) return { ok: false, message: "Enter your email and password." };
  const r = await login(email, password);
  if (!r.ok) return { ok: false, message: r.error };
  const next = str(fd, "next");
  redirect(next.startsWith("/") && !next.startsWith("//") ? next : "/");
}

export async function logoutAction() {
  await logout();
  redirect("/login");
}

export async function setStoreAction(fd: FormData) {
  const user = await getCurrentUser();
  // Only a store this user may see is saved (checked on the server).
  const v = parseStoreFilter(str(fd, "store"), user?.storeIds ?? []);
  const jar = await cookies();
  jar.set("bbd_store", v, { path: "/", sameSite: "lax", httpOnly: true, maxAge: 60 * 60 * 24 * 180 });
  revalidatePath("/", "layout");
}

// ---------------------------------------------------------------- sync

export async function retrySourceAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    const id = str(fd, "connectionId");
    const r = await retrySource(getDb(), actor, id);
    const button = await continueLabel(getDb(), id);
    if (r?.status === "failed") throw new ValidationError(describeOutcome(r, button));
    return describeOutcome(r, button);
  });
}

// ---------------------------------------------------------------- admin

export type LiveCheckActionResult = { ok: boolean; message?: string; report?: LiveCheckReport } | null;

/**
 * Admin only: read-only calls with the server's saved Shopify/SMSA credentials, even in
 * demo mode. Nothing is changed in Shopify or SMSA; the run is audited without secrets.
 * Not exposed to the agent API.
 */
export async function liveCredentialCheckAction(_: LiveCheckActionResult, _fd: FormData): Promise<LiveCheckActionResult> {
  try {
    const { actor } = await requireActor();
    const report = await checkLiveCredentials(getDb(), actor);
    const configured = report.results.filter((r) => r.configured);
    const passed = configured.filter((r) => r.ok).length;
    return { ok: report.allOk, message: configured.length ? `${passed} of ${configured.length} configured source(s) passed` : "No live credentials are configured", report };
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e instanceof ForbiddenError) return { ok: false, message: "Only an admin can check live credentials." };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect() to /login
    log.error("live credential check failed", { error: e instanceof Error ? e.name : "unknown" });
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}


export async function statusMappingAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    await A.setStatusMapping(getDb(), actor, { carrier: str(fd, "carrier") === "geohaul" ? "geohaul" : "smsa", rawCode: str(fd, "rawCode"), mappedStatus: str(fd, "mappedStatus") as never, verified: str(fd, "verified") === "1", source: str(fd, "source") });
    return "Mapping saved and events re-mapped";
  });
}
export async function bundleAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    const comps = str(fd, "components")
      .split(/[\n,]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [sku, qty] = x.split(/[:x×*\s]+/);
        return { componentSku: sku, qtyPerUnit: Number(qty || 1) };
      });
    await A.setBundleComponents(getDb(), actor, { parentSku: str(fd, "parentSku"), policy: str(fd, "policy") as never, components: comps });
    return "Component map saved (applies to orders as they sync)";
  });
}
// ---------------------------------------------------------------- stores & "Connect store" (Admin / Owner only)

const SETTINGS_PATHS = ["/settings", "/"];

export async function addStoreAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "stores.manage");
    const r = await addStore(getDb(), actor, {
      id: str(fd, "id"),
      name: str(fd, "name"),
      shopDomain: str(fd, "shopDomain"),
      currency: str(fd, "currency"),
      timezone: str(fd, "timezone"),
      orderPrefix: str(fd, "orderPrefix") || "#",
      country: str(fd, "country"),
      countryLabel: str(fd, "countryLabel"),
      warehouseId: str(fd, "warehouseId"),
      carrierAccountId: str(fd, "carrierAccountId"),
      referencePrefix: str(fd, "referencePrefix"),
    });
    return [`Store ${r.storeId.toUpperCase()} added. Press Connect store next to it to approve the app on Shopify.`, ...r.warnings].join(" ");
  }, SETTINGS_PATHS);
}

export async function updateStoreAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "stores.manage");
    await updateStore(getDb(), actor, { id: str(fd, "id"), name: str(fd, "name"), shopDomain: str(fd, "shopDomain"), orderPrefix: fd.has("orderPrefix") ? str(fd, "orderPrefix") : undefined, countryLabel: str(fd, "countryLabel"), timezone: str(fd, "timezone") });
    return "Store saved";
  }, SETTINGS_PATHS);
}

export async function disconnectShopifyStoreAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "stores.manage");
    const r = await disconnectShopifyStore(getDb(), actor, str(fd, "storeId"));
    return [
      "Disconnected. The saved Shopify token was deleted.",
      r.sourceDisabled ? "The app no longer reads this store's orders." : "The app still reads this store's orders with the access token set on the server (SHOPIFY_ME_ACCESS_TOKEN / SHOPIFY_KSA_ACCESS_TOKEN).",
      "To remove the app completely, uninstall it in that store's Shopify admin (Settings → Apps).",
    ].join(" ");
  }, SETTINGS_PATHS);
}

export async function createUserAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    await A.createUser(getDb(), actor, { email: str(fd, "email"), name: str(fd, "name"), role: str(fd, "role") as never, storeIds: fd.getAll("storeIds").map(String), password: String(fd.get("password") ?? "") });
    return "User created";
  });
}
export async function updateUserAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    await A.updateUser(getDb(), actor, { userId: str(fd, "userId"), role: (str(fd, "role") || undefined) as never, storeIds: fd.has("storeScope") ? fd.getAll("storeIds").map(String) : undefined, active: fd.has("active") ? str(fd, "active") === "1" : undefined });
  });
}
export async function createTokenAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    const process = ["1", "on", "true"].includes(str(fd, "scopeProcess"));
    const t = await A.createApiToken(getDb(), actor, { label: str(fd, "label"), userId: str(fd, "userId"), scopes: process ? ["read", "process"] : ["read"] });
    return `Token (${t.scopes.join(" + ")}; shown once — store it in the agent's secret store): ${t.token}`;
  });
}
export async function revokeTokenAction(_: ActionResult, fd: FormData) {
  return run(async () => {
    const { actor } = await requireActor();
    await A.revokeApiToken(getDb(), actor, { tokenId: str(fd, "tokenId") });
    return "Token revoked";
  });
}
// ---------------------------------------------------------------- Send to ALEX (OpenClaw)

const OPENCLAW_PATHS = ["/", "/funnel", "/orders"];

function boardFiltersFrom(v: unknown): BoardFilters {
  const f = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const sv = (k: string, max = 60) => (typeof f[k] === "string" ? (f[k] as string).slice(0, max) : undefined);
  const stage = sv("stage");
  return {
    store: parseStoreFilter(sv("store")),
    stage: stage as BoardFilters["stage"],
    q: sv("q"),
    from: sv("from", 10),
    to: sv("to", 10),
    lateOnly: f.lateOnly === true,
    withOpenClaw: f.withOpenClaw === true,
    needsAction: f.needsAction === true,
  };
}

/** Preview for the "Send to ALEX" dialog: exactly which orders would be sent, and why others are skipped. */
export async function previewOpenClawAction(input: { orderIds?: string[]; filters?: BoardFilters }): Promise<{ ok: true; preview: OpenClawPreview } | { ok: false; message: string }> {
  try {
    const { actor } = await requireActor();
    const orderIds = Array.isArray(input?.orderIds) ? input.orderIds.map(String).slice(0, 500) : undefined;
    const preview = await previewOpenClaw(getDb(), actor, { orderIds, filters: boardFiltersFrom(input?.filters) });
    return { ok: true, preview };
  } catch (e) {
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission to send orders to ALEX." };
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    log.error("openclaw preview failed", { error: e instanceof Error ? e.message : String(e) });
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}

/** Confirm in the dialog: fd orderId (repeated, the exact ids from the preview), note. */
export async function sendToOpenClawAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    const r = await sendOrdersToOpenClaw(getDb(), actor, { orderIds: fd.getAll("orderId").map(String).filter(Boolean), note: str(fd, "note") });
    return r.message;
  }, OPENCLAW_PATHS);
}

export async function retryOpenClawAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  let failed: string | null = null;
  const res = await run(async () => {
    const { actor } = await requireActor();
    const r = await retryOpenClawNotify(getDb(), actor, { requestId: str(fd, "requestId") });
    if (r.notifyStatus !== "sent") failed = r.message; // attempt recorded; show it as a failure
    return r.message;
  }, OPENCLAW_PATHS);
  return failed ? { ok: false, message: failed } : res;
}

export async function cancelOpenClawItemAction(_: ActionResult, fd: FormData): Promise<ActionResult> {
  return run(async () => {
    const { actor } = await requireActor();
    await cancelOpenClawItem(getDb(), actor, { itemId: str(fd, "itemId"), reason: str(fd, "reason") });
    return "Cancelled – ALEX will not process this order for this request";
  }, OPENCLAW_PATHS);
}

// ---------------------------------------------------------------- Update AWB → Shopify tracking

const TRACKING_PATHS = ["/", "/funnel", "/orders/[id]"];

export type TrackingActionResult = { ok: boolean; message: string; status?: string; code?: string | null; updateId?: string | null } | null;

function trackingFields(fd: FormData) {
  const targets = fd.getAll("targetFulfillmentId").map(String).filter(Boolean);
  return {
    plan: (str(fd, "plan") || undefined) as never,
    planToken: str(fd, "planToken") || undefined,
    // "targetsChosen=1" means the dialog sent an explicit (possibly empty) choice.
    targetFulfillmentIds: fd.has("targetsChosen") ? targets : undefined,
  };
}

async function runTracking(fn: () => Promise<{ ok: boolean; message: string; status: string; code: string | null; updateId: string | null }>): Promise<TrackingActionResult> {
  try {
    const r = await fn();
    for (const p of TRACKING_PATHS) revalidatePath(p, "layout");
    return { ok: r.ok, message: r.message, status: r.status, code: r.code, updateId: r.updateId };
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission for this action." };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect()
    log.error("tracking action failed", { error: e instanceof Error ? e.name : "unknown" });
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}

/**
 * Confirm dialog preview: validation, safety gate and one fresh Shopify read (when live).
 * Writes nothing. Permission and store are checked in the service.
 */
export async function previewTrackingUpdateAction(input: { orderId: string; carrier: string; carrierAccountId?: string; awb: string; targetFulfillmentIds?: string[] }): Promise<{ ok: true; preview: TrackingPreview } | { ok: false; message: string }> {
  try {
    const { actor } = await requireActor();
    requireCan(actor, "tracking.update");
    const preview = await previewTrackingUpdate(getDb(), actor, {
      orderId: String(input?.orderId ?? ""),
      carrier: String(input?.carrier ?? "") as never,
      carrierAccountId: input?.carrierAccountId ? String(input.carrierAccountId) : undefined,
      awb: String(input?.awb ?? ""),
      targetFulfillmentIds: Array.isArray(input?.targetFulfillmentIds) ? input.targetFulfillmentIds.map(String).slice(0, 50) : undefined,
    });
    return { ok: true, preview };
  } catch (e) {
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission to update AWBs." };
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e && typeof e === "object" && "digest" in e) throw e;
    log.error("tracking preview failed", { error: e instanceof Error ? e.name : "unknown" });
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}

/** Save the AWB and (when live and confirmed) push it to Shopify. fd: orderId, carrier, carrierAccountId?, awb, plan, planToken, targetFulfillmentId*, targetsChosen?, reopen?, saveOnly? */
export async function pushTrackingUpdateAction(_: TrackingActionResult, fd: FormData): Promise<TrackingActionResult> {
  return runTracking(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "tracking.update");
    return pushTrackingUpdate(getDb(), actor, {
      orderId: str(fd, "orderId"),
      carrier: str(fd, "carrier") as never,
      carrierAccountId: str(fd, "carrierAccountId") || undefined,
      awb: str(fd, "awb"),
      reopen: str(fd, "reopen") === "1",
      saveOnly: str(fd, "saveOnly") === "1",
      ...trackingFields(fd),
    });
  });
}

/** Retry a row after a fresh preview. fd: updateId, plan, planToken, targetFulfillmentId*, targetsChosen? */
export async function retryTrackingUpdateAction(_: TrackingActionResult, fd: FormData): Promise<TrackingActionResult> {
  return runTracking(async () => {
    const { actor } = await requireActor();
    requireCan(actor, "tracking.update");
    return retryTrackingUpdate(getDb(), actor, { updateId: str(fd, "updateId"), ...trackingFields(fd) });
  });
}
