/**
 * Carrier working-day calendars, batch runs and next-working-day deadlines.
 *
 * SOP (SMSA, current): 10:00 run Mon–Sat, 15:00 run Mon–Fri, 16:00 handover cutoff
 * Mon–Fri, Saturday morning batch only, Sunday closed. GeoHaul times are NOT assumed:
 * its calendar must be verified and configured separately (see DEFAULT_GEOHAUL_CALENDAR).
 */
import type { CalendarConfig } from "@/db/schema";
import { addDays, localDate, weekdayOf, zonedToUtc } from "./time";

export interface CalendarVersion {
  id: number;
  version: number;
  effectiveFrom: string;
  timezone: string;
  config: CalendarConfig;
  verified: boolean;
}

export const DEFAULT_SMSA_CALENDAR: CalendarConfig = {
  days: {
    mon: { open: true, batches: ["10:00", "15:00"], cutoff: "16:00" },
    tue: { open: true, batches: ["10:00", "15:00"], cutoff: "16:00" },
    wed: { open: true, batches: ["10:00", "15:00"], cutoff: "16:00" },
    thu: { open: true, batches: ["10:00", "15:00"], cutoff: "16:00" },
    fri: { open: true, batches: ["10:00", "15:00"], cutoff: "16:00" },
    // Saturday: morning batch only. Cutoff time is a placeholder to verify with SMSA.
    sat: { open: true, batches: ["10:00"], cutoff: "13:00" },
    sun: { open: false, batches: [], cutoff: null },
  },
  holidays: [],
};

/** Placeholder only — marked unverified until GeoHaul confirms pickup days and cutoff. */
export const DEFAULT_GEOHAUL_CALENDAR: CalendarConfig = {
  days: {
    mon: { open: true, batches: ["11:00"], cutoff: "14:00" },
    tue: { open: true, batches: ["11:00"], cutoff: "14:00" },
    wed: { open: true, batches: ["11:00"], cutoff: "14:00" },
    thu: { open: true, batches: ["11:00"], cutoff: "14:00" },
    fri: { open: false, batches: [], cutoff: null },
    sat: { open: false, batches: [], cutoff: null },
    sun: { open: true, batches: ["11:00"], cutoff: "14:00" },
  },
  holidays: [],
};

/** Latest version effective on `dateStr`. */
export function pickCalendarVersion(versions: CalendarVersion[], dateStr: string): CalendarVersion | null {
  const eligible = versions.filter((v) => v.effectiveFrom <= dateStr).sort((a, b) => b.version - a.version);
  return eligible[0] ?? null;
}

export function isWorkingDay(cal: CalendarVersion, dateStr: string): boolean {
  const day = cal.config.days[weekdayOf(dateStr)];
  return !!day?.open && !!day.cutoff && !cal.config.holidays.includes(dateStr);
}

export function nextWorkingDay(cal: CalendarVersion, dateStr: string): string {
  let d = dateStr;
  for (let i = 0; i < 60; i++) {
    d = addDays(d, 1);
    if (isWorkingDay(cal, d)) return d;
  }
  throw new Error(`Calendar ${cal.id} has no working day within 60 days of ${dateStr}`);
}

export function cutoffAt(cal: CalendarVersion, dateStr: string): Date | null {
  const day = cal.config.days[weekdayOf(dateStr)];
  if (!isWorkingDay(cal, dateStr) || !day.cutoff) return null;
  return zonedToUtc(dateStr, day.cutoff, cal.timezone);
}

/**
 * Next-working-day target: an item that became dispatch-eligible on local day D must be
 * handed over no later than the carrier cutoff of the first working day after D.
 * Example: eligible Friday → due Saturday cutoff (lane open); eligible Saturday or
 * Sunday → due Monday cutoff.
 */
export function computeDueBy(cal: CalendarVersion, eligibleAt: Date): { dueBy: Date; dueDate: string } {
  const eligibleDate = localDate(eligibleAt, cal.timezone);
  const dueDate = nextWorkingDay(cal, eligibleDate);
  const due = cutoffAt(cal, dueDate);
  if (!due) throw new Error("Calendar returned a working day without cutoff");
  return { dueBy: due, dueDate };
}

/**
 * Which batch run picks up an item that became eligible at `at`. A run includes items
 * that arrived up to its start time; anything after the last batch of the day rolls into
 * the next open run.
 */
export function assignRun(cal: CalendarVersion, at: Date): { runDate: string; runSlot: string; runAt: Date } {
  let d = localDate(at, cal.timezone);
  for (let i = 0; i < 60; i++) {
    if (isWorkingDay(cal, d)) {
      const batches = [...cal.config.days[weekdayOf(d)].batches].sort();
      for (const slot of batches) {
        const runAt = zonedToUtc(d, slot, cal.timezone);
        if (runAt.getTime() >= at.getTime()) return { runDate: d, runSlot: slot, runAt };
      }
    }
    d = addDays(d, 1);
  }
  throw new Error("No batch run found within 60 days");
}

/** Window of a batch run: items arriving after the previous run start up to this run's start. */
export function runWindow(cal: CalendarVersion, runDate: string, runSlot: string): { start: Date; end: Date } {
  const end = zonedToUtc(runDate, runSlot, cal.timezone);
  // previous run: earlier slot same day, else last slot of previous working day
  const sameDay = [...cal.config.days[weekdayOf(runDate)].batches].sort().filter((s) => s < runSlot);
  if (sameDay.length) return { start: zonedToUtc(runDate, sameDay[sameDay.length - 1], cal.timezone), end };
  let d = runDate;
  for (let i = 0; i < 60; i++) {
    d = addDays(d, -1);
    if (isWorkingDay(cal, d)) {
      const b = [...cal.config.days[weekdayOf(d)].batches].sort();
      if (b.length) return { start: zonedToUtc(d, b[b.length - 1], cal.timezone), end };
    }
  }
  return { start: new Date(end.getTime() - 86400000), end };
}

export type DuePriority = "overdue" | "due_today" | "due_later" | "none";

/** Priority for open work: overdue first, then today-due, then later; oldest first within each. */
export function duePriority(dueBy: Date | null, now: Date, tz: string, handedOver: boolean): DuePriority {
  if (!dueBy || handedOver) return "none";
  if (now.getTime() > dueBy.getTime()) return "overdue";
  if (localDate(dueBy, tz) === localDate(now, tz)) return "due_today";
  return "due_later";
}

export function validateCalendarConfig(cfg: CalendarConfig): string[] {
  const errs: string[] = [];
  const re = /^([01]\d|2[0-3]):[0-5]\d$/;
  for (const [k, day] of Object.entries(cfg.days)) {
    if (day.open && !day.cutoff) errs.push(`${k}: open day needs a cutoff`);
    if (day.cutoff && !re.test(day.cutoff)) errs.push(`${k}: invalid cutoff ${day.cutoff}`);
    for (const b of day.batches) if (!re.test(b)) errs.push(`${k}: invalid batch ${b}`);
    if (day.open && day.batches.length === 0) errs.push(`${k}: open day needs at least one batch`);
  }
  for (const h of cfg.holidays) if (!/^\d{4}-\d{2}-\d{2}$/.test(h)) errs.push(`invalid holiday ${h}`);
  return errs;
}
