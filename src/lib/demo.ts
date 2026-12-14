/**
 * Demo mode flag (server only). Demo builds never bind live credentials to connections; the
 * one exception is the admin "Check live credentials" action, which a demo deployment
 * refuses unless LIVE_CREDENTIAL_CHECK=true (see src/services/credential-check.ts).
 */
export function isDemoMode() {
  return process.env.DEMO_MODE === "true";
}

/**
 * Any database URL the app or the build reads is set to a non-empty value: DATABASE_URL /
 * POSTGRES_URL (runtime) or DIRECT_URL / POSTGRES_URL_NON_POOLING (migrations on build).
 */
export function hasDatabaseUrl() {
  return !!(process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DIRECT_URL || process.env.POSTGRES_URL_NON_POOLING);
}

/**
 * Embedded demo database: an in-memory PGlite, migrated and loaded with the synthetic demo
 * data when a server instance starts. Opt-in and fail-safe — ONLY inside the Next.js Node
 * server (NEXT_RUNTIME, which Next compiles into server code; never the worker, the build
 * scripts or tests), with DEMO_EMBEDDED_DB=true, DEMO_MODE=true and no database URL at all.
 * A real database always wins.
 * Single source of truth for the rule (db client, instrumentation, env validation, Alex, UI).
 */
export function isEmbeddedDemoDb() {
  return process.env.NEXT_RUNTIME === "nodejs" && process.env.DEMO_EMBEDDED_DB === "true" && isDemoMode() && !hasDatabaseUrl();
}
