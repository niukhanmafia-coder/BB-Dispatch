/** Node-runtime part of src/instrumentation.ts. */
import { hasDatabaseUrl, isEmbeddedDemoDb } from "./lib/demo";

export async function registerNode() {
  if (process.env.DEMO_EMBEDDED_DB === "true" && !isEmbeddedDemoDb()) {
    const why = hasDatabaseUrl() ? "a database URL (DATABASE_URL, POSTGRES_URL, DIRECT_URL or POSTGRES_URL_NON_POOLING) is set, so the real database is used" : "DEMO_MODE is not true";
    console.warn(`[bbd] DEMO_EMBEDDED_DB=true ignored: ${why}.`);
    return;
  }
  if (!isEmbeddedDemoDb()) return;
  if (!process.env.DEMO_PASSWORD) {
    console.warn("[bbd] embedded demo database: DEMO_PASSWORD is not set, so the demo accounts use the password published in the README. Anyone with this URL who has read the README can sign in (synthetic data only; Alex AI is off in this mode; Check live credentials stays off until a private DEMO_PASSWORD is set).");
  }
  if (process.env.LIVE_CREDENTIAL_CHECK?.trim() === "true") {
    console.warn("[bbd] LIVE_CREDENTIAL_CHECK=true: the demo admin can run read-only checks with the real Shopify/SMSA credentials. Remove it once the credentials are verified.");
  }
  // Warm up the in-memory demo database now. Requests do not depend on this finishing first:
  // every query on it waits for the same once-per-process initialisation (src/db/embedded.ts).
  // A failure is logged there and reported by /api/ready; do not crash the server.
  const { ensureDb } = await import("./db/client");
  await ensureDb().catch(() => {});
}
