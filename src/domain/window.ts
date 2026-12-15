/**
 * The operations window (owner's rule): Dispatch shows, counts, imports and tracks only
 * orders PLACED in the last OPS_WINDOW_DAYS days (default 60, at most 90). Older orders stay in the
 * database untouched (nothing is deleted) but are hidden from every operations screen,
 * export, ALEX tool and agent endpoint, are not imported by the Shopify sync, are not
 * tracked with the carriers and cannot be changed.
 *
 * The window is today and the OPS_WINDOW_DAYS − 1 days before it, in UAE time: it starts at
 * 00:00 UAE time (Asia/Dubai, no daylight saving) on the day OPS_WINDOW_DAYS − 1 days before
 * today. So:
 *  - an order older than OPS_WINDOW_DAYS days is never shown (the oldest order inside is
 *    OPS_WINDOW_DAYS − 1 days plus the part of today that has passed, i.e. under N days);
 *  - with N = 60: an order placed 59 days ago or less is always shown; one placed between 59
 *    and 60 days ago is hidden from 00:00 UAE on the day its 60th day begins;
 *  - the start stays the same for the whole operations day, so the sidebar badges, the home
 *    cards and the pages of one request always agree;
 *  - it is a fixed UTC instant that can go straight into a Shopify search string.
 *
 * Always pass the `now` of the request / run (requestNow(), a run's start, a test's anchor).
 */
import { addDays, localDate, OPS_TZ, zonedToUtc } from "./time";

/** The owner's rule (docs/PIVOT.md): the board, funnel and POD cover the last 60 days. */
export const OPS_WINDOW_DAYS = 60;
const MIN_DAYS = 30;
/** Never more than 90 days, whatever the setting says: a larger setting must not show older orders. */
export const OPS_WINDOW_MAX_DAYS = 90;
const MAX_DAYS = OPS_WINDOW_MAX_DAYS;

/**
 * Days in the window: OPS_WINDOW_DAYS from the environment when set (clamped 30–90; a bad value
 * never stops the app), else 60.
 * Read on every call so a redeploy or a test applies it.
 */
export function opsWindowDays(): number {
  const raw = typeof process !== "undefined" ? process.env.OPS_WINDOW_DAYS?.trim() : undefined;
  const n = raw ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return OPS_WINDOW_DAYS;
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, Math.round(n)));
}

/** First UAE calendar day inside the window (YYYY-MM-DD), for date pickers and copy. */
export function opsWindowStartDate(now: Date): string {
  return addDays(localDate(now, OPS_TZ), -(opsWindowDays() - 1));
}

/** The window start: 00:00 UAE time on opsWindowStartDate(now). Orders placed before it are hidden. */
export function opsWindowStart(now: Date): Date {
  return zonedToUtc(opsWindowStartDate(now), "00:00", OPS_TZ);
}

/** True when an order placed at `placedAt` is inside the window. */
export function inOpsWindow(placedAt: Date, now: Date): boolean {
  return placedAt.getTime() >= opsWindowStart(now).getTime();
}

/** "last 60 days" */
export function opsWindowText(): string {
  return `last ${opsWindowDays()} days`;
}

/** Plain line for the home page and Sources: "Showing orders from the last 60 days." */
export function opsWindowNote(): string {
  return `Showing orders from the ${opsWindowText()}.`;
}

/** Plain message for an order placed before the window (order page, actions, tracking, ALEX). */
export function tooOldMessage(): string {
  return `This order is older than ${opsWindowDays()} days and is no longer tracked here.`;
}
