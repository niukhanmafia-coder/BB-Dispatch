/**
 * Deployment guards: every table Dispatch creates has row-level security on (Supabase
 * exposes the public schema through its Data API; RLS with no policies blocks it), and
 * the cron endpoint refuses requests without the secret.
 */
import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { freshDb } from "./helpers";
import { connectionOptions } from "@/db/client";

describe("deployment guards", () => {
  it("row-level security is enabled on every table", async () => {
    const db = await freshDb();
    type Row = { name: string; rls: boolean };
    const res = (await db.execute(sql`select c.relname as name, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'`)) as unknown as Row[] | { rows: Row[] };
    const list: Row[] = Array.isArray(res) ? res : res.rows;
    expect(list.length).toBeGreaterThan(40);
    expect(list.filter((r) => !r.rls).map((r) => r.name)).toEqual([]);
  });

  it("ignores stray whitespace pasted into dashboard settings", async () => {
    const keys = ["SMSA_KSA_BASE_URL", "SMSA_KSA_API_KEY", "SMSA_UAE_BASE_URL"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    process.env.SMSA_KSA_BASE_URL = "\thttps://ecomapis.smsaexpress.com ";
    process.env.SMSA_KSA_API_KEY = " test-key\n";
    process.env.SMSA_UAE_BASE_URL = "   ";
    try {
      vi.resetModules();
      const { env } = await import("@/lib/env");
      const e = env();
      expect(e.SMSA_KSA_BASE_URL).toBe("https://ecomapis.smsaexpress.com");
      expect(e.SMSA_KSA_API_KEY).toBe("test-key");
      expect(e.SMSA_UAE_BASE_URL).toBeUndefined();
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      vi.resetModules();
    }
  });

  it("uses one shared Shopify app for both stores unless a store has its own", async () => {
    const keys = ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_ME_SHOP_DOMAIN", "SHOPIFY_KSA_SHOP_DOMAIN", "SHOPIFY_ME_CLIENT_ID", "SHOPIFY_ME_CLIENT_SECRET", "SHOPIFY_KSA_CLIENT_ID", "SHOPIFY_KSA_CLIENT_SECRET", "SHOPIFY_ME_ACCESS_TOKEN", "SHOPIFY_KSA_ACCESS_TOKEN"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    process.env.SHOPIFY_ME_SHOP_DOMAIN = "example-ae.myshopify.com";
    process.env.SHOPIFY_KSA_SHOP_DOMAIN = "example-sa.myshopify.com";
    process.env.SHOPIFY_CLIENT_ID = "shared-id";
    process.env.SHOPIFY_CLIENT_SECRET = "shared-secret";
    try {
      vi.resetModules();
      const { configuredSecrets } = await import("@/lib/env");
      const { shopifySourceFor, UnconfiguredShopifySource } = await import("@/adapters/registry");
      const { ShopifyGraphqlSource } = await import("@/adapters/shopify/adapter");
      expect(configuredSecrets()).toMatchObject({ "Shopify ME": true, "Shopify KSA": true });
      for (const storeId of ["me", "ksa"]) {
        const src = shopifySourceFor({ id: `c-${storeId}`, storeId, mode: "live", kind: "shopify" } as never);
        expect(src).toBeInstanceOf(ShopifyGraphqlSource);
        expect(src).not.toBeInstanceOf(UnconfiguredShopifySource);
      }
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      vi.resetModules();
    }
  });

  it("uses TLS and no prepared statements for hosted databases", () => {
    expect(connectionOptions("postgres://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres").ssl).toBe("require");
    expect(connectionOptions("postgres://u:p@localhost:5432/db").ssl).toBeUndefined();
    expect(connectionOptions("postgres://u:p@db.example.com/db").prepare).toBe(false);
  });

  it("the cron tick rejects missing or wrong secrets", async () => {
    process.env.CRON_SECRET = "s".repeat(32);
    const { GET } = await import("@/app/api/cron/tick/route");
    const req = (auth?: string) => ({ headers: new Headers(auth ? { authorization: auth } : {}), nextUrl: new URL("http://x/api/cron/tick") }) as never;
    expect((await GET(req())).status).toBe(401);
    expect((await GET(req("Bearer wrong"))).status).toBe(401);
  });
});
