import { NextResponse, type NextRequest } from "next/server";

/**
 * Edge middleware: a per-request CSP nonce (Next applies it to its own scripts) and a cheap
 * redirect to /login when there is no session cookie. The session itself is validated on
 * the server for every page, action and API call — this is only a fast path.
 */
const PUBLIC = [/^\/login$/, /^\/api\/health$/, /^\/api\/ready$/, /^\/api\/agent\//, /^\/api\/cron\//, /^\/_next\//, /^\/favicon/, /^\/icon\.svg$/, /^\/babybrezza-/, /^\/robots\.txt$/];

export function middleware(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== "production";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join("; ");

  const path = req.nextUrl.pathname;
  if (!PUBLIC.some((r) => r.test(path)) && !req.cookies.get("bbd_session")) {
    // "Connect store" and Shopify's return to the app are browser navigations: send them to sign-in.
    if (path.startsWith("/api/") && !path.startsWith("/api/shopify/")) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }

  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  if (!dev) res.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  return res;
}

export const config = {
  matcher: [{ source: "/((?!_next/static|_next/image|favicon.ico).*)", missing: [{ type: "header", key: "next-router-prefetch" }] }],
};
