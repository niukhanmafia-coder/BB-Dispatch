/**
 * Pure rules for the KSA AWB check form (docs/PIVOT.md "KSA AWB check"). Shared by the browser
 * form (awb-check-list.tsx) and the tests. The server (confirmAwbContents) checks everything
 * again; these only give the coordinator an early, plain answer.
 *
 * No personal data here: SKUs, quantities, AWBs and order numbers only.
 */

/** Same caps as src/services/awb-contents.ts (kept here so the browser bundle stays server-free). */
export const AWB_FORM_MAX_LINES = 50;
export const AWB_FORM_MAX_QTY = 999;

export interface AwbOwed {
  sku: string;
  title: string;
  /** Units still owed to the customer for this SKU on the order. */
  stillOwed: number;
  /** Of those, units not already in another AWB: the most this AWB can take. */
  open: number;
}

/** One editable SKU × qty row of the form. `qty` is the raw text of the field. */
export interface ContentsRow {
  key: string;
  sku: string;
  qty: string;
}

export interface ContentsCheck {
  /** Lines to send (same SKU merged, qty 0 / blank rows left out). */
  lines: { sku: string; qty: number }[];
  /** Plain messages, one per problem. Empty = ready to confirm. */
  errors: string[];
  /** Row keys with a problem (for aria-invalid). */
  badRows: string[];
}

const norm = (v: string) => v.trim().toUpperCase();

/** SKUs the coordinator can pick: the order's SKUs that can still go in an AWB. */
export function pickableSkus(owed: AwbOwed[]): AwbOwed[] {
  return owed.filter((o) => o.open > 0);
}

/** Starting rows: the Shopify prefill, else one row with the order's only open SKU (or blank). */
export function initialRows(prefill: { sku: string; qty: number }[], owed: AwbOwed[], key: (i: number) => string = (i) => `r${i}`): ContentsRow[] {
  const pickable = pickableSkus(owed);
  const known = new Set(pickable.map((o) => norm(o.sku)));
  const rows = prefill.filter((p) => known.has(norm(p.sku)) && p.qty > 0).map((p, i) => ({ key: key(i), sku: pickable.find((o) => norm(o.sku) === norm(p.sku))!.sku, qty: String(p.qty) }));
  if (rows.length) return rows;
  return [{ key: key(0), sku: pickable.length === 1 ? pickable[0].sku : "", qty: "" }];
}

/**
 * Checks the rows against what the order still owes. Blank rows and qty 0 are skipped (as the
 * server action does); at least one line must remain.
 */
export function checkRows(rows: ContentsRow[], owed: AwbOwed[]): ContentsCheck {
  const errors: string[] = [];
  const bad = new Set<string>();
  const bySku = new Map(owed.map((o) => [norm(o.sku), o]));
  const totals = new Map<string, { qty: number; keys: string[] }>();
  if (rows.length > AWB_FORM_MAX_LINES) errors.push(`At most ${AWB_FORM_MAX_LINES} lines per AWB.`);
  for (const r of rows) {
    const sku = norm(r.sku);
    const raw = r.qty.trim();
    if (!sku && !raw) continue; // blank row
    if (!sku) {
      errors.push("Pick a SKU for each line, or remove the empty line.");
      bad.add(r.key);
      continue;
    }
    const o = bySku.get(sku);
    if (!o) {
      errors.push(`${sku} is not on this order.`);
      bad.add(r.key);
      continue;
    }
    if (!/^\d+$/.test(raw) || Number(raw) > AWB_FORM_MAX_QTY) {
      errors.push(`Quantity for ${o.sku} must be a whole number from 0 to ${AWB_FORM_MAX_QTY}.`);
      bad.add(r.key);
      continue;
    }
    const qty = Number(raw);
    if (qty === 0) continue;
    const t = totals.get(sku) ?? { qty: 0, keys: [] };
    t.qty += qty;
    t.keys.push(r.key);
    totals.set(sku, t);
  }
  for (const [sku, t] of totals) {
    const o = bySku.get(sku)!;
    if (t.qty > o.open) {
      errors.push(o.open === 0 ? `${o.sku}: nothing left to put in this AWB.` : `${o.sku}: at most ${o.open} can go in this AWB (you entered ${t.qty}).`);
      for (const k of t.keys) bad.add(k);
    }
  }
  const lines = [...totals.entries()].map(([sku, t]) => ({ sku: bySku.get(sku)!.sku, qty: t.qty })).sort((a, b) => a.sku.localeCompare(b.sku));
  if (!lines.length && !errors.length) errors.push("Add at least one SKU and quantity.");
  return { lines, errors, badRows: [...bad] };
}

/**
 * True when the lines take everything the order can still put in an AWB (every open unit of
 * every SKU). With other unchecked AWBs on the order, those would be left with nothing.
 */
export function takesEverything(lines: { sku: string; qty: number }[], owed: AwbOwed[]): boolean {
  const open = owed.filter((o) => o.open > 0);
  if (!lines.length || !open.length) return false;
  const qty = new Map<string, number>();
  for (const l of lines) qty.set(norm(l.sku), (qty.get(norm(l.sku)) ?? 0) + l.qty);
  return open.every((o) => (qty.get(norm(o.sku)) ?? 0) >= o.open);
}

/** Units in the rows (for the "n units" line next to the button). */
export function unitsOf(lines: { qty: number }[]): number {
  return lines.reduce((n, l) => n + l.qty, 0);
}

/** Shopify's fulfilment status in plain words, e.g. "IN_TRANSIT" → "In transit". */
export function fulfilmentStatusText(status: string | null | undefined): string {
  const v = String(status ?? "").trim();
  if (!v) return "No update yet";
  const words = v.replace(/[^A-Za-z0-9_ ]/g, "").replace(/_/g, " ").toLowerCase().trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "No update yet";
}

export function fulfilmentStatusTone(status: string | null | undefined): "green" | "blue" | "red" | "amber" | "neutral" {
  const v = String(status ?? "").toUpperCase();
  if (v === "DELIVERED") return "green";
  if (["ATTEMPTED_DELIVERY", "NOT_DELIVERED", "FAILURE"].includes(v)) return "red";
  if (v === "DELAYED") return "amber";
  if (["CARRIER_PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY"].includes(v)) return "blue";
  return "neutral";
}
