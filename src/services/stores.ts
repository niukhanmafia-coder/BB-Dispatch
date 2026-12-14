/**
 * Stores as data: the list every screen, filter and switch uses, and the Admin / Owner's
 * "Add a store" / "Edit store" (permission stores.manage, audited). Stores are never deleted
 * (orders, parcels and the audit log point at them).
 *
 * A new store gets: its stores row (country, timezone, currency, order prefix, default
 * warehouse / carrier account), a place on the chosen carrier account (store_ids and its AWB
 * reference prefix), a lane to its own country on that account if there is none yet, and a
 * disabled Shopify connection "shopify-<id>" that "Connect store" switches on. Admins see every
 * store automatically; other people are given it on the Admin page.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { DB, Executor } from "@/db/client";
import * as s from "@/db/schema";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { env } from "@/lib/env";
import { normalizeShopDomain } from "@/adapters/shopify/oauth";
import { storeShopDomain } from "@/adapters/registry";
import { LEGACY_SHOPIFY_ENV_KEY } from "@/adapters/shopify/token";
import { audit } from "./audit";
import { requireCan, SYSTEM_ACTOR, ValidationError, type Actor } from "./actor";

export interface StoreMeta {
  id: string;
  name: string;
  /** Short label, e.g. "ME" (the id in capitals). */
  code: string;
  countryLabel: string | null;
  country: string | null;
  currency: string;
  timezone: string | null;
  shopDomain: string | null;
  defaultCarrier: s.Carrier | null;
  defaultWarehouseId: string | null;
  defaultCarrierAccountId: string | null;
  orderPrefix: string;
  sortOrder: number;
}

export const STORE_ID_RE = /^[a-z][a-z0-9]{1,9}$/;
/** Ids a new store may not take (filter values and route words). */
const RESERVED_IDS = new Set(["all", "none", "new", "admin", "system", "store", "stores"]);

export const storeCode = (id: string) => id.toUpperCase();

export async function listStores(db: Executor): Promise<StoreMeta[]> {
  const rows = await db.select().from(s.stores).orderBy(asc(s.stores.sortOrder), asc(s.stores.id));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    code: storeCode(r.id),
    countryLabel: r.countryLabel,
    country: r.country,
    currency: r.currency,
    timezone: r.timezone,
    shopDomain: r.shopDomain,
    defaultCarrier: r.defaultCarrier,
    defaultWarehouseId: r.defaultWarehouseId,
    defaultCarrierAccountId: r.defaultCarrierAccountId,
    orderPrefix: r.orderPrefix,
    sortOrder: r.sortOrder,
  }));
}

/** "ME · UAE" style label (code alone when no country label is known). */
export function storeLabel(m: Pick<StoreMeta, "code" | "countryLabel">): string {
  return m.countryLabel ? `${m.code} · ${m.countryLabel}` : m.code;
}

/** Every store id (the system actor and admins see all stores). */
export async function allStoreIds(db: Executor): Promise<string[]> {
  return (await listStores(db)).map((x) => x.id);
}

/** The system actor for scheduled work: every store in the stores table. */
export async function systemActor(db: Executor): Promise<Actor> {
  return { ...SYSTEM_ACTOR, storeIds: await allStoreIds(db) };
}

/**
 * The store (other than `exceptId`) whose Shopify address is `domain`, or null. Compares the
 * address each store actually uses (storeShopDomain): ME/KSA usually keep theirs only in
 * server env (SHOPIFY_ME_SHOP_DOMAIN / SHOPIFY_KSA_SHOP_DOMAIN) with an empty stores row, so the
 * database's unique index alone would not see them.
 */
export async function storeUsingShopDomain(db: Executor, domain: string, exceptId?: string): Promise<string | null> {
  const want = normalizeShopDomain(domain);
  if (!want) return null;
  const rows = await db.select({ id: s.stores.id, shopDomain: s.stores.shopDomain }).from(s.stores);
  for (const r of rows) {
    if (r.id === exceptId) continue;
    const used = [storeShopDomain(r.id, r.shopDomain), r.shopDomain].map((d) => normalizeShopDomain(d));
    if (used.includes(want)) return r.id;
  }
  return null;
}

/** The env variable that sets a store's Shopify address (ME/KSA only, when it is set), else null. */
export function envShopDomainVar(storeId: string): string | null {
  const key = LEGACY_SHOPIFY_ENV_KEY[storeId];
  if (!key) return null;
  const name = `SHOPIFY_${key}_SHOP_DOMAIN` as const;
  return env()[name] ? name : null;
}

/** Most store scopes one scheduled brief run writes (one brief each). */
const MAX_BRIEF_SCOPES = 4;

/**
 * The store scopes a scheduled ALEX brief is written for: every store first (Admin / Owner),
 * then each widest set of stores active people (and so their agent tokens) are given that is
 * not every store. A brief is shown only to someone who may see all of its stores, so adding
 * a store must not hide the brief from people who do not have it yet: they get one for their
 * own stores. Sets inside a wider person's set get no brief of their own (as before stores
 * could be added), so the usual ME + KSA team still gets exactly one brief per slot.
 */
export async function briefStoreScopes(db: Executor): Promise<string[][]> {
  const all = await allStoreIds(db);
  if (!all.length) return [];
  const order = new Map(all.map((id, i) => [id, i]));
  const people = await db.select({ id: s.users.id, role: s.users.role }).from(s.users).where(eq(s.users.active, true));
  const links = await db.select({ userId: s.userStores.userId, storeId: s.userStores.storeId }).from(s.userStores);
  const sets = new Map<string, string[]>();
  for (const p of people) {
    if (p.role === "admin") continue;
    const ids = [...new Set(links.filter((l) => l.userId === p.id && order.has(l.storeId)).map((l) => l.storeId))].sort((a, b) => order.get(a)! - order.get(b)!);
    if (ids.length) sets.set(ids.join(","), ids);
  }
  const list = [...sets.values()];
  const widest = list.filter((a) => a.length < all.length && !list.some((b) => b !== a && b.length > a.length && a.every((x) => b.includes(x))));
  widest.sort((a, b) => b.length - a.length || a.join(",").localeCompare(b.join(",")));
  return [all, ...widest.slice(0, MAX_BRIEF_SCOPES - 1)];
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function refuseInDemo() {
  if (isDemoMode() || isEmbeddedDemoDb()) throw new ValidationError("Adding and editing stores is turned off in the demo (the demo data has exactly two stores).");
}

export interface AddStoreInput {
  id: string;
  name: string;
  shopDomain: string;
  currency: string;
  timezone: string;
  orderPrefix?: string;
  country: string;
  countryLabel?: string;
  warehouseId: string;
  carrierAccountId: string;
  /** AWB reference prefix on the carrier account (default "<CODE>-"). */
  referencePrefix?: string;
}

export interface AddStoreResult {
  storeId: string;
  warnings: string[];
}

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max + 1) : "");

export async function addStore(db: DB, actor: Actor, input: AddStoreInput): Promise<AddStoreResult> {
  requireCan(actor, "stores.manage");
  refuseInDemo();
  const id = clean(input.id, 10).toLowerCase();
  if (!STORE_ID_RE.test(id) || RESERVED_IDS.has(id)) throw new ValidationError("Store code: 2–10 lower-case letters or digits, starting with a letter (for example “uk”). It cannot be changed later.");
  const name = clean(input.name, 60);
  if (!name || name.length > 60) throw new ValidationError("Store name: 1–60 characters.");
  const shopDomain = normalizeShopDomain(input.shopDomain);
  if (!shopDomain) throw new ValidationError("Shopify address: the store's .myshopify.com address, for example baby-brezza-uk.myshopify.com (not a custom domain).");
  const currency = clean(input.currency, 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new ValidationError("Currency: a 3-letter code such as AED, SAR or GBP.");
  const timezone = clean(input.timezone, 64);
  if (!isValidTimezone(timezone)) throw new ValidationError("Time zone: a name such as Asia/Dubai or Europe/London.");
  const orderPrefix = clean(input.orderPrefix ?? "#", 5) || "#";
  if (orderPrefix.length > 5 || /\s/.test(orderPrefix)) throw new ValidationError("Order prefix: up to 5 characters, no spaces (Shopify's default is #).");
  const country = clean(input.country, 2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ValidationError("Country: the 2-letter code, for example AE, SA or GB.");
  const countryLabel = clean(input.countryLabel ?? "", 20) || country;
  if (countryLabel.length > 20) throw new ValidationError("Country name: up to 20 characters.");
  const referencePrefix = (clean(input.referencePrefix ?? "", 8) || `${storeCode(id)}-`).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{0,7}$/.test(referencePrefix)) throw new ValidationError("AWB reference prefix: up to 8 letters, digits or dashes, for example UK-.");

  const result = await db.transaction(async (tx) => {
    const [dupId] = await tx.select({ id: s.stores.id }).from(s.stores).where(eq(s.stores.id, id));
    if (dupId) throw new ValidationError(`A store with the code “${id}” already exists.`);
    const dupDomain = await storeUsingShopDomain(tx, shopDomain);
    if (dupDomain) throw new ValidationError(`${shopDomain} is already used by the ${storeCode(dupDomain)} store.`);
    const [wh] = await tx.select().from(s.warehouses).where(eq(s.warehouses.id, clean(input.warehouseId, 40)));
    if (!wh) throw new ValidationError("Choose the warehouse the store ships from.");
    const [acct] = await tx.select().from(s.carrierAccounts).where(eq(s.carrierAccounts.id, clean(input.carrierAccountId, 40)));
    if (!acct) throw new ValidationError("Choose the carrier account the store ships with.");
    if (acct.warehouseId && acct.warehouseId !== wh.id) throw new ValidationError(`${acct.label} ships from a different warehouse. Choose its warehouse, or another carrier account.`);
    // AWB references are matched by prefix, longest first: a new prefix must not overlap another store's on this account.
    for (const [other, p] of Object.entries(acct.referencePrefixes ?? {})) {
      const q = p.toUpperCase();
      if (q.startsWith(referencePrefix) || referencePrefix.startsWith(q)) throw new ValidationError(`The AWB reference prefix ${referencePrefix} overlaps ${q} (${storeCode(other)}) on ${acct.label}. Choose another prefix.`);
    }
    const [{ n }] = await tx.select({ n: sql<number>`coalesce(max(${s.stores.sortOrder}), -1)::int` }).from(s.stores);
    await tx.insert(s.stores).values({ id, name, shopDomain, currency, orderPrefix, country, countryLabel, timezone, defaultWarehouseId: wh.id, defaultCarrierAccountId: acct.id, defaultCarrier: acct.carrier, sortOrder: n + 1 });
    await tx
      .update(s.carrierAccounts)
      .set({ storeIds: [...new Set([...(acct.storeIds ?? []), id])], referencePrefixes: { ...(acct.referencePrefixes ?? {}), [id]: referencePrefix } })
      .where(eq(s.carrierAccounts.id, acct.id));
    const laneId = `${acct.id}:${country}`;
    const [lane] = await tx.select({ id: s.lanes.id }).from(s.lanes).where(and(eq(s.lanes.carrierAccountId, acct.id), eq(s.lanes.destinationCountry, country)));
    let laneAdded: string | null = null;
    if (!lane) {
      await tx.insert(s.lanes).values({ id: laneId, carrierAccountId: acct.id, warehouseId: wh.id, destinationCountry: country, label: `${acct.label} · ${wh.name} → ${countryLabel}` }).onConflictDoNothing();
      laneAdded = laneId;
    }
    await tx.insert(s.sourceConnections).values({ id: `shopify-${id}`, kind: "shopify", label: `Shopify · ${name}`, storeId: id, mode: "disabled", status: "not_connected", staleAfterMinutes: 90 }).onConflictDoNothing();

    const warnings: string[] = [];
    // Declared values on documents come from each product's value in the store's currency.
    const skus = await tx.select({ sku: s.skus.sku, isPhysical: s.skus.isPhysical, standaloneValue: s.skus.standaloneValue }).from(s.skus);
    const missing = skus.filter((k) => k.isPhysical && k.standaloneValue && Object.keys(k.standaloneValue).length > 0 && !(currency in k.standaloneValue));
    if (missing.length) warnings.push(`Declared values are missing in ${currency} for ${missing.length} product(s) – add them in Settings → Products before printing invoices.`);
    if (laneAdded) warnings.push(`Added the shipping lane ${acct.label} → ${countryLabel}.`);

    await audit(tx, {
      actorUserId: actor.id,
      actorLabel: actor.name,
      action: "store_added",
      entityType: "store",
      entityId: id,
      storeId: id,
      newValue: { name, shopDomain, currency, timezone, orderPrefix, country, countryLabel, warehouseId: wh.id, carrierAccountId: acct.id, referencePrefix, laneAdded },
    });
    return { storeId: id, warnings };
  });
  return result;
}

export interface UpdateStoreInput {
  id: string;
  name?: string;
  shopDomain?: string;
  orderPrefix?: string;
  countryLabel?: string;
  timezone?: string;
}

/** Edit name / Shopify address / labels. The code (id) never changes; a connected store's address cannot change. */
export async function updateStore(db: DB, actor: Actor, input: UpdateStoreInput): Promise<void> {
  requireCan(actor, "stores.manage");
  refuseInDemo();
  await db.transaction(async (tx) => {
    const [st] = await tx.select().from(s.stores).where(eq(s.stores.id, clean(input.id, 10)));
    if (!st) throw new ValidationError("Unknown store.");
    const patch: Partial<typeof s.stores.$inferInsert> = {};
    if (input.name !== undefined) {
      const name = clean(input.name, 60);
      if (!name || name.length > 60) throw new ValidationError("Store name: 1–60 characters.");
      patch.name = name;
    }
    if (input.shopDomain !== undefined && input.shopDomain.trim() !== "") {
      const d = normalizeShopDomain(input.shopDomain);
      if (!d) throw new ValidationError("Shopify address: the store's .myshopify.com address (not a custom domain).");
      if (d !== (st.shopDomain ?? "").toLowerCase()) {
        // ME/KSA with SHOPIFY_ME/KSA_SHOP_DOMAIN set: the server's value is the one used everywhere.
        const envVar = envShopDomainVar(st.id);
        if (envVar) throw new ValidationError(`This store's Shopify address is set on the server (${envVar}), so it cannot be changed here. Change ${envVar} in Vercel and redeploy.`);
        const [cred] = await tx.select({ shopDomain: s.shopifyCredentials.shopDomain }).from(s.shopifyCredentials).where(eq(s.shopifyCredentials.storeId, st.id));
        if (cred && cred.shopDomain !== d) throw new ValidationError("This store is connected to Shopify. Disconnect it first, then change its address.");
        const dup = await storeUsingShopDomain(tx, d, st.id);
        if (dup) throw new ValidationError(`${d} is already used by the ${storeCode(dup)} store.`);
        patch.shopDomain = d;
      }
    }
    if (input.orderPrefix !== undefined) {
      const p = clean(input.orderPrefix, 5) || "#";
      if (p.length > 5 || /\s/.test(p)) throw new ValidationError("Order prefix: up to 5 characters, no spaces.");
      patch.orderPrefix = p;
    }
    if (input.countryLabel !== undefined && input.countryLabel.trim()) {
      const l = clean(input.countryLabel, 20);
      if (l.length > 20) throw new ValidationError("Country name: up to 20 characters.");
      patch.countryLabel = l;
    }
    if (input.timezone !== undefined && input.timezone.trim()) {
      const tz = clean(input.timezone, 64);
      if (!isValidTimezone(tz)) throw new ValidationError("Time zone: a name such as Asia/Dubai.");
      patch.timezone = tz;
    }
    const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => (st as Record<string, unknown>)[k] !== v));
    if (!Object.keys(changed).length) return;
    await tx.update(s.stores).set(changed).where(eq(s.stores.id, st.id));
    if (changed.name) await tx.update(s.sourceConnections).set({ label: `Shopify · ${changed.name as string}` }).where(eq(s.sourceConnections.id, `shopify-${st.id}`));
    await audit(tx, {
      actorUserId: actor.id,
      actorLabel: actor.name,
      action: "store_updated",
      entityType: "store",
      entityId: st.id,
      storeId: st.id,
      oldValue: Object.fromEntries(Object.keys(changed).map((k) => [k, (st as Record<string, unknown>)[k] ?? null])),
      newValue: changed,
    });
  });
}
