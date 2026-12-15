/**
 * The Pre-orders page (/preorders) and the POD export page (/pod) (docs/PIVOT.md "Pre-orders",
 * "POD export"): the form actions behind Add SKU / Edit ETA / Release / Release order, what each
 * role sees, and the POD range form, preview and download link.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { actorFor, demoDb, obligations, order, schema as s } from "./helpers";
import type { Actor } from "@/services/actor";

const h = vi.hoisted(() => ({ user: null as null | { id: string; email: string; name: string; role: string; storeIds: string[] } }));
vi.mock("@/auth/session", async (orig) => ({ ...(await orig<typeof import("@/auth/session")>()), getCurrentUser: async () => h.user, requireUser: async () => h.user }));
vi.mock("@/auth/actor", async (orig) => ({
  ...(await orig<typeof import("@/auth/actor")>()),
  requireActor: async () => {
    if (!h.user) throw new Error("not signed in");
    return { user: h.user, actor: { id: h.user.id, name: h.user.name, role: h.user.role, storeIds: h.user.storeIds } };
  },
}));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath, revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));

import { addPreorderSkuAction, releasePreorderSkuAction, updatePreorderSkuEtaAction } from "@/app/actions/preorder-skus";
import { releaseHeldOrderAction } from "@/app/actions/preorders";
import PreordersPage from "@/app/(app)/preorders/page";
import PodPage from "@/app/(app)/pod/page";
import { Forbidden } from "@/components/ui";
import { podPageState, POD_DEFAULT_DAYS } from "@/components/pod/params";
import { dayText, daysText, storeName } from "@/components/preorders/format";
import { heldOrdersBySku } from "@/services/preorder-skus";
import { podRows } from "@/services/pod";
import { addDays, localDate, OPS_TZ } from "@/domain/time";
import { opsWindowStartDate } from "@/domain/window";
import { SKU_PREORDER_REASON } from "@/domain/preorder-skus";

let db: DB;
let maya: Actor; // Operations Specialist
let priya: Actor; // Logistics
let sara: Actor; // Customer Service
const userOf = (a: Actor, email: string) => ({ id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds });
const signIn = (a: Actor, email = "x@demo.local") => {
  h.user = userOf(a, email);
};
const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.append(k, v);
  return f;
};
const today = () => localDate(new Date(), OPS_TZ);

beforeAll(async () => {
  db = await demoDb();
  maya = await actorFor(db, "ops@demo.local");
  priya = await actorFor(db, "dispatch@demo.local");
  sara = await actorFor(db, "cs@demo.local");
});
beforeEach(() => {
  h.user = null;
  revalidatePath.mockClear();
});

const preordersPage = async (sp: Record<string, string> = {}) => renderToStaticMarkup((await PreordersPage({ searchParams: Promise.resolve(sp) })) as never);
const podPage = async (sp: Record<string, string> = {}) => renderToStaticMarkup((await PodPage({ searchParams: Promise.resolve(sp) })) as never);

describe("format helpers", () => {
  it("days, dates and store names in plain words", () => {
    expect(dayText("2026-12-17")).toBe("17 Dec 2026");
    expect(dayText(null)).toBe("—");
    expect(daysText(0)).toBe("under a day");
    expect(daysText(1)).toBe("1 day");
    expect(daysText(12)).toBe("12 days");
    expect(storeName({ id: "ksa", countryLabel: "Saudi" })).toBe("Saudi (KSA)");
    expect(storeName({ id: "me" })).toBe("ME");
  });
});

describe("pre-order actions", () => {
  let sku: string;
  let markId: string;

  it("Add SKU: Logistics is refused; the Operations Specialist marks a SKU, and again updates it", async () => {
    const obs = await obligations(db, "ksa", "#1016");
    sku = obs.find((o) => o.status === "ready")!.componentSku;

    signIn(priya);
    expect(await addPreorderSkuAction(null, fd({ sku, store: "ksa" }))).toEqual({ ok: false, message: "You do not have permission for this action." });

    signIn(maya);
    expect(await addPreorderSkuAction(null, fd({ sku: "bad sku!", store: "ksa" }))).toMatchObject({ ok: false, message: expect.stringMatching(/Enter a SKU/) });
    expect(await addPreorderSkuAction(null, fd({ sku: sku.toLowerCase(), store: "ksa", eta: "2026-12-01", note: "Container late" }))).toEqual({ ok: true, message: "SKU marked as pre-order" });
    expect(revalidatePath).toHaveBeenCalledWith("/preorders", "layout");
    expect(await addPreorderSkuAction(null, fd({ sku, store: "ksa", eta: "2026-12-01", note: "<b>Container</b> late" }))).toEqual({ ok: true, message: "Pre-order SKU updated" });
    const marks = await db.select().from(s.preorderSkus).where(eq(s.preorderSkus.sku, sku.toUpperCase()));
    expect(marks).toHaveLength(1);
    markId = marks[0].id;
    const held = await heldOrdersBySku(db, maya);
    expect(held.find((g) => g.sku === sku.toUpperCase())?.orders.some((o) => o.orderNumber === "#1016" && o.source === "sku")).toBe(true);
  });

  it("Edit ETA: plain errors for a bad date or an unknown marking", async () => {
    signIn(maya);
    expect(await updatePreorderSkuEtaAction(null, fd({ id: markId, eta: "2026-02-30" }))).toMatchObject({ ok: false, message: expect.stringMatching(/ETA must be a date/) });
    expect(await updatePreorderSkuEtaAction(null, fd({ id: "nope", eta: "" }))).toEqual({ ok: false, message: "Pre-order SKU not found." });
    signIn(sara);
    expect(await updatePreorderSkuEtaAction(null, fd({ id: markId, eta: "2026-12-30" }))).toMatchObject({ ok: false, message: "You do not have permission for this action." });
  });

  it("the page: Operations Specialist sees the marking, ETA passed, the held order and every action; text is escaped", async () => {
    signIn(maya);
    const html = await preordersPage();
    expect(html).toContain("Pre-order SKUs");
    expect(html).toContain(sku.toUpperCase());
    expect(html).toContain("ETA passed"); // 1 Dec 2026 is before the demo's today
    expect(html).toContain("Mark as pre-order");
    expect(html).toContain("Edit ETA");
    expect(html).toContain("Release order");
    expect(html).toMatch(/>Release<span class="sr-only">/);
    expect(html).toContain("Orders held as pre-order");
    expect(html).toContain("show as stuck in the funnel until they are released");
    expect(html).toContain("Shopify pre-order");
    expect(html).toContain("SKU marked pre-order");
    const o = await order(db, "ksa", "#1016");
    expect(html).toContain(`href="/orders/${o.id}"`);
    expect(html).toContain("&lt;b&gt;Container&lt;/b&gt; late");
    expect(html).not.toContain("<b>Container</b>");
    expect(html).toContain('<option value="all">All stores</option>');
  });

  it("the page: read-only without preorder.release; a one-store user cannot mark for all stores or edit another store", async () => {
    signIn(sara);
    const ro = await preordersPage();
    expect(ro).toContain(sku.toUpperCase());
    expect(ro).toContain("Orders held as pre-order");
    expect(ro).not.toContain("Mark as pre-order");
    expect(ro).not.toContain("Edit ETA");
    expect(ro).not.toContain("Release order");
    expect(ro).toContain("can add, change or release them");

    signIn({ ...maya, storeIds: ["me"] });
    const me = await preordersPage();
    expect(me).toContain("Mark as pre-order");
    expect(me).not.toContain('<option value="all">All stores</option>');
    expect(me).not.toContain("&lt;b&gt;Container"); // the KSA marking is outside this user's stores
  });

  it("Release order: one order's held items of a SKU; refused for Logistics, bad input and another store", async () => {
    const o = await order(db, "ksa", "#1016");
    signIn(priya);
    expect(await releaseHeldOrderAction(null, fd({ orderId: o.id, sku }))).toEqual({ ok: false, message: "You do not have permission for this action." });
    signIn(maya);
    expect(await releaseHeldOrderAction(null, fd({ orderId: "x", sku }))).toEqual({ ok: false, message: "Order not found." });
    expect(await releaseHeldOrderAction(null, fd({ orderId: o.id, sku: "bad sku!" }))).toMatchObject({ ok: false, message: expect.stringMatching(/Enter a SKU/) });
    signIn({ ...maya, storeIds: ["me"] });
    expect(await releaseHeldOrderAction(null, fd({ orderId: o.id, sku }))).toEqual({ ok: false, message: "Order not found." });

    signIn(maya);
    const r = await releaseHeldOrderAction(null, fd({ orderId: o.id, sku: sku.toLowerCase() }));
    expect(r).toMatchObject({ ok: true, message: expect.stringContaining("Order #1016 released") });
    expect(revalidatePath).toHaveBeenCalledWith("/funnel", "layout");
    const pre = await db
      .select({ status: s.preorders.reservationStatus, reason: s.preorders.reason })
      .from(s.preorders)
      .innerJoin(s.obligations, eq(s.obligations.id, s.preorders.obligationId))
      .where(and(eq(s.obligations.orderId, o.id), eq(s.obligations.componentSku, sku)));
    expect(pre.length).toBeGreaterThan(0);
    expect(pre.every((p) => p.status === "released" && p.reason === SKU_PREORDER_REASON)).toBe(true);
    // The SKU stays marked, and the person's release is not overridden.
    expect((await heldOrdersBySku(db, maya)).find((g) => g.sku === sku.toUpperCase())?.orders.some((x) => x.orderId === o.id) ?? false).toBe(false);
    expect(await releaseHeldOrderAction(null, fd({ orderId: o.id, sku }))).toMatchObject({ ok: false, message: expect.stringMatching(/^Nothing of .* is held on order #1016/) });
    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "preorder_release"));
    expect(audits.length).toBeGreaterThan(0);
  });

  it("Release order works for a Shopify pre-order line", async () => {
    signIn(maya);
    const held = await heldOrdersBySku(db, maya);
    const g = held.find((x) => x.orders.some((o) => o.source === "shopify"))!;
    const target = g.orders.find((o) => o.source === "shopify")!;
    const r = await releaseHeldOrderAction(null, fd({ orderId: target.orderId, sku: g.sku }));
    expect(r?.ok).toBe(true);
    const after = await heldOrdersBySku(db, maya);
    expect(after.find((x) => x.sku === g.sku)?.orders.some((o) => o.orderId === target.orderId) ?? false).toBe(false);
  });

  it("Release SKU ends the marking; releasing again is refused", async () => {
    signIn(maya);
    expect(await releasePreorderSkuAction(null, fd({ id: markId }))).toMatchObject({ ok: true, message: expect.stringMatching(/^Released – /) });
    expect(await releasePreorderSkuAction(null, fd({ id: markId }))).toEqual({ ok: false, message: "This SKU was already released." });
    const html = await preordersPage();
    expect(html).not.toContain(`>${sku.toUpperCase()}<`);
    const withReleased = await preordersPage({ released: "1" });
    expect(withReleased).toContain(sku.toUpperCase());
    expect(withReleased).toContain("Released ");
    expect(withReleased).toContain("Hide released SKUs");
  });
});

describe("POD page", () => {
  it("form state: last 7 days by default, the user's stores, the fulfilled basis, a download link", () => {
    const now = new Date();
    const st = podPageState({}, { now, storeIds: ["me", "ksa"] });
    expect(st.values).toEqual({ from: addDays(today(), -(POD_DEFAULT_DAYS - 1)), to: today(), store: "all", basis: "fulfilled" });
    expect(st.minDate).toBe(opsWindowStartDate(now));
    expect(st.maxDate).toBe(today());
    expect(st.error).toBeNull();
    expect(st.storeId).toBeNull();
    expect(st.downloadHref).toBe(`/api/exports/pod?from=${st.values.from}&to=${today()}&store=all&basis=fulfilled`);

    // The store switcher's store is the default; a store outside the user's scope is ignored.
    expect(podPageState({}, { now, storeIds: ["me", "ksa"], defaultStore: "ksa" }).values.store).toBe("ksa");
    expect(podPageState({ store: "xyz" }, { now, storeIds: ["me", "ksa"] }).values.store).toBe("all");
    const one = podPageState({ store: "all" }, { now, storeIds: ["ksa"] });
    expect(one.values.store).toBe("ksa");
    expect(one.storeId).toBe("ksa");
    expect(podPageState({ store: "me" }, { now, storeIds: ["ksa"] }).values.store).toBe("ksa");
    expect(podPageState({ basis: "delivered", store: "me" }, { now, storeIds: ["me", "ksa"] }).downloadHref).toContain("store=me&basis=delivered");
  });

  it("form state: a bad range or basis gives a plain message and no download", () => {
    const now = new Date();
    const cases: [Record<string, string>, RegExp][] = [
      [{ from: today(), to: addDays(today(), -1) }, /on or before/],
      [{ from: addDays(opsWindowStartDate(now), -1), to: today() }, /on or after/],
      [{ from: today(), to: addDays(today(), 1) }, /cannot be after today/],
      [{ from: "2026-13-01", to: today() }, /start date/],
      [{ basis: "shipped" }, /fulfilled date or delivered date/],
    ];
    for (const [sp, msg] of cases) {
      const st = podPageState(sp, { now, storeIds: ["me", "ksa"] });
      expect(st.error).toMatch(msg);
      expect(st.downloadHref).toBeNull();
    }
  });

  it("refuses roles without docs.download", async () => {
    signIn(sara);
    const el = await PodPage({ searchParams: Promise.resolve({}) });
    expect((el as { type: unknown }).type).toBe(Forbidden);
  });

  it("previews the first 20 rows with the total and links to the Excel download", async () => {
    signIn(priya);
    const from = opsWindowStartDate(new Date());
    const all = await podRows(db, { from, to: today(), storeIds: priya.storeIds });
    expect(all.length).toBeGreaterThan(0);
    const html = await podPage({ from, to: today(), store: "all", basis: "fulfilled" });
    expect(html).toContain("Download Excel");
    expect(html).toContain(`href="/api/exports/pod?from=${from}&amp;to=${today()}&amp;store=all&amp;basis=fulfilled"`);
    expect(html).toContain(`Showing ${Math.min(20, all.length)} of ${all.length} ${all.length === 1 ? "row" : "rows"}`);
    expect(html).toContain(all[0].awb.replace(/&/g, "&amp;"));
    expect(html).toMatch(/<option value="all"[^>]*>All my stores<\/option>/);
    expect(html).toContain(`min="${from}"`);
    expect(html).toContain(`max="${today()}"`);
    // No customer data: the preview shows AWB, quantity, SKU and order number only.
    const [o] = await db.select().from(s.orders).limit(1);
    expect(o).toBeTruthy();
    expect(html).not.toMatch(/@demo\.local|\+971|\+966/);
  });

  it("an empty range says so, and a bad range shows the message without a download", async () => {
    signIn(priya);
    const from = opsWindowStartDate(new Date());
    let emptyDay: string | null = null;
    for (let d = from; d <= today() && !emptyDay; d = addDays(d, 1)) {
      if (!(await podRows(db, { from: d, to: d, storeIds: priya.storeIds, basis: "delivered" })).length) emptyDay = d;
    }
    expect(emptyDay).not.toBeNull();
    const empty = await podPage({ from: emptyDay!, to: emptyDay!, basis: "delivered" });
    expect(empty).toContain("No AWBs with a delivered date");
    expect(empty).not.toContain("Download Excel");

    const bad = await podPage({ from: today(), to: from });
    expect(bad).toContain('role="alert"');
    expect(bad).toContain("The start date must be on or before the end date.");
    expect(bad).not.toContain("Download Excel");
  });
});
