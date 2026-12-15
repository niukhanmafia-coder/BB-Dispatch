/**
 * GET /api/shopify/connect?store=<id> — "Connect store" / "Reconnect" (Admin / Owner only).
 *
 * A plain link, not a form: the page's CSP has `form-action 'self'`, which would block a form
 * whose answer redirects to Shopify. Only a same-origin click is accepted (Sec-Fetch-Site), the
 * permission is checked on the server, and the single-use state goes to the database (hash
 * only) and to an httpOnly SameSite=Lax cookie scoped to /api/shopify. Then 302 to Shopify.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { canonicalOriginIfDifferent, ConnectError, startShopifyConnect, STATE_COOKIE, STATE_COOKIE_PATH, STATE_TTL_MS } from "@/services/shopify-connect";
import { log } from "@/lib/log";
import { shopifyRedirectUri } from "@/lib/env";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

function back(req: NextRequest, code: string) {
  const res = NextResponse.redirect(new URL(`/settings?shopify=${encodeURIComponent(code)}#shopify-stores`, req.url), 303);
  for (const [k, v] of Object.entries(NO_STORE)) res.headers.set(k, v);
  return res;
}

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  // Only a click on this app's own page starts a connection (no links from elsewhere).
  if (req.headers.get("sec-fetch-site") !== "same-origin") return back(req, "use_button");
  // Started on another address (a Vercel alias or preview): go to the main address first,
  // before any state is created, so the approval comes back to the browser session that has it.
  const canonical = canonicalOriginIfDifferent(req.nextUrl.origin, shopifyRedirectUri());
  if (canonical) {
    const res = NextResponse.redirect(new URL("/settings?shopify=wrong_address#shopify-stores", canonical), 303);
    for (const [k, v] of Object.entries(NO_STORE)) res.headers.set(k, v);
    return res;
  }
  try {
    const r = await startShopifyConnect(getDb(), toActor(user), req.nextUrl.searchParams.get("store") ?? "");
    const res = NextResponse.redirect(r.url, 302);
    for (const [k, v] of Object.entries(NO_STORE)) res.headers.set(k, v);
    res.cookies.set(STATE_COOKIE, r.state, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production" && process.env.INSECURE_COOKIES !== "true",
      path: STATE_COOKIE_PATH,
      maxAge: STATE_TTL_MS / 1000,
    });
    return res;
  } catch (e) {
    if (e instanceof ConnectError) return back(req, e.code);
    log.error("shopify connect start failed", { error: e instanceof Error ? e.name : "error" });
    return back(req, "unavailable");
  }
}
