import Link from "next/link";
import type { BoardResult, FreshnessItem } from "@/services/board";
import { ageWords } from "@/domain/order-stage";

/** Honest banners about what the data can and cannot tell (spec §A.6). */
export function BoardBanners({ banners, capped = false, staleWhat = "Orders" }: { banners: BoardResult["banners"]; capped?: boolean; staleWhat?: string }) {
  return (
    <>
      {banners.demo && (
        <p role="note" className="rounded-xl border border-[#cfd8fb] bg-[#eef1fd] px-4 py-2.5 text-sm text-[#2a41ad]">
          <strong>Demo data – not your real orders.</strong> Nothing here is sent to Shopify, SMSA or GeoHaul.
        </p>
      )}
      {banners.trackingUnverified && (
        <p role="note" className="rounded-xl border border-[#f1d58c] bg-[#fdf3dc] px-4 py-2.5 text-sm text-[#6b4100]">
          Live tracking from SMSA isn&apos;t confirmed yet. Orders after &lsquo;AWB created&rsquo; may show late. What the carrier says is shown in quotes.
        </p>
      )}
      {banners.staleStores.length > 0 && (
        <p role="note" className="rounded-xl border border-[#f1d58c] bg-[#fdf3dc] px-4 py-2.5 text-sm text-[#6b4100]">
          {staleWhat} from {banners.staleStores.map((s) => s.toUpperCase()).join(" and ")} may be out of date – the last update from Shopify is old or incomplete.{" "}
          <Link href="/settings#connections" className="font-medium underline">
            Check data sources
          </Link>
        </p>
      )}
      {capped && (
        <p role="note" className="rounded-xl border border-[#f1d58c] bg-[#fdf3dc] px-4 py-2.5 text-sm text-[#6b4100]">
          Too many delivered and cancelled orders in these dates – only the newest are shown. Narrow the dates to see the rest. Open orders are always all shown.
        </p>
      )}
    </>
  );
}

const KIND_WORDS: Record<FreshnessItem["kind"], string> = { shopify: "Orders", smsa: "SMSA tracking", geohaul: "GeoHaul" };

/** "Orders updated 5 min ago · SMSA tracking updated 1 h ago · GeoHaul: check with the link" (§K). */
export function FreshnessLine({ items, now }: { items: FreshnessItem[]; now: Date }) {
  if (!items.length) return null;
  const parts = items.map((f) => {
    const name = KIND_WORDS[f.kind];
    if (f.label === "Not connected") return { text: f.kind === "geohaul" ? "GeoHaul: not connected – check with the Track on GeoHaul link" : `${name}: not connected`, bad: f.kind !== "geohaul" };
    if (!f.at) return { text: `${name}: never updated`, bad: true };
    const ago = ageWords(now.getTime() - f.at.getTime());
    const bad = f.label === "Stale" || f.label === "Error" || f.label === "Coverage incomplete";
    return { text: `${name} updated ${ago} ago${bad ? (f.label === "Error" ? " – last try failed" : " – may be out of date") : ""}`, bad };
  });
  const anyBad = parts.some((p) => p.bad);
  return (
    <p className="text-xs text-muted">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && " · "}
          <span className={p.bad ? "font-medium text-[#8a5300]" : undefined}>{p.text}</span>
        </span>
      ))}
      {anyBad && (
        <>
          {" "}
          ·{" "}
          <Link href="/settings#connections" className="font-medium text-link hover:underline">
            Data sources
          </Link>
        </>
      )}
    </p>
  );
}
