/**
 * Public tracking links for people (docs/OPS_DASHBOARD.md §J, §K): GeoHaul for KSA, SMSA only
 * when configured, AWB validated and URL-encoded, https-only overrides.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { GEOHAUL_DEFAULT_TRACK_URL, publicTrackingUrl } from "@/lib/tracking-links";

afterEach(() => vi.unstubAllEnvs());

describe("publicTrackingUrl", () => {
  it("geohaul carrier → GeoHaul link", () => {
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "me", awb: "GH7002" })).toEqual({ url: `${GEOHAUL_DEFAULT_TRACK_URL}GH7002`, label: "Track on GeoHaul", carrier: "GeoHaul" });
    expect(publicTrackingUrl({ carrier: "GeoHaul", storeId: "ksa", awb: "GH7002" })?.label).toBe("Track on GeoHaul");
  });
  it("ksa with an unknown or empty carrier → GeoHaul link", () => {
    expect(publicTrackingUrl({ carrier: null, storeId: "ksa", awb: "123456" })?.url).toBe(`${GEOHAUL_DEFAULT_TRACK_URL}123456`);
    expect(publicTrackingUrl({ carrier: "aramex", storeId: "ksa", awb: "123456" })?.carrier).toBe("GeoHaul");
  });
  it("me + smsa → no link unless SMSA_PUBLIC_TRACK_URL is set (never guessed)", () => {
    expect(publicTrackingUrl({ carrier: "smsa", storeId: "me", awb: "2901023000" })).toBeNull();
    expect(publicTrackingUrl({ carrier: "smsa", storeId: "ksa", awb: "2901023000" })).toBeNull();
    vi.stubEnv("SMSA_PUBLIC_TRACK_URL", "https://track.example.test/?awb=");
    expect(publicTrackingUrl({ carrier: "smsa", storeId: "me", awb: "2901023000" })).toEqual({ url: "https://track.example.test/?awb=2901023000", label: "Track on SMSA", carrier: "SMSA" });
    vi.stubEnv("SMSA_PUBLIC_TRACK_URL", "http://track.example.test/?awb=");
    expect(publicTrackingUrl({ carrier: "smsa", storeId: "me", awb: "2901023000" })).toBeNull();
  });
  it("invalid AWBs → null", () => {
    for (const awb of ["12 34", "<script>", "abc", "", "x".repeat(41), "12/34"]) expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb })).toBeNull();
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb: null })).toBeNull();
  });
  it("the AWB is URL-encoded", () => {
    vi.stubEnv("GEOHAUL_PUBLIC_TRACK_URL", "https://gh.example.test/track?awb=");
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb: "GH-70 02" })).toBeNull();
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb: "GH-7002" })?.url).toBe(`https://gh.example.test/track?awb=${encodeURIComponent("GH-7002")}`);
  });
  it("a non-https override falls back to the default", () => {
    vi.stubEnv("GEOHAUL_PUBLIC_TRACK_URL", "http://evil.example.test/?awb=");
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb: "GH7002" })?.url).toBe(`${GEOHAUL_DEFAULT_TRACK_URL}GH7002`);
    vi.stubEnv("GEOHAUL_PUBLIC_TRACK_URL", "javascript:alert(1)//");
    expect(publicTrackingUrl({ carrier: "geohaul", storeId: "ksa", awb: "GH7002" })?.url).toBe(`${GEOHAUL_DEFAULT_TRACK_URL}GH7002`);
  });
});
