/**
 * Reads the /pod form (pure, tested): defaults to the last 7 days (today included, never before
 * the operations window), the user's store choice, and the fulfilled-date basis. Validation
 * uses the same rules as the export route (validatePodRange / parsePodBasis), so a range the
 * page accepts is one the download accepts.
 */
import { addDays, localDate, OPS_TZ } from "@/domain/time";
import { opsWindowStartDate } from "@/domain/window";
import { ValidationError } from "@/services/actor";
import { parsePodBasis, validatePodRange, type PodBasis } from "@/services/pod";
import type { PodFormValues } from "./pod-form";

export const POD_DEFAULT_DAYS = 7;

export interface PodPageState {
  values: PodFormValues;
  minDate: string;
  maxDate: string;
  /** Plain message when the range or basis is not valid (no preview, no download). */
  error: string | null;
  /** The store to export, null = every store of the user. */
  storeId: string | null;
  /** /api/exports/pod?… for a valid request, else null. */
  downloadHref: string | null;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined;

export function podPageState(sp: Record<string, string | string[] | undefined>, opts: { now: Date; storeIds: readonly string[]; defaultStore?: string }): PodPageState {
  const today = localDate(opts.now, OPS_TZ);
  const minDate = opsWindowStartDate(opts.now);
  const fallbackFrom = addDays(today, -(POD_DEFAULT_DAYS - 1));
  const from = one(sp.from) ?? (fallbackFrom < minDate ? minDate : fallbackFrom);
  const to = one(sp.to) ?? today;

  const allowAll = opts.storeIds.length > 1;
  const pick = (v: string | undefined) => (v === "all" && allowAll) || (v && v !== "all" && opts.storeIds.includes(v)) ? v : undefined;
  const store = pick(one(sp.store)) ?? pick(opts.defaultStore) ?? (allowAll ? "all" : (opts.storeIds[0] ?? "all"));

  const rawBasis = one(sp.basis);
  const basis = parsePodBasis(rawBasis);
  const values: PodFormValues = { from, to, store, basis: basis ?? "fulfilled" };

  let error: string | null = null;
  try {
    if (!basis) throw new ValidationError("Choose fulfilled date or delivered date.");
    validatePodRange(from, to, opts.now);
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    error = e.message;
  }
  const storeId = store === "all" ? null : store;
  const downloadHref = error ? null : `/api/exports/pod?${new URLSearchParams({ from, to, store, basis: values.basis }).toString()}`;
  return { values, minDate, maxDate: today, error, storeId, downloadHref };
}
