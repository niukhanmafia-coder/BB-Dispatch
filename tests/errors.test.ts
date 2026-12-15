import { describe, expect, it } from "vitest";
import { DB_BUSY_MESSAGE, errorText, isDbBusy } from "@/lib/errors";
import { redact } from "@/lib/log";

/** The shape drizzle gives a failed query: SQL text, then the parameter values; the cause holds the reason. */
function failedQuery(reason: string) {
  const e = new Error(`Failed query: select "id" from "sessions" where ("sessions"."id" = $1)\nparams: 0615a8c45c750fda3b9d,2026-12-15T08:13:05.925Z`);
  (e as { cause?: unknown }).cause = new Error(reason);
  return e;
}

describe("error text that is safe to log or show", () => {
  it("never includes a failed query's parameter values; gives the database's reason", () => {
    const e = failedQuery("(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15");
    const t = errorText(e);
    expect(t).toBe("Database query failed: (EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15");
    expect(t).not.toContain("0615a8c45c750fda3b9d");
    expect(errorText(new Error("plain"))).toBe("plain");
    expect(errorText("text")).toBe("text");
    // A reason that quotes the value: the value is masked, the rest kept.
    expect(errorText(failedQuery('invalid input syntax for type uuid: "secret-token-abc123"'))).toBe('Database query failed: invalid input syntax for type uuid: "…"');
  });

  it("the logger never writes parameter values either", () => {
    const out = JSON.stringify(redact({ error: failedQuery("x").message }));
    expect(out).not.toContain("0615a8c45c750fda3b9d");
    expect(out).toContain("params: [redacted]");
  });

  it("spots the pooler being out of connections, through the error's cause", () => {
    expect(isDbBusy(failedQuery("(EMAXCONNSESSION) max clients reached in session mode"))).toBe(true);
    expect(isDbBusy(new Error("sorry, too many clients already"))).toBe(true);
    expect(isDbBusy(failedQuery("relation does not exist"))).toBe(false);
    expect(DB_BUSY_MESSAGE).toMatch(/Try again in a minute/);
  });
});
