/**
 * GET /api/shopify/callback — where Shopify sends the Admin / Owner back after approving the
 * app ("Connect store"). Must exactly match an Allowed redirection URL on the app version
 * (https://bb-dispatch.vercel.app/api/shopify/callback).
 *
 * The session cookie (SameSite=Lax) arrives on this top-level GET; the user must still be a
 * signed-in Admin / Owner. All checks live in completeShopifyConnect. The request URL and its
 * parameters (code, hmac, state) are never logged or echoed: the answer is a redirect to
 * Carriers & sources with a fixed result code.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import { completeShopifyConnect, ConnectError, STATE_COOKIE, STATE_COOKIE_PATH } from "@/services/shopify-connect";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

function done(req: NextRequest, code: string, storeId?: string) {
  const q = new URLSearchParams({ shopify: code, ...(storeId ? { store: storeId } : {}) });
  const res = NextResponse.redirect(new URL(`/sources?${q.toString()}#shopify-stores`, req.url), 303);
  res.headers.set("cache-control", "no-store");
  res.headers.set("referrer-policy", "no-referrer");
  // The state is single-use: clear it whatever happened.
  res.cookies.set(STATE_COOKIE, "", { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" && process.env.INSECURE_COOKIES !== "true", path: STATE_COOKIE_PATH, maxAge: 0 });
  return res;
}

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    const res = NextResponse.redirect(new URL("/login", req.url), 303);
    res.headers.set("referrer-policy", "no-referrer");
    return res;
  }
  try {
    const r = await completeShopifyConnect(getDb(), toActor(user), req.nextUrl.searchParams, req.cookies.get(STATE_COOKIE)?.value);
    return done(req, r.missingScopes.length ? "connected_partial" : "connected", r.storeId);
  } catch (e) {
    if (e instanceof ConnectError) return done(req, e.code);
    log.error("shopify connect callback failed", { error: e instanceof Error ? e.name : "error" });
    return done(req, "exchange_failed");
  }
}
