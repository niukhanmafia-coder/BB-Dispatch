import { afterEach, describe, expect, it } from "vitest";
import { poolerUrl } from "../src/db/client";

const TX = "postgres://postgres.ref:secret@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require";

describe("poolerUrl", () => {
  afterEach(() => {
    delete process.env.DB_POOLER_MODE;
  });
  it("moves the Supabase pooler from transaction mode (6543) to session mode (5432) by default", () => {
    const out = new URL(poolerUrl(TX));
    expect(out.port).toBe("5432");
    expect(out.hostname).toBe("aws-0-ap-south-1.pooler.supabase.com");
    expect(out.username).toBe("postgres.ref");
    expect(out.searchParams.get("sslmode")).toBe("require");
  });
  it("keeps 6543 when DB_POOLER_MODE=transaction", () => {
    process.env.DB_POOLER_MODE = "transaction";
    expect(poolerUrl(TX)).toBe(TX);
  });
  it("leaves other hosts alone", () => {
    expect(poolerUrl("postgres://u:p@localhost:6543/bb")).toBe("postgres://u:p@localhost:6543/bb");
    expect(poolerUrl("not a url")).toBe("not a url");
  });
});
