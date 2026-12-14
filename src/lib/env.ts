/**
 * Environment configuration, validated once at startup (fail fast). Secrets are read only
 * on the server and are never logged or sent to the client.
 */
import { z } from "zod";
import { isEmbeddedDemoDb } from "./demo";

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  APP_BASE_URL: z.string().url().optional(),
  DEMO_MODE: bool,
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  SHOPIFY_API_VERSION: z.string().regex(/^\d{4}-\d{2}$/).default("2026-10"),
  // One Dev Dashboard app installed on both stores: a shared client ID/secret pair.
  // Per-store SHOPIFY_ME_* / SHOPIFY_KSA_* values take precedence when set.
  SHOPIFY_CLIENT_ID: z.string().optional(),
  SHOPIFY_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_ME_SHOP_DOMAIN: z.string().optional(),
  SHOPIFY_ME_ACCESS_TOKEN: z.string().optional(),
  SHOPIFY_ME_CLIENT_ID: z.string().optional(),
  SHOPIFY_ME_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_KSA_SHOP_DOMAIN: z.string().optional(),
  SHOPIFY_KSA_ACCESS_TOKEN: z.string().optional(),
  SHOPIFY_KSA_CLIENT_ID: z.string().optional(),
  SHOPIFY_KSA_CLIENT_SECRET: z.string().optional(),
  SHOPIFY_COD_APPROVED_TAG: z.string().default("cod-approved"),
  // "Connect store" (OAuth authorization code grant, docs/SHOPIFY_CONNECT.md). Tokens are
  // stored encrypted with TOKEN_ENCRYPTION_KEY (32 random bytes, base64; optional: without it
  // the key is derived from SHOPIFY_CLIENT_SECRET). Checked by tokenKeyStatus() in
  // src/lib/crypto.ts; a bad value only disables "Connect store".
  // Never logged, never sent to the browser.
  TOKEN_ENCRYPTION_KEY: z.string().optional(),
  TOKEN_ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
  TOKEN_ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).max(1000).optional().catch(undefined),
  // Override for the OAuth redirect URL; default `${APP_BASE_URL}/api/shopify/callback`. It must
  // exactly match an "Allowed redirection URL" on the released app version.
  SHOPIFY_OAUTH_REDIRECT_URI: z.string().url().optional().catch(undefined),

  // "Update AWB" → Shopify tracking (docs/ROLES_AND_TRACKING.md). Kill switch, default off;
  // set only in the Vercel Production scope. Read through trackingWriteEnabled().
  SHOPIFY_TRACKING_WRITE_ENABLED: bool,
  // Public tracking pages put into the Shopify tracking link (https only, AWB appended).
  // SMSA has no default and none is guessed; GeoHaul defaults to its public tracking page.
  SMSA_PUBLIC_TRACK_URL: z.string().url().startsWith("https://").optional().catch(undefined),
  GEOHAUL_PUBLIC_TRACK_URL: z.string().url().startsWith("https://").optional().catch(undefined),

  SMSA_UAE_BASE_URL: z.string().url().optional(),
  SMSA_UAE_API_KEY: z.string().optional(),
  SMSA_KSA_BASE_URL: z.string().url().optional(),
  SMSA_KSA_API_KEY: z.string().optional(),
  SMSA_ENDPOINT_VERIFIED: bool,

  ANTHROPIC_API_KEY: z.string().optional(),
  ALEX_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  ALEX_MODEL: z.string().default("claude-sonnet-5-5"),

  // "Send to ALEX" — the owner's OpenClaw gateway hook (optional). Validated in detail by
  // openclawConfig(); a bad value shows as "ALEX settings are not valid" instead of
  // stopping the app. OPENCLAW_HOOK_TOKEN is sensitive and read only when notifying.
  OPENCLAW_HOOK_URL: z.string().optional(),
  OPENCLAW_HOOK_TOKEN: z.string().optional(),
  OPENCLAW_AGENT_ID: z.string().optional(),
  OPENCLAW_DELIVER: bool,
  OPENCLAW_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).optional().catch(undefined),
  OPENCLAW_ALLOW_IN_DEMO: bool,

  SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(15),
  // Read through syncTimeBudgetMs() (clamped; a bad value never stops the app).
  SYNC_TIME_BUDGET_MS: z.string().optional(),
  // Operations window in days (default 90, clamped 30–90: never wider than the owner's 90 days): only orders placed in this window
  // are shown, imported and tracked. Read through opsWindowDays() in src/domain/window.ts.
  OPS_WINDOW_DAYS: z.string().optional(),
  // No longer read: the first Shopify import covers the operations window (OPS_WINDOW_DAYS).
  SYNC_INITIAL_DAYS: z.string().optional(),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
});

export type Env = z.infer<typeof schema>;
let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  // Trim stray spaces/tabs pasted into hosting dashboards, and treat blank values
  // (e.g. from a copied .env template) as unset.
  const raw: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(process.env)
      .map(([k, v]) => [k, v?.trim()] as const)
      .filter(([, v]) => v !== undefined && v !== ""),
  );
  // Vercel's Supabase integration provides POSTGRES_URL (pooled) instead of DATABASE_URL.
  raw.DATABASE_URL ??= raw.POSTGRES_URL;
  // Embedded demo database (DEMO_EMBEDDED_DB=true, no URL): there is no URL to require.
  if (isEmbeddedDemoDb()) raw.DATABASE_URL ??= "pglite://memory";
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration — ${issues}`);
  }
  const e = parsed.data;
  if (e.NODE_ENV === "production" && e.DEMO_MODE && process.env.ALLOW_DEMO_IN_PRODUCTION !== "true") {
    throw new Error("DEMO_MODE=true is refused when NODE_ENV=production (set ALLOW_DEMO_IN_PRODUCTION=true only for a demo environment).");
  }
  cached = e;
  return e;
}

/**
 * Kill switch for the one Shopify write (tracking on fulfilment). Read from process.env on
 * every call so switching it off and redeploying (or a test) takes effect at once.
 */
export function trackingWriteEnabled(): boolean {
  const v = process.env.SHOPIFY_TRACKING_WRITE_ENABLED?.trim();
  return v === "true" || v === "1";
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  const n = raw ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Time one sync run may spend on a source (ms). Default 40 s so a run plus the reconcile fits
 * a 60 s serverless function (Vercel Hobby). Clamped to 5–50 s.
 */
export function syncTimeBudgetMs(): number {
  return intFromEnv("SYNC_TIME_BUDGET_MS", 40_000, 5_000, 50_000);
}

/**
 * The OAuth redirect URL Shopify sends the Admin / Owner back to after "Connect store":
 * SHOPIFY_OAUTH_REDIRECT_URI, else APP_BASE_URL (or Vercel's production URL) +
 * /api/shopify/callback. Null when no public URL is known. Must be https (localhost excepted).
 */
export function shopifyRedirectUri(): string | null {
  const read = (k: string) => process.env[k]?.trim() || undefined;
  const explicit = read("SHOPIFY_OAUTH_REDIRECT_URI");
  const base = read("APP_BASE_URL") ?? (read("VERCEL_PROJECT_PRODUCTION_URL") ? `https://${read("VERCEL_PROJECT_PRODUCTION_URL")}` : undefined);
  const raw = explicit ?? (base ? `${base.replace(/\/+$/, "")}/api/shopify/callback` : undefined);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null;
    if (u.search || u.hash || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Which secrets are present — names only, never values (for diagnostics UI). */
export function configuredSecrets(): Record<string, boolean> {
  const e = env();
  return {
    "Shopify ME": !!(e.SHOPIFY_ME_SHOP_DOMAIN && (e.SHOPIFY_ME_ACCESS_TOKEN || ((e.SHOPIFY_ME_CLIENT_ID ?? e.SHOPIFY_CLIENT_ID) && (e.SHOPIFY_ME_CLIENT_SECRET ?? e.SHOPIFY_CLIENT_SECRET)))),
    "Shopify KSA": !!(e.SHOPIFY_KSA_SHOP_DOMAIN && (e.SHOPIFY_KSA_ACCESS_TOKEN || ((e.SHOPIFY_KSA_CLIENT_ID ?? e.SHOPIFY_CLIENT_ID) && (e.SHOPIFY_KSA_CLIENT_SECRET ?? e.SHOPIFY_CLIENT_SECRET)))),
    "SMSA UAE": !!(e.SMSA_UAE_BASE_URL && e.SMSA_UAE_API_KEY),
    "Shopify token encryption": !!(e.TOKEN_ENCRYPTION_KEY || e.SHOPIFY_CLIENT_SECRET),
    "SMSA KSA": !!(e.SMSA_KSA_BASE_URL && e.SMSA_KSA_API_KEY),
    GeoHaul: false,
    Anthropic: !!process.env.ANTHROPIC_API_KEY,
    "ALEX (OpenClaw) hook": !!(process.env.OPENCLAW_HOOK_URL?.trim() && process.env.OPENCLAW_HOOK_TOKEN?.trim()),
  };
}
