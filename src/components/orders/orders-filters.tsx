import Link from "next/link";
import { Search } from "lucide-react";
import { setStoreAction } from "@/app/actions";
import { STAGE_META, WORKING_STAGES } from "@/domain/order-stage";
import { btn, cx, input, label } from "@/components/ui";
import type { BoardParams } from "./params";
import { opsWindowText } from "@/domain/window";

/** Store view buttons (same cookie as the sidebar switcher). */
export function StoreSwitch({ store, storeIds }: { store: string; storeIds: string[] }) {
  const opts = [{ v: "all", l: "All stores" }, ...storeIds.map((s) => ({ v: s, l: s === "me" ? "ME (UAE)" : s === "ksa" ? "KSA (Saudi)" : s.toUpperCase() }))];
  if (storeIds.length < 2) return null;
  return (
    <form action={setStoreAction} aria-label="Which store" className="flex max-w-full overflow-x-auto rounded-lg bg-chip p-0.5">
      {opts.map((o) => (
        <button key={o.v} name="store" value={o.v} aria-pressed={store === o.v} className={cx("whitespace-nowrap rounded-md px-3 py-1.5 text-[13px] font-semibold transition-colors", store === o.v ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink")}>
          {o.l}
        </button>
      ))}
    </form>
  );
}

/**
 * Filters as a plain GET form: the URL holds all state and it works without JavaScript.
 * `dates=false` on Needs action (that list ignores the date range).
 */
export function OrdersFilters({ base, p, defaults, minDate, dates = true, stage = true, alex = true }: { base: string; p: BoardParams; defaults: { from: string; to: string }; /** First day of the operations window (YYYY-MM-DD); the server clamps to it too. */ minDate?: string; dates?: boolean; stage?: boolean; /** ALEX filter (openclaw.view only). */ alex?: boolean }) {
  const atLeastMin = (v: string) => (minDate && v && v < minDate ? minDate : v);
  const active = !!(p.q || p.late || (alex && p.alex) || (p.stage && p.stage !== "all") || (dates && (p.from || p.to)));
  return (
    <form action={base} method="get" role="search" aria-label="Filter orders" className="rounded-xl border border-line bg-surface p-4">
      {p.store && <input type="hidden" name="store" value={p.store} />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-12 md:items-end">
        {stage && (
          <div className="col-span-2 md:col-span-3">
            <label htmlFor="f-stage" className={label}>
              Stage
            </label>
            <select id="f-stage" name="stage" defaultValue={p.stage ?? "all"} className={cx(input, "mt-1")}>
              <option value="all">All stages</option>
              <option value="open">All open (not delivered or cancelled)</option>
              <option value="not_delivered">Not delivered yet (on the way, out for delivery, problem)</option>
              {WORKING_STAGES.map((s) => (
                <option key={s} value={s}>
                  {STAGE_META[s].label}
                </option>
              ))}
              <option value="cancelled">{STAGE_META.cancelled.label}</option>
            </select>
          </div>
        )}
        <div className={cx("col-span-2", dates ? "md:col-span-3" : "md:col-span-6")}>
          <label htmlFor="f-q" className={label}>
            Search
          </label>
          <div className="relative mt-1">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-subtle" />
            <input id="f-q" name="q" defaultValue={p.q ?? ""} maxLength={60} placeholder="Order # or AWB" className={cx(input, "pl-8")} />
          </div>
        </div>
        {dates && (
          <>
            <div className="col-span-1 md:col-span-3">
              <label htmlFor="f-from" className={label}>
                From
              </label>
              <input id="f-from" type="date" name="from" min={minDate} defaultValue={atLeastMin(p.from ?? defaults.from)} className={cx(input, "mt-1")} />
            </div>
            <div className="col-span-1 md:col-span-3">
              <label htmlFor="f-to" className={label}>
                To
              </label>
              <input id="f-to" type="date" name="to" min={minDate} defaultValue={atLeastMin(p.to ?? defaults.to)} className={cx(input, "mt-1")} />
            </div>
          </>
        )}
        <div className={cx("col-span-2 flex flex-wrap items-center gap-x-4 gap-y-2", dates ? "md:col-span-12" : "md:col-span-3")}>
          <label className="flex items-center gap-2 text-sm text-ink-3">
            <input type="checkbox" name="late" value="1" defaultChecked={p.late === "1"} className="size-4 accent-accent" /> Late only
          </label>
          {alex && (
          <label className="flex min-w-0 items-center gap-2 text-sm text-ink-3">
            <span className="sr-only">ALEX</span>
            <select name="alex" defaultValue={p.alex ?? ""} aria-label="ALEX (OpenClaw)" className={cx(input, "w-auto py-1.5")}>
              <option value="">ALEX: any</option>
              <option value="with">ALEX has it now</option>
              <option value="none">Not with ALEX</option>
              <option value="1">Ever sent to ALEX</option>
            </select>
          </label>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button className={btn.secondary}>Apply filters</button>
        {active && (
          <Link href={p.store ? `${base}?store=${p.store}` : base} className={btn.ghost}>
            Reset
          </Link>
        )}
        {dates && <span className="text-xs text-muted">Only orders from the {opsWindowText()} are shown. Open orders from that time are always shown; the dates (order date, UAE time) only limit delivered and cancelled orders and cannot go further back. Searching by order # or AWB also looks only at the {opsWindowText()}.</span>}
      </div>
    </form>
  );
}
