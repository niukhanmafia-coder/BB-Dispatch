/**
 * The pivot's app shell and Settings (docs/PIVOT.md "Navigation", "Removed"): the old
 * addresses lead to Settings, Shopify "Connect store" comes back to Settings, the status
 * mapping list shows the codes still to map, and the order page shows its board column.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import type { DB } from "@/db/client";
import { ANCHOR, actorFor, demoDb, order, schema as s } from "./helpers";
import { ForbiddenError } from "@/auth/rbac";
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
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn(), delete: vi.fn() }), headers: async () => new Headers() }));

import { settingsPath } from "@/lib/settings-redirect";
import SourcesRedirect from "@/app/(app)/sources/page";
import AdminRedirect from "@/app/(app)/admin/page";
import { GET as connectGET } from "@/app/api/shopify/connect/route";
import { GET as callbackGET } from "@/app/api/shopify/callback/route";
import { MAPPABLE_STATUSES, STATUS_BOARD_EFFECT, statusCodeOverview, statusRowRank, unmappedStatusCodes } from "@/services/settings";
import { EXCEPTION_STATUSES } from "@/domain/handover";
import { setStatusMapping } from "@/services/actions";
import { orderSummary } from "@/services/board";
import { KANBAN_STAGES } from "@/domain/kanban";

let db: DB;
let lena: Actor; // Admin / Owner
let maya: Actor; // Operations Specialist
const userOf = async (email: string) => {
  const a = await actorFor(db, email);
  return { id: a.id!, email, name: a.name, role: a.role, storeIds: a.storeIds };
};

beforeAll(async () => {
  db = await demoDb();
  lena = await actorFor(db, "lead@demo.local");
  maya = await actorFor(db, "ops@demo.local");
});
beforeEach(() => {
  h.user = null;
});

/** The URL a server-side redirect() pointed at (Next throws it as an error with a digest). */
async function redirectedTo(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    const digest = String((e as { digest?: string }).digest ?? "");
    const m = digest.match(/^NEXT_REDIRECT;[^;]*;([^;]+);/);
    if (m) return m[1];
    throw e;
  }
  throw new Error("no redirect");
}

describe("old addresses lead to Settings", () => {
  it("settingsPath keeps only the Connect store result codes and picks the section", () => {
    expect(settingsPath({}, "connections")).toBe("/settings#connections");
    expect(settingsPath({ shopify: "connected", store: "ksa" }, "connections")).toBe("/settings?shopify=connected&store=ksa#shopify-stores");
    // Free text and other parameters are dropped, never echoed.
    expect(settingsPath({ shopify: "<script>", q: "x", tab: "users" }, "users")).toBe("/settings#users");
    expect(settingsPath({ shopify: ["denied", "x"] }, "users")).toBe("/settings?shopify=denied#shopify-stores");
  });

  it("/sources and /admin redirect to /settings", async () => {
    expect(await redirectedTo(() => SourcesRedirect({ searchParams: Promise.resolve({ shopify: "connected", store: "me" }) }))).toBe("/settings?shopify=connected&store=me#shopify-stores");
    expect(await redirectedTo(() => SourcesRedirect({ searchParams: Promise.resolve({}) }))).toBe("/settings#connections");
    expect(await redirectedTo(() => AdminRedirect({ searchParams: Promise.resolve({}) }))).toBe("/settings#users");
  });

  it("Shopify Connect store and its callback come back to /settings#shopify-stores", async () => {
    h.user = await userOf("lead@demo.local");
    // A click from elsewhere is refused before anything happens.
    const r1 = await connectGET(new NextRequest("http://localhost:3000/api/shopify/connect?store=me"));
    expect(r1.status).toBe(303);
    expect(new URL(r1.headers.get("location")!).pathname).toBe("/settings");
    expect(r1.headers.get("location")).toMatch(/\/settings\?shopify=use_button#shopify-stores$/);
    // A callback without the state cookie ends on Settings with a fixed result code.
    const r2 = await callbackGET(new NextRequest("http://localhost:3000/api/shopify/callback?shop=x.myshopify.com&code=abc&state=zzz&hmac=00"));
    expect(r2.status).toBe(303);
    const loc = new URL(r2.headers.get("location")!);
    expect(loc.pathname).toBe("/settings");
    expect(loc.hash).toBe("#shopify-stores");
    expect(loc.searchParams.get("shopify")).toMatch(/^[a-z_]+$/);
    expect(r2.headers.get("location")).not.toContain("abc");
    // Signed out: to the sign-in page.
    h.user = null;
    const r3 = await callbackGET(new NextRequest("http://localhost:3000/api/shopify/callback?code=abc"));
    expect(new URL(r3.headers.get("location")!).pathname).toBe("/login");
  });

  it("no route of the removed pages is left", async () => {
    const { existsSync } = await import("node:fs");
    for (const p of ["overview", "needs-action", "queue", "washers", "review", "batches", "docs", "weekly", "team", "search", "openclaw", "alex"]) {
      expect(existsSync(`src/app/(app)/${p}`), p).toBe(false);
    }
    expect(existsSync("src/app/(app)/orders/[id]/page.tsx")).toBe(true);
    expect(existsSync("src/app/(app)/settings/page.tsx")).toBe(true);
  });
});

describe("status mappings", () => {
  it("every status has a board effect; carrier problems go to Exception", () => {
    for (const st of MAPPABLE_STATUSES) expect(STATUS_BOARD_EFFECT[st]).toBeTruthy();
    for (const st of EXCEPTION_STATUSES) expect(STATUS_BOARD_EFFECT[st]).toBe("Exception");
    expect(STATUS_BOARD_EFFECT.notification).toBe("No change");
  });

  it("lists the codes still to map with the carrier's words and how often they were seen, for the Admin / Owner only", async () => {
    const [parcel] = await db.select().from(s.parcels).where(eq(s.parcels.carrierAccountId, "smsa-uae")).limit(1);
    expect(parcel).toBeTruthy();
    const code = "ZZ_TEST_HELD";
    await db.insert(s.carrierEvents).values([
      { parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-um-1", rawCode: code, rawDescription: "Shipment held at   facility", mappedStatus: "unknown", occurredAt: new Date(ANCHOR.getTime() - 7200_000) },
      { parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-um-2", rawCode: code, rawDescription: "Shipment held, call consignee", mappedStatus: "unknown", occurredAt: new Date(ANCHOR.getTime() - 3600_000) },
    ]);
    await db.insert(s.reviewCases).values({ type: "unmapped_status", severity: "medium", parcelId: parcel.id, title: `Unmapped SMSA status code "${code}"`, details: { carrier: "smsa", rawCode: code, awb: parcel.awb }, cause: "unmapped_status:smsa", ownerRole: "admin", dedupeKey: `unmapped:smsa:${code}` } as never);

    await expect(unmappedStatusCodes(db, maya)).rejects.toBeInstanceOf(ForbiddenError);
    const list = await unmappedStatusCodes(db, lena);
    const row = list.find((u) => u.rawCode === code);
    expect(row).toMatchObject({ carrier: "smsa", events: 2, description: "Shipment held, call consignee" });
    // Codes and carrier wording only: no order number or AWB in the list.
    expect(JSON.stringify(row)).not.toContain(parcel.awb);

    // Mapping it resolves the check and removes it from the list.
    await setStatusMapping(db, lena, { carrier: "smsa", rawCode: code, mappedStatus: "exception", verified: true, source: "SMSA status list (test)" });
    expect((await unmappedStatusCodes(db, lena)).some((u) => u.rawCode === code)).toBe(false);
  });

  it("the Settings page lists the code to map with a form for it", async () => {
    const [parcel] = await db.select().from(s.parcels).where(eq(s.parcels.carrierAccountId, "smsa-uae")).limit(1);
    const code = "ZZ_TEST_RTS";
    await db.insert(s.carrierEvents).values({ parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-um-3", rawCode: code, rawDescription: "Return <b>to</b> shipper", mappedStatus: "unknown", occurredAt: ANCHOR });
    await db.insert(s.reviewCases).values({ type: "unmapped_status", severity: "medium", parcelId: parcel.id, title: "x", details: { carrier: "smsa", rawCode: code, awb: parcel.awb }, cause: "unmapped_status:smsa", ownerRole: "admin", dedupeKey: `unmapped:smsa:${code}` } as never);
    h.user = await userOf("lead@demo.local");
    const { default: SettingsPage } = await import("@/app/(app)/settings/page");
    const html = renderToStaticMarkup((await SettingsPage({ searchParams: Promise.resolve({ shopify: "connected", store: "me" }) })) as never);
    for (const id of ["connections", "shopify-stores", "credentials", "mappings", "users", "tokens", "catalog"]) expect(html, id).toContain(`id="${id}"`);
    expect(html).toContain(code);
    // The carrier's text is shown as text, never as markup.
    expect(html).toContain("Return &lt;b&gt;to&lt;/b&gt; shipper");
    expect(html).toContain('name="rawCode" value="ZZ_TEST_RTS"');
    // The Connect store result shows its fixed message, never the query text.
    const { CONNECT_MESSAGES } = await import("@/services/shopify-connect");
    expect(html).toContain(CONNECT_MESSAGES.connected.replace(/'/g, "&#x27;").slice(0, 30));
  });

  it("the status code list shows every code with the carrier's words and scan counts, unmapped first, then unverified", async () => {
    const [parcel] = await db.select().from(s.parcels).where(eq(s.parcels.carrierAccountId, "smsa-uae")).limit(1);
    await db.insert(s.carrierEvents).values([
      { parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-ov-1", rawCode: "ZZ_OV_NEW", rawDescription: "Shipment Received at SMSA Sorting Facility", mappedStatus: "unknown", occurredAt: ANCHOR },
      { parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-ov-2", rawCode: "zz_ov_new", rawDescription: null, mappedStatus: "unknown", occurredAt: new Date(ANCHOR.getTime() - 60_000) },
    ]);
    await db.insert(s.statusMappings).values({ carrier: "smsa", rawCode: "ZZ_OV_UNVERIFIED", mappedStatus: "in_transit", verified: false, source: "test" });
    const rows = await statusCodeOverview(db);
    const ranks = rows.map(statusRowRank);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    const fresh = rows.find((r) => r.rawCode === "ZZ_OV_NEW")!;
    expect(fresh).toMatchObject({ carrier: "smsa", events: 2, parcels: 1, description: "Shipment Received at SMSA Sorting Facility", mapping: null });
    expect(JSON.stringify(fresh)).not.toContain(parcel.awb);
    expect(rows.find((r) => r.rawCode === "ZZ_OV_UNVERIFIED")?.mapping).toMatchObject({ mappedStatus: "in_transit", verified: false });
    h.user = await userOf("lead@demo.local");
    const { default: SettingsPage } = await import("@/app/(app)/settings/page");
    const html = renderToStaticMarkup((await SettingsPage({ searchParams: Promise.resolve({}) })) as never);
    expect(html).toContain("All status codes");
    expect(html.indexOf("ZZ_OV_NEW")).toBeLessThan(html.lastIndexOf("ZZ_OV_UNVERIFIED"));
    expect(html).toContain("Verify / edit");
    // No automatic tick recorded in this database: the warning shows.
    expect(html).toContain("No automatic sync has run in the last 30 minutes");
    await db.insert(s.schedulerTicks).values({ via: "key:supabase-pg-cron", finishedAt: new Date(), jobsRun: 2, ms: 4000 });
    const html2 = renderToStaticMarkup((await SettingsPage({ searchParams: Promise.resolve({}) })) as never);
    expect(html2).toContain("Last automatic sync:");
    expect(html2).not.toContain("No automatic sync has run");
  });

  it("the Operations Specialist sees connections and mappings, but no users, tokens or credentials", async () => {
    h.user = await userOf("ops@demo.local");
    const { default: SettingsPage } = await import("@/app/(app)/settings/page");
    const html = renderToStaticMarkup((await SettingsPage({ searchParams: Promise.resolve({}) })) as never);
    expect(html).toContain('id="connections"');
    expect(html).toContain('id="mappings"');
    for (const id of ["users", "tokens", "credentials", "catalog"]) expect(html, id).not.toContain(`id="${id}"`);
  });
});

describe("order page", () => {
  it("the order summary carries the board column", async () => {
    const o = await order(db, "me", "#1026");
    const sum = await orderSummary(db, maya, o.id, ANCHOR);
    expect(sum?.board).toBeTruthy();
    expect(KANBAN_STAGES).toContain(sum!.board!.stage);
  });

  it("shows the board column and ALEX's files only to roles with ALEX; Logistics gets no ALEX section", async () => {
    const { default: OrderPage } = await import("@/app/(app)/orders/[id]/page");
    const o = await order(db, "ksa", "#1016");
    const render = async (email: string) => {
      h.user = await userOf(email);
      return renderToStaticMarkup((await OrderPage({ params: Promise.resolve({ id: o.id }) })) as never);
    };
    const ops = await render("ops@demo.local");
    expect(ops).toContain("Board: ");
    expect(ops).toContain("Files from ALEX");
    expect(ops).toContain("Order lines");
    const logistics = await render("dispatch@demo.local");
    expect(logistics).toContain("Board: ");
    expect(logistics).not.toContain("Files from ALEX");
    expect(logistics).not.toMatch(/ALEX \(OpenClaw\)/);
    // Links back go to the board, never to a removed page.
    expect(ops).not.toMatch(/href="\/(queue|review|needs-action|openclaw|alex|sources|admin)\b/);
  });
});
