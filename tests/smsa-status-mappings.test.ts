/**
 * SMSA status mappings from live tracking (release 0012) and the re-derivation of stored scans
 * and parcels when mappings change. PGlite + mocked SMSA; no network.
 *
 *  - the migration and the seed list the same codes (no drift);
 *  - the migration on a production-like database (old unverified guesses, every scan stored as
 *    "unknown", every parcel "booked"): mappings added, admin choices kept, guesses removed,
 *    scans re-mapped, unmapped checks closed, a reconcile queued that moves the parcels;
 *  - DL → delivered, PU → handover, failed attempts / holds → Exception, notifications never move;
 *  - out-of-band mapping changes reach stored scans on the next carrier sync (bounded, resumable);
 *  - the board follows; delivered parcels stop being tracked; status-list trouble does not block
 *    tracking; new carrier rounds are spaced; unfinished rounds keep the schedule ticking.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { actorFor, ANCHOR, demoDb, freshDb, schema as s } from "./helpers";
import { bootstrapConfig } from "@/services/bootstrap";
import { LIVE_STATUS_MAPPINGS } from "@/fixtures/network";
import { SMSA_NEVER_OBSERVED_GUESSES, SMSA_STATUS_CODES, smsaMappingSource, smsaStatusMappings } from "@/domain/smsa-status-codes";
import { derivePhysical, mapCarrierStatus, type EventFact } from "@/domain/handover";
import { applyStatusMappings } from "@/sync/writer";
import { reconcile } from "@/reconcile/engine";
import { runCarrierSync } from "@/sync/engine";
import { SmsaSource } from "@/adapters/smsa/adapter";
import { syncPassInProgress } from "@/services/sync";
import { setStatusMapping } from "@/services/actions";
import { loadKanban } from "@/services/kanban";
import { workOnce } from "@/worker/jobs";

const MIGRATION = readFileSync(join(process.cwd(), "drizzle/0012_smsa_status_mappings.sql"), "utf8");
const H = 3_600_000;
const DAY = 24 * H;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The live seeds of earlier releases: what production has today. */
const OLD_LIVE_SEEDS = [
  { carrier: "smsa" as const, rawCode: "BLANK", mappedStatus: "label_created" as const, verified: false, source: "Third-party SMSA client: blank ScanType = 'Shipment Is Not Received Yet From Shipper'" },
  { carrier: "smsa" as const, rawCode: "DEX09", mappedStatus: "delivered" as const, verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa" as const, rawCode: "POD", mappedStatus: "delivered" as const, verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa" as const, rawCode: "RTO", mappedStatus: "returned" as const, verified: false, source: "Third-party SMSA client (return in progress)" },
  { carrier: "smsa" as const, rawCode: "DEX14", mappedStatus: "returned" as const, verified: false, source: "Third-party SMSA client (return in progress)" },
  { carrier: "smsa" as const, rawCode: "RTS", mappedStatus: "returned" as const, verified: false, source: "Third-party SMSA client (return completed)" },
  { carrier: "smsa" as const, rawCode: "SMS", mappedStatus: "notification" as const, verified: false, source: "Third-party SMSA client" },
  { carrier: "smsa" as const, rawCode: "ADV", mappedStatus: "notification" as const, verified: false, source: "Third-party SMSA client" },
];

async function runMigrationSql(db: DB) {
  for (const stmt of MIGRATION.split("--> statement-breakpoint")) if (stmt.trim()) await db.execute(sql.raw(stmt));
}

const mappingRows = () => smsaStatusMappings().map((m) => ({ rawCode: m.rawCode, mappedStatus: m.mappedStatus, verified: m.verified }));

function ev(code: string, at: number, i = 0): EventFact {
  const m = mapCarrierStatus(mappingRows(), code);
  return { id: `e-${code}-${i}`, mappedStatus: m.mappedStatus, mappingVerified: m.verified, occurredAt: new Date(at), rawCode: code };
}

// ---------------------------------------------------------------- the list

describe("SMSA code list", () => {
  it("the migration lists exactly the codes, statuses, verified flags and sources of the seed list", () => {
    const re = /\('smsa', '([^']+)', '([a-z_]+)', (true|false), '((?:[^']|'')*)', '((?:[^']|'')*)'\)/g;
    const inSql = [...MIGRATION.matchAll(re)].map((m) => ({ code: m[1], status: m[2], verified: m[3] === "true", source: m[4].replace(/''/g, "'"), note: m[5].replace(/''/g, "'") }));
    expect(inSql).toEqual(SMSA_STATUS_CODES.map((c) => ({ code: c.code, status: c.status, verified: c.verified, source: smsaMappingSource(c), note: c.note })));
    expect(new Set(inSql.map((x) => x.code)).size).toBe(inSql.length);
  });

  it("fresh live databases are seeded with the same rows; never-observed guesses are gone from the seeds", () => {
    const smsa = LIVE_STATUS_MAPPINGS.filter((m) => m.carrier === "smsa");
    expect(smsa.map((m) => [m.rawCode, m.mappedStatus, m.verified])).toEqual(SMSA_STATUS_CODES.map((c) => [c.code, c.status, c.verified]));
    for (const g of SMSA_NEVER_OBSERVED_GUESSES) expect(smsa.some((m) => m.rawCode === g)).toBe(false);
    // Every code observed in production is mapped; only the ambiguous retail code is left unverified.
    const observed = "HIP HOP OD SOP PU DL AF ST77 IC CR ADV BTRO BTRI DEX03-1 RTI SMS ADVH DEX84 DEX03-16 DEX17 DEX29 VEX03-2 DEX03-10 UTI BLANK DEX03-2 DEX03-4 ST60-5 DEX42 DEX14 RTOPS PUX43 DEX07-8 ST50 DEX08 RTS".split(" ");
    for (const c of observed) expect(mapCarrierStatus(mappingRows(), c).known, c).toBe(true);
    expect(SMSA_STATUS_CODES.filter((c) => !c.verified).map((c) => c.code)).toEqual(["RTOPS"]);
  });
});

// ---------------------------------------------------------------- domain rules

describe("parcel state from SMSA scans", () => {
  const t0 = Date.UTC(2026, 11, 1, 6);
  it("PU establishes handover; DL is delivered with its time", () => {
    const d = derivePhysical([ev("PU", t0), ev("SOP", t0 + H), ev("HIP", t0 + 2 * H), ev("HOP", t0 + 3 * H), ev("AF", t0 + 20 * H), ev("OD", t0 + 22 * H), ev("DL", t0 + 25 * H)]);
    expect(d).toMatchObject({ physicalState: "delivered", handoverAt: new Date(t0), handoverBasis: "carrier_scan", deliveredAt: new Date(t0 + 25 * H), exceptionOpen: false, unverifiedEventCount: 0 });
  });
  it("OD and DL with the same time: delivered whatever the row order", () => {
    for (const evs of [[ev("OD", t0), ev("DL", t0)], [ev("DL", t0), ev("OD", t0)]]) expect(derivePhysical(evs).physicalState).toBe("delivered");
  });
  it("a failed attempt opens the Exception; a later OD / DL clears it", () => {
    expect(derivePhysical([ev("PU", t0), ev("OD", t0 + H), ev("DEX03-1", t0 + 2 * H)])).toMatchObject({ physicalState: "delivery_failed", exceptionOpen: true, handoverAt: new Date(t0) });
    expect(derivePhysical([ev("PU", t0), ev("DEX03-1", t0 + 2 * H), ev("OD", t0 + 3 * H)])).toMatchObject({ physicalState: "out_for_delivery", exceptionOpen: false });
    expect(derivePhysical([ev("PU", t0), ev("RTI", t0 + 2 * H)]).exceptionOpen).toBe(true);
    expect(derivePhysical([ev("PU", t0), ev("RTS", t0 + 2 * H)])).toMatchObject({ physicalState: "returned", exceptionOpen: true });
  });
  it("holds and a cancelled AWB are Exceptions without a false handover", () => {
    expect(derivePhysical([ev("PU", t0), ev("IC", t0 + H), ev("ST60-5", t0 + 2 * H)])).toMatchObject({ physicalState: "exception", exceptionOpen: true });
    expect(derivePhysical([ev("BLANK", t0), ev("PUX43", t0 + H)])).toMatchObject({ physicalState: "exception", exceptionOpen: true, handoverAt: null });
    expect(derivePhysical([ev("PU", t0), ev("UTI", t0 + H)]).exceptionOpen).toBe(true);
  });
  it("notifications never move a parcel", () => {
    const base = [ev("PU", t0), ev("OD", t0 + H)];
    for (const code of ["SMS", "ADV", "ADVH", "DEX84", "VEX03-2"]) expect(derivePhysical([...base, ev(code, t0 + 2 * H)]), code).toMatchObject({ physicalState: "out_for_delivery", exceptionOpen: false });
    // On its own a notification is not a handover.
    expect(derivePhysical([ev("SMS", t0)])).toMatchObject({ physicalState: "booked", handoverAt: null });
  });
  it("BLANK is an AWB without pickup; the unverified retail code moves nothing", () => {
    expect(derivePhysical([ev("BLANK", t0)])).toMatchObject({ physicalState: "booked", handoverAt: null });
    expect(derivePhysical([ev("PU", t0), ev("RTI", t0 + H), ev("RTOPS", t0 + 2 * H)])).toMatchObject({ physicalState: "delivery_failed", unverifiedEventCount: 1 });
  });
});

// ---------------------------------------------------------------- migration on existing data

/** A live database as production has it today: old guesses, scans stored "unknown", parcels "booked". */
async function productionLike() {
  const db = await freshDb();
  await bootstrapConfig(db, { mode: "live" });
  await db.delete(s.statusMappings).where(eq(s.statusMappings.carrier, "smsa"));
  await db.insert(s.statusMappings).values(OLD_LIVE_SEEDS);
  // An admin already chose a mapping for HIP in Settings (audit entry, unverified) and verified OD.
  const [admin] = await db.insert(s.users).values({ email: "owner@test.local", name: "Owner", role: "admin", passwordHash: "x" }).returning({ id: s.users.id });
  await db.insert(s.statusMappings).values([
    { carrier: "smsa", rawCode: "HIP", mappedStatus: "exception", verified: false, source: "admin choice" },
    { carrier: "smsa", rawCode: "OD", mappedStatus: "out_for_delivery", verified: true, source: "admin verified", verifiedBy: admin.id, verifiedAt: new Date() },
  ]);
  await db.insert(s.auditLog).values({ actorUserId: admin.id, actorLabel: "Owner", action: "status_mapping", entityType: "status_mapping", entityId: "smsa:HIP" });
  const now = Date.now();
  const [order] = await db
    .insert(s.orders)
    .values({ storeId: "me", shopifyOrderId: "gid://shopify/Order/9001", orderNumber: "#9001", sourceCreatedAt: new Date(now - 10 * DAY), sourceUpdatedAt: new Date(now - 9 * DAY) })
    .returning({ id: s.orders.id });
  const scans: Record<string, string[]> = {
    "231000000001": ["PU", "HIP", "OD", "DL"],
    "231000000002": ["PU", "DEX03-1"],
    "231000000003": ["PU", "OD", "SMS"],
    "231000000004": ["BLANK"],
    "231000000005": ["PU", "ST60-5"],
  };
  const parcels = await db
    .insert(s.parcels)
    .values(Object.keys(scans).map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", orderId: order.id, storeId: "me", matchStatus: "matched" as const, matchBasis: "manual_review", source: "shopify_tracking" as const, lastTrackedAt: new Date(now - DAY) })))
    .returning({ id: s.parcels.id, awb: s.parcels.awb });
  const t0 = now - 8 * DAY;
  await db.insert(s.carrierEvents).values(
    parcels.flatMap((p) =>
      scans[p.awb].map((code, i) => ({ parcelId: p.id, carrierAccountId: "smsa-uae", awb: p.awb, dedupeKey: `${p.awb}:${code}:${i}`, rawCode: code, rawDescription: `desc ${code}`, mappedStatus: "unknown" as const, mappingVerified: false, occurredAt: new Date(t0 + i * 6 * H) })),
    ),
  );
  for (const code of ["DL", "PU", "ZZNEW"])
    await db.insert(s.reviewCases).values({ type: "unmapped_status", severity: "medium", title: `Unmapped SMSA status code "${code}"`, details: { carrier: "smsa", rawCode: code }, cause: "unmapped_status:smsa", ownerRole: "admin", dedupeKey: `unmapped:smsa:${code}` } as never);
  await reconcile(db);
  return { db, parcels, admin };
}

async function parcelState(db: DB, awb: string) {
  const [p] = await db.select().from(s.parcels).where(and(eq(s.parcels.carrierAccountId, "smsa-uae"), eq(s.parcels.awb, awb)));
  return p;
}

describe("migration 0012 on a production-like database", () => {
  it("adds the mappings, keeps admin choices, removes unused guesses, re-maps scans, closes checks and queues a reconcile that moves the parcels", async () => {
    const { db } = await productionLike();
    // Today: nothing moves.
    expect((await parcelState(db, "231000000001")).physicalState).toBe("booked");

    await runMigrationSql(db);

    const maps = new Map((await db.select().from(s.statusMappings).where(eq(s.statusMappings.carrier, "smsa"))).map((m) => [m.rawCode, m]));
    expect(maps.get("DL")).toMatchObject({ mappedStatus: "delivered", verified: true });
    expect(maps.get("DL")!.verifiedAt).not.toBeNull();
    expect(maps.get("PU")).toMatchObject({ mappedStatus: "picked_up", verified: true });
    // Old unverified seed rows nobody touched are replaced by the observed meaning.
    expect(maps.get("DEX14")).toMatchObject({ mappedStatus: "delivery_failed", verified: true });
    expect(maps.get("SMS")).toMatchObject({ mappedStatus: "notification", verified: true });
    expect(maps.get("BLANK")!.source).toContain("observed in live tracking");
    // Admin choices win: the audited HIP row and the admin-verified OD row are untouched.
    expect(maps.get("HIP")).toMatchObject({ mappedStatus: "exception", verified: false, source: "admin choice" });
    expect(maps.get("OD")).toMatchObject({ mappedStatus: "out_for_delivery", verified: true, source: "admin verified" });
    // Guesses never observed are gone; the unverified retail code is there but moves nothing.
    for (const g of SMSA_NEVER_OBSERVED_GUESSES) expect(maps.has(g), g).toBe(false);
    expect(maps.get("RTOPS")).toMatchObject({ mappedStatus: "delivered", verified: false });

    // Stored scans follow the mappings.
    const events = await db.select().from(s.carrierEvents);
    const dl = events.find((e) => e.rawCode === "DL")!;
    expect(dl).toMatchObject({ mappedStatus: "delivered", mappingVerified: true });
    expect(events.find((e) => e.rawCode === "HIP")).toMatchObject({ mappedStatus: "exception", mappingVerified: false });
    expect(events.some((e) => e.mappedStatus === "unknown")).toBe(false);

    // Unmapped checks for mapped codes are closed; a still-unknown code keeps its check.
    const cases = await db.select().from(s.reviewCases).where(eq(s.reviewCases.type, "unmapped_status"));
    expect(cases.filter((c) => c.status === "resolved").map((c) => c.dedupeKey).sort()).toEqual(["unmapped:smsa:DL", "unmapped:smsa:PU"]);
    expect(cases.find((c) => c.dedupeKey === "unmapped:smsa:ZZNEW")!.status).toBe("open");

    // A reconcile is queued; the tick runs it and every parcel is re-derived.
    const jobs = await db.select().from(s.jobs).where(eq(s.jobs.type, "reconcile"));
    expect(jobs.map((j) => [j.dedupeKey, j.status])).toEqual([["reconcile:0012_smsa_status_mappings", "queued"]]);
    expect(await workOnce(db, "test", { deadline: Date.now() + 50_000 })).toBe(true);
    expect((await db.select().from(s.jobs).where(eq(s.jobs.type, "reconcile")))[0].status).toBe("done");

    const delivered = await parcelState(db, "231000000001");
    expect(delivered).toMatchObject({ physicalState: "delivered", handoverBasis: "carrier_scan", exceptionOpen: false, latestEventCode: "DL" });
    expect(delivered.deliveredAt).not.toBeNull();
    expect(delivered.handoverAt!.getTime()).toBe(events.find((e) => e.parcelId === delivered.id && e.rawCode === "PU")!.occurredAt.getTime());
    expect(await parcelState(db, "231000000002")).toMatchObject({ physicalState: "delivery_failed", exceptionOpen: true });
    expect(await parcelState(db, "231000000003")).toMatchObject({ physicalState: "out_for_delivery", exceptionOpen: false });
    expect(await parcelState(db, "231000000004")).toMatchObject({ physicalState: "booked", handoverAt: null });
    expect(await parcelState(db, "231000000005")).toMatchObject({ physicalState: "exception", exceptionOpen: true });
    // Handover is audited by the reconcile (batched writes still audit).
    const audits = await db.select().from(s.auditLog).where(eq(s.auditLog.action, "handover_established"));
    expect(audits.length).toBe(4);

    // Idempotent: running it again changes no scan, and the code sync heals nothing more.
    await runMigrationSql(db);
    expect((await applyStatusMappings(db)).changed).toBe(0);
  });

  it("does nothing on an empty (fresh) database", async () => {
    const db = await freshDb();
    expect(await db.select().from(s.statusMappings)).toEqual([]);
    expect(await db.select().from(s.jobs)).toEqual([]);
  });
});

// ---------------------------------------------------------------- applyStatusMappings

describe("applyStatusMappings (out-of-band mapping changes)", () => {
  it("is batched, resumable by deadline and idempotent; codes without a mapping are left alone", async () => {
    const { db } = await productionLike();
    // A mapping changed outside Settings (e.g. SQL): only rows, no event re-map.
    await db.insert(s.statusMappings).values({ carrier: "smsa", rawCode: "DL", mappedStatus: "delivered", verified: true, source: "sql" });
    await db.insert(s.statusMappings).values({ carrier: "smsa", rawCode: "PU", mappedStatus: "picked_up", verified: true, source: "sql" });
    const [extra] = await db.select().from(s.parcels).limit(1);
    await db.insert(s.carrierEvents).values({ parcelId: extra.id, carrierAccountId: "smsa-uae", awb: extra.awb, dedupeKey: "zz-new", rawCode: "ZZNEW", mappedStatus: "unknown", occurredAt: new Date() });

    // A deadline already passed: nothing done, reported as not done.
    const clock = 1_000;
    const stopped = await applyStatusMappings(db, { carrier: "smsa", deadline: 1_000, clock: () => clock });
    expect(stopped).toMatchObject({ changed: 0, done: false });
    // The codes now have rows, so their "unmapped status" checks close even before any scan moves.
    expect(stopped.casesResolved).toBe(2);
    // Batches of 2: continues until every PU/DL scan is re-mapped.
    const r = await applyStatusMappings(db, { carrier: "smsa", batchSize: 2 });
    // Every stored scan whose code has a row: 4 PU, 1 DL, and HIP, 2 OD, SMS, BLANK (rows that
    // existed but whose scans were stored before them). DEX03-1 / ST60-5 / ZZNEW have no row.
    expect(r.changed).toBe(10);
    expect(r.done).toBe(true);
    expect(r.casesResolved).toBe(0);
    const zz = (await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.rawCode, "ZZNEW")))[0];
    expect(zz).toMatchObject({ mappedStatus: "unknown", mappingVerified: false });
    expect((await applyStatusMappings(db, { carrier: "smsa" })).changed).toBe(0);
  });

  it("the next carrier sync re-maps stored scans and the reconcile moves the parcel (DL → delivered)", async () => {
    const { db } = await productionLike();
    await db.insert(s.statusMappings).values(smsaStatusMappings()).onConflictDoNothing();
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/track/statuslookup")) return json([]);
      const batch = JSON.parse(String(init?.body)) as string[];
      return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: [] })));
    };
    const smsa = new SmsaSource({ connectionId: "smsa-uae", carrierAccountId: "smsa-uae", baseUrl: "https://smsa.test", apiKey: "k", endpointVerified: false, defaultTimezone: "Asia/Dubai", fetchImpl, sleep: async () => {} });
    const r = await runCarrierSync(db, smsa, { kind: "retry" });
    expect(r.notes.some((n) => /stored scan\(s\) re-mapped to the current status mappings$/.test(n))).toBe(true);
    await reconcile(db);
    expect((await parcelState(db, "231000000001")).physicalState).toBe("delivered");
  });

  it("Settings → Status mappings re-maps every stored scan of the carrier and resolves the check", async () => {
    const db = await demoDb();
    const lead = await actorFor(db, "lead@demo.local");
    const [parcel] = await db.select().from(s.parcels).where(eq(s.parcels.carrierAccountId, "smsa-uae")).limit(1);
    await db.insert(s.carrierEvents).values({ parcelId: parcel.id, carrierAccountId: "smsa-uae", awb: parcel.awb, dedupeKey: "t-zz-1", rawCode: "zzlower", mappedStatus: "unknown", occurredAt: ANCHOR });
    await setStatusMapping(db, lead, { carrier: "smsa", rawCode: "ZZLOWER", mappedStatus: "notification", verified: true, source: "SMSA status list (test)" });
    const [e] = await db.select().from(s.carrierEvents).where(eq(s.carrierEvents.dedupeKey, "t-zz-1"));
    expect(e).toMatchObject({ mappedStatus: "notification", mappingVerified: true });
  });
});

// ---------------------------------------------------------------- the board follows

describe("the board follows re-mapped scans", () => {
  it("an 'AWB created' ME order whose SMSA parcel has DL scans stored as unknown moves to Delivered once DL is mapped", async () => {
    const db = await demoDb();
    const lead = await actorFor(db, "lead@demo.local");
    const before = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    const awbCreated = before.columns.find((c) => c.stage === "awb_created")!.cards.filter((c) => c.type === "order" && c.awb);
    let target: { card: (typeof awbCreated)[number]; parcel: typeof s.parcels.$inferSelect } | null = null;
    for (const card of awbCreated) {
      const [p] = await db.select().from(s.parcels).where(and(eq(s.parcels.awb, card.awb!), inArray(s.parcels.carrierAccountId, ["smsa-uae", "smsa-ksa"]), eq(s.parcels.pieceId, "")));
      if (p) {
        target = { card, parcel: p };
        break;
      }
    }
    expect(target).not.toBeNull();
    const { parcel, card } = target!;
    const t = ANCHOR.getTime() - 3 * H;
    await db.insert(s.carrierEvents).values([
      { parcelId: parcel.id, carrierAccountId: parcel.carrierAccountId, awb: parcel.awb, dedupeKey: "board-pu", rawCode: "PU_LIVE", rawDescription: "Shipment Picked up from the shipper", mappedStatus: "unknown", occurredAt: new Date(t) },
      { parcelId: parcel.id, carrierAccountId: parcel.carrierAccountId, awb: parcel.awb, dedupeKey: "board-dl", rawCode: "DL", rawDescription: "Delivered", mappedStatus: "unknown", occurredAt: new Date(t + 2 * H) },
    ]);
    await reconcile(db, { now: ANCHOR });
    const still = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    expect(still.columns.flatMap((c) => c.cards).find((c) => c.id === card.id)?.stage).toBe("awb_created");

    await db.insert(s.statusMappings).values([
      { carrier: "smsa", rawCode: "PU_LIVE", mappedStatus: "picked_up", verified: true, source: "test" },
      { carrier: "smsa", rawCode: "DL", mappedStatus: "delivered", verified: true, source: "test" },
    ]).onConflictDoNothing();
    await applyStatusMappings(db, { carrier: "smsa" });
    await reconcile(db, { now: ANCHOR });
    const after = await loadKanban(db, lead, { now: ANCHOR, cardLimit: 10_000 });
    expect(after.columns.flatMap((c) => c.cards).find((c) => c.id === card.id)?.stage).toBe("delivered");
    const p = await db.select().from(s.parcels).where(eq(s.parcels.id, parcel.id));
    expect(p[0]).toMatchObject({ physicalState: "delivered", deliveredAt: new Date(t + 2 * H), handoverAt: new Date(t) });
  });
});

// ---------------------------------------------------------------- reconcile writes in batches

describe("reconcile writes a mass change in batches", () => {
  it("moves more parcels than one write batch (500) in one pass", async () => {
    const db = await freshDb();
    await bootstrapConfig(db, { mode: "live" });
    const n = 620;
    const parcels = await db
      .insert(s.parcels)
      .values(Array.from({ length: n }, (_, i) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb: `24${String(i).padStart(8, "0")}`, pieceId: "", source: "manual" as const })))
      .returning({ id: s.parcels.id, awb: s.parcels.awb });
    const at = new Date(Date.now() - 2 * DAY);
    await db.insert(s.carrierEvents).values(parcels.map((p) => ({ parcelId: p.id, carrierAccountId: "smsa-uae", awb: p.awb, dedupeKey: `${p.awb}:DL`, rawCode: "DL", mappedStatus: "delivered" as const, mappingVerified: true, occurredAt: at })));
    await reconcile(db);
    const rows = await db.select({ st: s.parcels.physicalState, d: s.parcels.deliveredAt, h: s.parcels.handoverAt, code: s.parcels.latestEventCode }).from(s.parcels);
    expect(rows.length).toBe(n);
    expect(rows.every((r) => r.st === "delivered" && r.d?.getTime() === at.getTime() && r.h?.getTime() === at.getTime() && r.code === "DL")).toBe(true);
    expect((await db.select().from(s.auditLog).where(eq(s.auditLog.action, "handover_established"))).length).toBe(n);
  });
});

// ---------------------------------------------------------------- carrier sync coverage

describe("SMSA carrier sync with live codes", () => {
  let db: DB;
  let asked: string[][];
  let lookup: () => Response;
  const scansFor: Record<string, { ScanType: string; ScanDescription: string; ScanDateTime: string }[]> = {};
  const smsa = () =>
    new SmsaSource({
      connectionId: "smsa-uae",
      carrierAccountId: "smsa-uae",
      baseUrl: "https://smsa.test",
      apiKey: "k",
      endpointVerified: false,
      defaultTimezone: "Asia/Dubai",
      sleep: async () => {},
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.endsWith("/api/track/statuslookup")) return lookup();
        const batch = JSON.parse(String(init?.body)) as string[];
        asked.push(batch);
        return json(batch.map((a) => ({ AWB: a, Reference: null, Pieces: 1, Scans: scansFor[a] ?? [] })));
      },
    });
  const iso = (ms: number) => new Date(ms).toISOString();

  beforeEach(async () => {
    db = await freshDb();
    await bootstrapConfig(db, { mode: "live" });
    asked = [];
    lookup = () => json([]);
    const now = Date.now();
    await db.insert(s.parcels).values(["230000000001", "230000000002", "230000000003"].map((awb) => ({ carrierAccountId: "smsa-uae", carrier: "smsa" as const, awb, pieceId: "", source: "manual" as const })));
    scansFor["230000000001"] = [
      { ScanType: "PU", ScanDescription: "Shipment Picked up from the shipper", ScanDateTime: iso(now - 6 * DAY) },
      { ScanType: "OD", ScanDescription: "Out for Delivery", ScanDateTime: iso(now - 5 * DAY) },
      { ScanType: "DL", ScanDescription: "Delivered", ScanDateTime: iso(now - 5 * DAY) },
    ];
    scansFor["230000000002"] = [
      { ScanType: "PU", ScanDescription: "Shipment Picked up from the shipper", ScanDateTime: iso(now - 2 * H) },
      { ScanType: "DEX03-1", ScanDescription: "Attempted Delivery - Consignee No Response", ScanDateTime: iso(now - H) },
    ];
    scansFor["230000000003"] = [{ ScanType: "PU", ScanDescription: "Shipment Picked up from the shipper", ScanDateTime: iso(now - 3 * H) }];
  });

  it("scans are mapped on arrival; a delivered parcel is not asked again in the next round, open ones are", async () => {
    const r1 = await runCarrierSync(db, smsa(), { kind: "incremental" });
    expect(r1.status).toBe("succeeded");
    expect(asked.flat().sort()).toEqual(["230000000001", "230000000002", "230000000003"]);
    await reconcile(db);
    expect(await parcelState(db, "230000000001")).toMatchObject({ physicalState: "delivered", exceptionOpen: false });
    expect(await parcelState(db, "230000000002")).toMatchObject({ physicalState: "delivery_failed", exceptionOpen: true });
    expect(await parcelState(db, "230000000003")).toMatchObject({ physicalState: "picked_up" });
    expect(await db.select().from(s.reviewCases).where(eq(s.reviewCases.type, "unmapped_status"))).toEqual([]);

    asked = [];
    const r2 = await runCarrierSync(db, smsa(), { kind: "incremental", freshMinutes: 0 });
    expect(r2.status).toBe("succeeded");
    // Delivered 5 days ago: final, never asked again. The failed and picked-up parcels are.
    expect(asked.flat().sort()).toEqual(["230000000002", "230000000003"]);
  });

  it("a status-list failure (5xx, odd reply) does not block tracking; a refused key does", async () => {
    lookup = () => json({ error: "boom" }, 503);
    const r = await runCarrierSync(db, smsa(), { kind: "incremental" });
    expect(r.status).toBe("succeeded");
    expect(asked.flat().length).toBe(3);
    expect(r.notes.some((n) => n.startsWith("Status code list could not be read"))).toBe(true);
    // The Settings credential check stays strict.
    expect((await smsa().checkConnection()).ok).toBe(false);

    lookup = () => json({ message: "unauthorized" }, 401);
    asked = [];
    const refused = await runCarrierSync(db, smsa(), { kind: "retry" });
    expect(refused.status).toBe("failed");
    expect(asked).toEqual([]);
  });

  it("scheduled runs start a new round only after the gap; an unfinished round always continues", async () => {
    const first = await runCarrierSync(db, smsa(), { kind: "incremental", minRoundGapMinutes: 30 });
    expect(first.inProgress).toBe(false);
    asked = [];
    const soon = await runCarrierSync(db, smsa(), { kind: "incremental", minRoundGapMinutes: 30 });
    expect(soon.skipped).toBe(true);
    expect(soon.notes.some((n) => /next round starts in about \d+ min/.test(n))).toBe(true);
    expect(asked).toEqual([]);
    // "Sync now" is never held back.
    const now = await runCarrierSync(db, smsa(), { kind: "retry", minRoundGapMinutes: 30, freshMinutes: 0 });
    expect(now.skipped).toBeUndefined();
    expect(asked.length).toBeGreaterThan(0);
    // An unfinished round (saved on the connection) continues even inside the gap.
    await db.update(s.sourceConnections).set({ syncPassStep: "carrier_round", syncPassStartedAt: new Date(), syncPassRecords: 0, syncPassIssues: 0, completedWatermark: new Date() }).where(eq(s.sourceConnections.id, "smsa-uae"));
    const cont = await runCarrierSync(db, smsa(), { kind: "incremental", minRoundGapMinutes: 30 });
    expect(cont.skipped).toBeUndefined();
  });

  it("the round gap has one tick of slack: the next interval's job is not pushed a whole interval later", async () => {
    const lastRound = (min: number) => db.update(s.sourceConnections).set({ syncPassStep: null, syncPassStartedAt: null, completedWatermark: new Date(Date.now() - min * 60000) }).where(eq(s.sourceConnections.id, "smsa-uae"));
    // Previous round started 29 min 50 s ago (its tick's Shopify share was longer): the next bucket still starts a round.
    await lastRound(29 + 50 / 60);
    expect((await runCarrierSync(db, smsa(), { kind: "incremental", minRoundGapMinutes: 30 })).skipped).toBeUndefined();
    // Well inside the gap it is still held back.
    await lastRound(20);
    expect((await runCarrierSync(db, smsa(), { kind: "incremental", minRoundGapMinutes: 30 })).skipped).toBe(true);
  });

  it("an unfinished carrier round keeps the schedule ticking while the connection works", async () => {
    expect(await syncPassInProgress(db)).toBe(false);
    await db.update(s.sourceConnections).set({ syncPassStep: "carrier_round", syncPassStartedAt: new Date(), status: "connected" }).where(eq(s.sourceConnections.id, "smsa-uae"));
    expect(await syncPassInProgress(db)).toBe(true);
    await db.update(s.sourceConnections).set({ status: "error" }).where(eq(s.sourceConnections.id, "smsa-uae"));
    expect(await syncPassInProgress(db)).toBe(false);
  });
});

// ---------------------------------------------------------------- banner

describe("'Live tracking from SMSA isn't confirmed yet' banner", () => {
  it("shows until every live SMSA account completed a round with verified pickup and delivered codes; GeoHaul never holds it up", async () => {
    const { boardBanners } = await import("@/services/board");
    const db = await freshDb();
    await bootstrapConfig(db, { mode: "live" });
    const now = new Date();
    expect((await boardBanners(db, ["me", "ksa"], now)).trackingUnverified).toBe(true);
    await db.update(s.sourceConnections).set({ lastSuccessAt: now }).where(eq(s.sourceConnections.id, "smsa-uae"));
    expect((await boardBanners(db, ["me", "ksa"], now)).trackingUnverified).toBe(true);
    await db.update(s.sourceConnections).set({ lastSuccessAt: now }).where(eq(s.sourceConnections.id, "smsa-ksa"));
    // GeoHaul (live, no API, never endpoint-verified) does not matter.
    expect((await boardBanners(db, ["me", "ksa"], now)).trackingUnverified).toBe(false);
    // Without a verified delivered code it is not confirmed.
    await db.update(s.statusMappings).set({ verified: false }).where(and(eq(s.statusMappings.carrier, "smsa"), eq(s.statusMappings.rawCode, "DL")));
    expect((await boardBanners(db, ["me", "ksa"], now)).trackingUnverified).toBe(true);
  });
});
