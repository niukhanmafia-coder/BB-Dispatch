# Deploying on Vercel + Supabase

The app runs as a Next.js project on Vercel (region `bom1`, Mumbai) with Postgres on
Supabase (project `bb-dispatch`, `ap-south-1`, Mumbai). Supabase is used only as a
Postgres database: the app never uses the Supabase Data API, and every Dispatch table has
row-level security on with no policies, so the public anon key can read nothing.

## 1. Database connection (Supabase)

In the Supabase dashboard open **Connect → Connection string → Transaction pooler** and
copy the URI. It looks like:

```
postgresql://postgres.ctfyqygmepfutmikxuxk:[YOUR-PASSWORD]@aws-<n>-ap-south-1.pooler.supabase.com:6543/postgres
```

Use the pooler (IPv4). The direct `db.<ref>.supabase.co` host is IPv6-only on the free
plan and Vercel cannot reach it.

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Value | Notes |
|---|---|---|
| `DATABASE_URL` | the pooler URI above | **secret** — mark Sensitive |
| `DEMO_PASSWORD` | 12+ characters | **secret**; password for the demo accounts |
| `CRON_SECRET` | 16+ random characters | **secret**; Vercel Cron sends it to `/api/cron/tick` |
| `ANTHROPIC_API_KEY` | your key | **secret**; optional — without it Alex is rule-based |
| `DEMO_MODE` | `true` | already set |
| `ALLOW_DEMO_IN_PRODUCTION` | `true` | already set; demo data is synthetic and labelled |
| `ALEX_MODEL` | `claude-sonnet-5-5` | already set; only Sonnet ids are accepted |
| `ALEX_MONTHLY_BUDGET_USD` / `ALEX_DAILY_BUDGET_USD` / `ALEX_USER_DAILY_BUDGET_USD` | `80` / `8` / `3` | already set |
| `TDAI_MEMORY_URL`, `TDAI_API_KEY` | Memory Core URL and key | optional, see docs/ALEX.md |

Then **Deployments → … → Redeploy**. The build (`npm run vercel-build`) applies the
migrations and, because the database is empty and demo mode is allowed, loads the demo
data once. Later builds never reload or wipe data.

## Preview without a database

To browse the demo before `DATABASE_URL` exists, set `DEMO_EMBEDDED_DB=true` (together with
`DEMO_MODE=true` and `ALLOW_DEMO_IN_PRODUCTION=true`). Each server instance then starts an
in-memory PGlite database, applies the migrations and loads the synthetic demo data. The
first request on a cold instance waits a few seconds for this.

- Every instance has its own copy: data and login sessions reset on a cold start and can
  differ between instances (you may be asked to sign in again).
- Vercel also splits the app into separate functions, each with its own copy: the pages and
  form actions in one, the route handlers (`/api/*`: agent API, `/api/ready`,
  `/api/health`, `/api/docs/orders`) in another, and the cron tick in a third. So agent API
  tokens created in Admin do not work, `/api/ready` reports the API function's copy, and
  `/api/*` never sees a browser session. The Orders CSV on Runs & documents downloads
  through the page in this mode, so it still works.
- Alex runs rule-based only (no Anthropic calls, even with `ANTHROPIC_API_KEY` set): spend
  records would live in the per-instance copy, so the budget caps could not hold.
- Demo accounts use `DEMO_PASSWORD`. If it is unset they use the password published in the
  README, so anyone with the URL who has read the README can sign in (a warning is logged).
  Set `DEMO_PASSWORD` to keep the preview private.
- Demo data is synthetic, but the server's real Shopify/SMSA credentials can be exercised
  by **Check live credentials** (below) once you opt in with `LIVE_CREDENTIAL_CHECK=true`.
  Without that flag a demo deployment never calls Shopify or SMSA.
- It only applies inside the web server and only while none of `DATABASE_URL`,
  `POSTGRES_URL`, `DIRECT_URL` or `POSTGRES_URL_NON_POOLING` is set; a real database always
  wins (a warning is logged). The build and the worker never create the embedded database.
- Remove `DEMO_EMBEDDED_DB` once `DATABASE_URL` is set.

## Check live credentials

Sources → **Live credentials** → **Check live credentials** (admin only) proves the Shopify
and SMSA credentials saved in Vercel work, even while the app runs on demo data (demo
connections never use them). It builds the live adapters straight from the environment and
makes only the read-only calls their connection checks use, in parallel, each capped at
about 20 seconds:

- Shopify ME / KSA: `POST https://{shop}/admin/oauth/access_token` (client-credentials
  grant; skipped when a static `SHOPIFY_{ME,KSA}_ACCESS_TOKEN` is set) and the Admin
  GraphQL identity query (shop name, domain, currency, timezone, granted scopes).
- SMSA UAE / KSA: `GET {base}/api/track/statuslookup` (status-code catalogue).
- GeoHaul: no API yet, reported as not configured; no call.

Each source gets Pass, Pass · limited (for example `read_all_orders` not granted, so only
~60 days of orders are readable), Fail with plain-English guidance (app not installed on
the store or store outside the app's organization, wrong client secret, IP allowlist,
SMSA key for the wrong environment, …), or Not configured with the missing setting names.
Nothing is changed in Shopify or SMSA. Results, the audit entry (`live_credential_check`)
and the one log line per source (`"msg":"live_credential_check"` in Vercel runtime logs)
never contain secrets, tokens or response bodies. Redirects are not followed (reported as a
failure), so credentials are only ever sent to the configured store or SMSA address. One run
per 30 seconds per server instance. Alex cannot run it.

**On a demo deployment** (`DEMO_MODE=true`) the demo accounts are shared, so the check is
off by default and the card says what to set. To run it:

1. Set `LIVE_CREDENTIAL_CHECK=true`. On an embedded demo (`DEMO_EMBEDDED_DB=true`) also set
   a private `DEMO_PASSWORD` of 12+ characters; without it the demo admin
   (`lead@demo.local`) uses the password published in the README and the check stays off.
2. Redeploy, sign in as the demo admin, run the check.
3. Remove `LIVE_CREDENTIAL_CHECK` and redeploy. While it is set, anyone who can sign in as
   the demo admin can make these read-only calls and see the store names, scopes and
   whether each key works (never the secrets). On an embedded demo the audit entry is lost
   on a cold start; the Vercel log line remains.

Outside demo mode only admins can run it and no flag is needed.

## 3. Scheduled work

`vercel.json` runs `/api/cron/tick?daily=1` once a day (06:00 UTC, 10:00 GST): source
sync, the morning brief, SOP insights and housekeeping. Vercel Hobby allows one run per
day. For syncs every 15–30 minutes (needed once live sources are connected), call
`GET /api/cron/tick` with `Authorization: Bearer $CRON_SECRET` from any scheduler
(Vercel Pro cron, Supabase `pg_cron` + `pg_net`, or GitHub Actions), or run the
long-lived worker (`npm run worker`) on a small server.

## 4. Going live

Set `DEMO_MODE=false`, remove `ALLOW_DEMO_IN_PRODUCTION`, use a fresh database, set
`BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` and run `npm run db:seed -- --live`
once, then add the read-only Shopify and carrier credentials (see docs/CONNECTORS.md).
