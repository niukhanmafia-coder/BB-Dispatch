/**
 * Pure helpers for the Team performance page (docs/OPS_DASHBOARD.md §B.4).
 * Periods use GST (Asia/Dubai) day boundaries and end "now".
 */
import { addDays, localDate, OPS_TZ, zonedToUtc } from "./time";

export type Period = "today" | "7d" | "14d" | "30d";
export const PERIODS: { id: Period; label: string; days: number }[] = [
  { id: "today", label: "Today", days: 1 },
  { id: "7d", label: "Last 7 days", days: 7 },
  { id: "14d", label: "Last 14 days", days: 14 },
  { id: "30d", label: "Last 30 days", days: 30 },
];

export function isPeriod(v: unknown): v is Period {
  return v === "today" || v === "7d" || v === "14d" || v === "30d";
}

/** GST dates (YYYY-MM-DD) for the last `n` days ending with today, oldest first. */
export function lastDays(n: number, now: Date): string[] {
  const today = localDate(now, OPS_TZ);
  return Array.from({ length: n }, (_, i) => addDays(today, i - (n - 1)));
}

/** Period window: from the start (00:00 GST) of its first day until `now`. */
export function periodRange(p: Period, now: Date): { from: Date; to: Date; days: string[] } {
  const n = PERIODS.find((x) => x.id === p)?.days ?? 7;
  const days = lastDays(n, now);
  return { from: zonedToUtc(days[0], "00:00", OPS_TZ), to: now, days };
}

/** Days shown in the trend: the period's own days for 7/14 days, otherwise the last 14 days. */
export function trendDays(p: Period, now: Date): string[] {
  return p === "7d" ? lastDays(7, now) : lastDays(14, now);
}

/** Arithmetic mean; null for an empty list. */
export function mean(xs: number[]): number | null {
  if (!xs.length) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export type DurationUnit = "min" | "h" | "days";

/** The unit formatDuration picks for a value: min under 1 h, h under 48 h, else days. */
export function durationUnit(ms: number | null): DurationUnit {
  const v = Math.max(0, ms ?? 0);
  return v < 3_600_000 ? "min" : v < 48 * 3_600_000 ? "h" : "days";
}

/**
 * "45 min" under 1 h, "5.2 h" under 48 h, else "2.1 days"; "—" for null. Pass `unit` to force
 * one unit (e.g. the headline's), so a store split reads "ME 9.4 days · KSA 1.7 days".
 */
export function formatDuration(ms: number | null, unit?: DurationUnit): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const v = Math.max(0, ms);
  const u = unit ?? durationUnit(v);
  if (u === "min") return `${Math.round(v / 60_000)} min`;
  if (u === "h") return `${(v / 3_600_000).toFixed(1)} h`;
  return `${(v / 86_400_000).toFixed(1)} days`;
}
