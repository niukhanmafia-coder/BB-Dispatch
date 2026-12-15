/**
 * The suite runs on the demo's clock (tests/support/clock.ts), so its results do not change
 * as real time passes: the demo data is fixed to 9 Dec 2026 and the operations window reads the
 * clock in JavaScript and in the database.
 */
import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { ANCHOR, freshDb } from "./helpers";
import { inOpsWindow } from "@/domain/window";

describe("test clock", () => {
  it("starts at the demo anchor and moves on in real time, in JavaScript and in PGlite", async () => {
    const a = Date.now();
    expect(a - +ANCHOR).toBeGreaterThanOrEqual(0);
    expect(a - +ANCHOR).toBeLessThan(30 * 60_000);
    expect(Math.abs(+new Date() - a)).toBeLessThan(5_000);
    expect(new Date(0).getTime()).toBe(0); // dates with arguments are untouched
    expect(new Date() instanceof Date).toBe(true);
    expect(typeof Date()).toBe("string");
    const db = await freshDb();
    const r = (await db.execute(sql`select now() as n`)) as unknown as { rows: { n: string | Date }[] };
    expect(Math.abs(+new Date(r.rows[0].n) - Date.now())).toBeLessThan(60_000);
    // The demo's older orders (up to 59 days before the anchor) stay inside the 60-day window.
    expect(inOpsWindow(new Date(+ANCHOR - 59 * 86_400_000), new Date())).toBe(true);
  });

  it("a test's own fake timers still work, and restoring them brings the demo clock back", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 5 });
    expect(Date.now()).toBe(5);
    vi.useRealTimers();
    expect(Math.abs(Date.now() - +ANCHOR)).toBeLessThan(30 * 60_000);
  });
});
