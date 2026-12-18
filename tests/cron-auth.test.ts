/**
 * Who may run the automatic sync tick (GET /api/cron/tick): CRON_SECRET (also with stray
 * whitespace in the env value) or a scheduler key whose SHA-256 is in scheduler_keys — hashed
 * by Postgres exactly as the production SQL does (docs/DEPLOY.md §3). The jobs are stubbed: no
 * sync runs here. Also: tick history for Settings, and the take-back of a killed tick's job.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { setDb } from "@/db/client";
import { freshDb, schema as s } from "./helpers";

vi.mock("@/worker/jobs", () => ({
  schedule: vi.fn(async () => ["sync_all"]),
  enqueue: vi.fn(async () => 1),
  workOnce: vi.fn(async () => false),
}));

import { GET } from "@/app/api/cron/tick/route";
import { authorizeTick, automaticSyncStatus, resetTickAuthLimiter, tickCallerLabel } from "@/services/scheduler";

const newKey = () => `bbdsk_${randomBytes(32).toString("hex")}`;
const req = (auth?: string, opts: { ua?: string; daily?: boolean } = {}) =>
  ({
    headers: new Headers({ ...(auth != null ? { authorization: auth } : {}), ...(opts.ua ? { "user-agent": opts.ua } : {}) }),
    nextUrl: new URL(`http://x/api/cron/tick${opts.daily ? "?daily=1" : ""}`),
  }) as never;

/** The production SQL: only the hash is stored, computed by Postgres. */
async function storeKey(db: DB, key: string, label = "supabase-pg-cron") {
  await db.execute(sql`insert into scheduler_keys (label, key_sha256) values (${label}, encode(sha256(convert_to(${key}, 'UTF8')), 'hex'))`);
}

/** A database that fails the moment it is used. */
const brokenDb = new Proxy({}, { get: () => { throw new Error("database used"); } }) as unknown as DB;

let db: DB;
const savedSecret = process.env.CRON_SECRET;
beforeEach(async () => {
  db = await freshDb();
  delete process.env.CRON_SECRET;
  resetTickAuthLimiter();
});
afterEach(() => {
  if (savedSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedSecret;
  setDb(db);
});

describe("cron tick authorisation", () => {
  it("accepts a stored scheduler key (hashed by Postgres like Node), records last use and the tick", async () => {
    const key = newKey();
    await storeKey(db, key);
    const res = await GET(req(`Bearer ${key}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, created: ["sync_all"], ran: 0, ms: expect.any(Number) });
    expect(JSON.stringify(body)).not.toContain(key);
    const [k] = await db.select().from(s.schedulerKeys);
    expect(k.lastUsedAt).not.toBeNull();
    expect(k.keySha256).not.toContain(key.slice(6, 20));
    const ticks = await db.select().from(s.schedulerTicks);
    expect(ticks).toHaveLength(1);
    expect(ticks[0].via).toBe("key:supabase-pg-cron");
    expect(ticks[0].finishedAt).not.toBeNull();
    expect(ticks[0].error).toBeNull();
    expect(JSON.stringify(ticks)).not.toContain(key);
  });

  it("writes last_used_at at most once a minute", async () => {
    const key = newKey();
    await storeKey(db, key);
    const t0 = new Date("2026-12-17T10:00:00Z");
    expect((await authorizeTick(db, `Bearer ${key}`, null, t0)).ok).toBe(true);
    expect((await authorizeTick(db, `Bearer ${key}`, null, new Date(t0.getTime() + 30_000))).ok).toBe(true);
    expect((await db.select().from(s.schedulerKeys))[0].lastUsedAt!.getTime()).toBe(t0.getTime());
    expect((await authorizeTick(db, `Bearer ${key}`, null, new Date(t0.getTime() + 61_000))).ok).toBe(true);
    expect((await db.select().from(s.schedulerKeys))[0].lastUsedAt!.getTime()).toBe(t0.getTime() + 61_000);
  });

  it("refuses a revoked key, an unknown key, an upper-case variant, no header and a wrong bearer", async () => {
    const key = newKey();
    await storeKey(db, key);
    const revoked = newKey();
    await storeKey(db, revoked, "old");
    await db.update(s.schedulerKeys).set({ revokedAt: new Date() }).where(eq(s.schedulerKeys.label, "old"));
    for (const auth of [`Bearer ${revoked}`, `Bearer ${newKey()}`, `Bearer bbdsk_${key.slice(6).toUpperCase()}`, undefined, "Bearer wrong", key, `Basic ${key}`]) {
      expect((await GET(req(auth))).status).toBe(401);
    }
    expect(await db.select().from(s.schedulerTicks)).toHaveLength(0);
  });

  it("never touches the database for a malformed header", async () => {
    for (const h of [null, "", "Bearer wrong", "Bearer bbdsk_123", "Token x", `Bearer bbdsk_${"G".repeat(64)}`]) {
      const r = await authorizeTick(brokenDb, h);
      expect(r.ok).toBe(false);
    }
  });

  it("caps lookups of unknown keys per instance; the accepted key still works and can still be revoked", async () => {
    const key = newKey();
    await storeKey(db, key);
    expect((await authorizeTick(db, `Bearer ${key}`)).ok).toBe(true);
    for (let i = 0; i < 20; i++) expect(await authorizeTick(db, `Bearer ${newKey()}`)).toEqual({ ok: false, reason: "unknown_key" });
    // Past the cap a random well-formed key is refused without touching the database.
    expect(await authorizeTick(brokenDb, `Bearer ${newKey()}`)).toEqual({ ok: false, reason: "rate_limited" });
    // The key this instance accepted is still looked up: it works, and revoking it takes effect at once.
    expect((await authorizeTick(db, `Bearer ${key}`)).ok).toBe(true);
    await db.update(s.schedulerKeys).set({ revokedAt: new Date() });
    expect(await authorizeTick(db, `Bearer ${key}`)).toEqual({ ok: false, reason: "unknown_key" });
    // A minute later the cap starts again.
    expect((await authorizeTick(db, `Bearer ${newKey()}`, null, new Date(Date.now() + 61_000))).ok).toBe(false);
    await expect(authorizeTick(brokenDb, `Bearer ${newKey()}`, null, new Date(Date.now() + 62_000))).rejects.toThrow();
  });

  it("answers 503 (not 401) when the key lookup cannot reach the database", async () => {
    setDb(brokenDb);
    const res = await GET(req(`Bearer ${newKey()}`));
    expect(res.status).toBe(503);
  });

  it("CRON_SECRET still works — also when the env value has stray whitespace — and names the caller", async () => {
    process.env.CRON_SECRET = `  ${"s".repeat(32)}\n`;
    const res = await GET(req(`Bearer ${"s".repeat(32)}`, { ua: "vercel-cron/1.0", daily: true }));
    expect(res.status).toBe(200);
    const [tick] = await db.select().from(s.schedulerTicks);
    expect(tick.via).toBe("cron_secret:vercel-cron");
    expect(tick.daily).toBe(true);
    expect(tickCallerLabel(tick.via)).toBe("Vercel daily cron");
    expect((await GET(req(`Bearer ${"s".repeat(31)}`))).status).toBe(401);
  });

  it("with CRON_SECRET unset or too short, only a stored key works", async () => {
    const key = newKey();
    await storeKey(db, key);
    expect((await GET(req(`Bearer ${key}`))).status).toBe(200);
    process.env.CRON_SECRET = "short";
    expect((await GET(req("Bearer short"))).status).toBe(401);
    expect((await GET(req(`Bearer ${key}`))).status).toBe(200);
  });
});

describe("Settings: last automatic sync", () => {
  it("is overdue with no tick, fine after one, overdue again after 30 minutes; a failed tick does not count", async () => {
    const now = new Date();
    let st = await automaticSyncStatus(db, now);
    expect(st.last).toBeNull();
    expect(st.overdue).toBe(true);
    const key = newKey();
    await storeKey(db, key);
    expect((await GET(req(`Bearer ${key}`))).status).toBe(200);
    st = await automaticSyncStatus(db);
    expect(st.overdue).toBe(false);
    expect(st.lastHour).toBe(1);
    expect(st.keys.map((k) => k.label)).toEqual(["supabase-pg-cron"]);
    expect(tickCallerLabel(st.last!.via)).toMatch(/pg_cron/);
    st = await automaticSyncStatus(db, new Date(Date.now() + 31 * 60000));
    expect(st.overdue).toBe(true);
    await db.insert(s.schedulerTicks).values({ via: "key:x", finishedAt: new Date(Date.now() + 40 * 60000), startedAt: new Date(Date.now() + 40 * 60000), error: "boom" });
    st = await automaticSyncStatus(db, new Date(Date.now() + 41 * 60000));
    expect(st.overdue).toBe(true);
    expect(st.last?.error).toBe("boom");
  });
});

describe("a tick killed by the platform does not block the schedule", () => {
  it("its running job is taken back after 6 minutes; a live one (even 5 minutes in) is not; a worker's lock waits 30 minutes", async () => {
    const { claim } = await vi.importActual<typeof import("@/worker/jobs")>("@/worker/jobs");
    const ago = (min: number) => new Date(Date.now() - min * 60000);
    await db.insert(s.jobs).values([
      { type: "sync_all", status: "running", dedupeKey: "sync_all:1", lockedBy: "cron:bom1:1", lockedAt: ago(5), runAt: ago(10) },
      { type: "sync_all", status: "running", dedupeKey: "sync_all:2", lockedBy: "worker:1", lockedAt: ago(10), runAt: ago(9) },
      { type: "sync_all", status: "running", dedupeKey: "sync_all:3", lockedBy: "cron:bom1:2", lockedAt: ago(7), runAt: ago(8) },
    ]);
    const got = await claim(db, "cron:bom1:3");
    expect(got).not.toBeNull();
    const [row] = await db.select().from(s.jobs).where(eq(s.jobs.id, got!.id));
    expect(row.dedupeKey).toBe("sync_all:3");
    expect(row.lockedBy).toBe("cron:bom1:3");
    expect(await claim(db, "cron:bom1:4")).toBeNull();
  });

  it("a job killed on every attempt fails instead of taking the head of every tick", async () => {
    const { claim } = await vi.importActual<typeof import("@/worker/jobs")>("@/worker/jobs");
    const ago = (min: number) => new Date(Date.now() - min * 60000);
    await db.insert(s.jobs).values([
      { type: "reconcile", status: "running", dedupeKey: "reconcile:0012_smsa_status_mappings", lockedBy: "cron:bom1:1", lockedAt: ago(7), runAt: ago(60), attempts: 3, maxAttempts: 3 },
      { type: "sync_all", status: "queued", dedupeKey: "sync_all:b", runAt: ago(5) },
    ]);
    const got = await claim(db, "cron:bom1:2");
    const [row] = await db.select().from(s.jobs).where(eq(s.jobs.id, got!.id));
    expect(row.dedupeKey).toBe("sync_all:b");
    const [dead] = await db.select().from(s.jobs).where(eq(s.jobs.dedupeKey, "reconcile:0012_smsa_status_mappings"));
    expect(dead.status).toBe("failed");
    expect(dead.lastError).toMatch(/Stopped before it finished/);
    expect(dead.finishedAt).not.toBeNull();
    // With attempts left, a killed job is still taken back.
    await db.insert(s.jobs).values({ type: "reconcile", status: "running", dedupeKey: "reconcile:x", lockedBy: "cron:bom1:1", lockedAt: ago(7), runAt: ago(60), attempts: 2, maxAttempts: 3 });
    const again = await claim(db, "cron:bom1:3");
    expect(again?.type).toBe("reconcile");
  });
});
