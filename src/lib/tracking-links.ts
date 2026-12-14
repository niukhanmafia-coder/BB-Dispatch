/**
 * Public carrier tracking pages, as links for PEOPLE (docs/OPS_DASHBOARD.md §J, §K).
 *
 * Nothing here fetches or scrapes those pages: they are public web pages, not confirmed APIs.
 * - GeoHaul (KSA): default https://app.geohaulexpress.com/public/track?awb=, overridable with
 *   GEOHAUL_PUBLIC_TRACK_URL (https only, else the default is used).
 * - SMSA: only when SMSA_PUBLIC_TRACK_URL is set (https only). There is no default: we have
 *   no confirmed SMSA public tracking URL, and none is guessed.
 * Read on the server only (board rows carry the finished link).
 */
export const GEOHAUL_DEFAULT_TRACK_URL = "https://app.geohaulexpress.com/public/track?awb=";
const AWB_RE = /^[A-Za-z0-9-]{4,40}$/;

function httpsBase(v: string | undefined): string | null {
  const t = v?.trim();
  if (!t) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return t;
  } catch {
    return null;
  }
}

export interface TrackingLink {
  url: string;
  label: string;
  carrier: "GeoHaul" | "SMSA";
}

export function publicTrackingUrl(p: { carrier: string | null | undefined; storeId: string; awb: string | null | undefined }): TrackingLink | null {
  const awb = (p.awb ?? "").trim();
  if (!AWB_RE.test(awb)) return null;
  const carrier = (p.carrier ?? "").trim().toLowerCase();
  const isGeohaul = carrier === "geohaul" || (carrier !== "smsa" && p.storeId === "ksa");
  if (isGeohaul) {
    const base = httpsBase(process.env.GEOHAUL_PUBLIC_TRACK_URL) ?? GEOHAUL_DEFAULT_TRACK_URL;
    return { url: `${base}${encodeURIComponent(awb)}`, label: "Track on GeoHaul", carrier: "GeoHaul" };
  }
  if (carrier === "smsa") {
    const base = httpsBase(process.env.SMSA_PUBLIC_TRACK_URL);
    return base ? { url: `${base}${encodeURIComponent(awb)}`, label: "Track on SMSA", carrier: "SMSA" } : null;
  }
  return null;
}
