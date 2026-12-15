import { redirect } from "next/navigation";

/** Only these query values survive the move to /settings (fixed codes, never free text). */
const KEEP = /^(shopify|store)$/;

/** Path for an old /sources or /admin link: /settings, with ?shopify=…&store=… kept. */
export function settingsPath(sp: Record<string, string | string[] | undefined>, anchor: string): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (!KEEP.test(k)) continue;
    const x = Array.isArray(v) ? v[0] : v;
    if (x && /^[a-z0-9_-]{1,40}$/i.test(x)) u.set(k, x);
  }
  const qs = u.toString();
  return `/settings${qs ? `?${qs}` : ""}#${u.has("shopify") ? "shopify-stores" : anchor}`;
}

export function settingsRedirect(sp: Record<string, string | string[] | undefined>, anchor: string): never {
  redirect(settingsPath(sp, anchor));
}
