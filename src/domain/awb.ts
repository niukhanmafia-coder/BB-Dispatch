/**
 * Tracking numbers typed into Shopify by people: one cleaning rule for every place that turns a
 * Shopify tracking number into a parcel AWB or matches the two (writer, matching, AWB checks).
 *  - whitespace anywhere is removed ("2312 3456 7890" → "231234567890"),
 *  - a leading "#" is removed, letters are upper-cased,
 *  - dashes are removed from an otherwise all-digit number ("2312-3456-7890"),
 *  - a value that is a link or a sentence rather than a number (contains "/", ":", or is longer
 *    than 40 characters, or has characters other than letters, digits and "-") is NOT an AWB:
 *    null, so no parcel is made for it (it stays visible on the Shopify fulfilment).
 * Carrier text is data: nothing here interprets it beyond these rules.
 */
export function cleanTrackingNumber(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  let v = String(raw).replace(/\s+/g, "").replace(/^#+/, "").toUpperCase();
  if (!v) return null;
  if (/[/:]/.test(v) || v.length > 40 || !/^[A-Z0-9-]+$/.test(v)) return null;
  if (/^[0-9-]+$/.test(v)) v = v.replace(/-/g, "");
  return v || null;
}

/**
 * Key to compare a Shopify tracking number with a parcel AWB: the cleaned number, or (for a
 * value that is not a valid AWB) the trimmed, upper-cased text, so nothing matches by accident.
 */
export function trackingKey(raw: string | null | undefined): string {
  return cleanTrackingNumber(raw) ?? String(raw ?? "").trim().toUpperCase();
}
