/** Plain-text helpers for the Pre-orders and POD pages (pure; safe on server and client). */

/** "2026-12-17" → "17 Dec 2026" (a calendar day, no time zone shift). */
export function dayText(d: string | null | undefined): string {
  if (!d) return "—";
  const t = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** 0 → "under a day", 1 → "1 day", 5 → "5 days". */
export function daysText(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n <= 0) return "under a day";
  return n === 1 ? "1 day" : `${n} days`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A store's name for a select or a sentence: "UAE (ME)", "Saudi (KSA)". */
export function storeName(st: { id: string; countryLabel?: string | null }): string {
  const code = st.id.toUpperCase();
  return st.countryLabel ? `${st.countryLabel} (${code})` : code;
}
