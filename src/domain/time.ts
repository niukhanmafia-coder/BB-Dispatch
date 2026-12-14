/**
 * Timezone helpers. Dispatch operations run on Asia/Dubai; carrier calendars may carry
 * their own zone. All comparisons happen on absolute instants (UTC Date objects).
 */
export const OPS_TZ = "Asia/Dubai";

export type WeekdayKey = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const WEEKDAYS: WeekdayKey[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function zonedParts(d: Date, tz: string) {
  const parts = Object.fromEntries(fmt(tz).formatToParts(d).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** Offset of `tz` from UTC at instant `d`, in milliseconds (e.g. +4h for Dubai). */
export function tzOffsetMs(d: Date, tz: string): number {
  const p = zonedParts(d, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** Local calendar date (YYYY-MM-DD) of an instant in a zone. */
export function localDate(d: Date, tz: string = OPS_TZ): string {
  const p = zonedParts(d, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Converts a local wall-clock date+time in `tz` to an absolute instant. */
export function zonedToUtc(dateStr: string, hhmm: string, tz: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  const off1 = tzOffsetMs(new Date(guess), tz);
  let result = guess - off1;
  const off2 = tzOffsetMs(new Date(result), tz);
  if (off2 !== off1) result = guess - off2;
  return new Date(result);
}

export function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export function weekdayOf(dateStr: string): WeekdayKey {
  const [y, m, d] = dateStr.split("-").map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** Formats an instant for display with an explicit zone label, e.g. "Tue 09 Dec 16:00 GST". */
export function formatInZone(d: Date | null | undefined, tz: string = OPS_TZ, opts: { withDate?: boolean; withWeekday?: boolean } = {}): string {
  if (!d) return "—";
  const { withDate = true, withWeekday = true } = opts;
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hourCycle: "h23",
    ...(withWeekday ? { weekday: "short" } : {}),
    ...(withDate ? { day: "2-digit", month: "short" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${f.format(d)} ${tzLabel(tz)}`;
}

/**
 * Plain relative time of day in GST for people: "today 16:00", "yesterday 16:00",
 * "tomorrow 16:00", otherwise "Fri 11 Dec, 16:00". `dayOnly` drops the time ("Fri 11 Dec").
 */
export function relativeWhen(d: Date, now: Date, opts: { dayOnly?: boolean; tz?: string } = {}): string {
  const tz = opts.tz ?? OPS_TZ;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const time = `${p.hour}:${p.minute}`;
  const day = localDate(d, tz);
  const today = localDate(now, tz);
  const word = day === today ? "today" : day === addDays(today, -1) ? "yesterday" : day === addDays(today, 1) ? "tomorrow" : null;
  if (word) return opts.dayOnly ? word : `${word} ${time}`;
  const date = `${p.weekday} ${p.day} ${p.month}`;
  return opts.dayOnly ? date : `${date}, ${time}`;
}

export function tzLabel(tz: string): string {
  if (tz === "Asia/Dubai" || tz === "Asia/Muscat") return "GST";
  if (tz === "Asia/Riyadh" || tz === "Asia/Kuwait" || tz === "Asia/Qatar" || tz === "Asia/Bahrain") return "AST";
  if (tz === "UTC") return "UTC";
  return tz;
}

/**
 * Parses a carrier timestamp. Carriers such as SMSA return local wall-clock time with
 * the zone in a separate field. Returns the instant plus whether the zone was assumed.
 */
export function parseSourceTimestamp(
  value: string,
  zoneField: string | null | undefined,
  fallbackTz: string,
): { at: Date; tzAssumed: boolean; zone: string } {
  const v = value.trim();
  // Already absolute (ISO with Z or offset)
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(v) && /T|\d{2}:\d{2}/.test(v)) {
    const at = new Date(v);
    if (!Number.isNaN(at.getTime())) return { at, tzAssumed: false, zone: "embedded" };
  }
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  const dm = v.match(/^(\d{2})\/(\d{2})\/(\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?/); // DD/MM/YYYY HH:MM
  let y: number, mo: number, d: number, hh: number, mi: number, ss: number;
  if (m) {
    [y, mo, d, hh, mi, ss] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  } else if (dm) {
    [d, mo, y, hh, mi, ss] = [dm[1], dm[2], dm[3], dm[4], dm[5], dm[6] ?? "0"].map(Number);
  } else {
    const at = new Date(v);
    if (Number.isNaN(at.getTime())) throw new Error(`Unparseable timestamp: ${v}`);
    return { at, tzAssumed: true, zone: fallbackTz };
  }
  const wall = Date.UTC(y, mo - 1, d, hh, mi, ss);
  const z = (zoneField ?? "").trim();
  const off = z.match(/^(?:GMT|UTC)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i);
  if (off) {
    const sign = off[1] === "-" ? -1 : 1;
    const ms = sign * (Number(off[2]) * 3600000 + Number(off[3] ?? 0) * 60000);
    return { at: new Date(wall - ms), tzAssumed: false, zone: z };
  }
  if (z && isIanaZone(z)) {
    const p = (n: number) => String(n).padStart(2, "0");
    const at = zonedToUtc(`${y}-${p(mo)}-${p(d)}`, `${p(hh)}:${p(mi)}`, z);
    return { at: new Date(at.getTime() + ss * 1000), tzAssumed: false, zone: z };
  }
  const p = (n: number) => String(n).padStart(2, "0");
  const at = zonedToUtc(`${y}-${p(mo)}-${p(d)}`, `${p(hh)}:${p(mi)}`, fallbackTz);
  return { at: new Date(at.getTime() + ss * 1000), tzAssumed: true, zone: fallbackTz };
}

function isIanaZone(z: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return z.includes("/");
  } catch {
    return false;
  }
}

export function hoursBetween(a: Date, b: Date) {
  return (b.getTime() - a.getTime()) / 3600000;
}
