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
