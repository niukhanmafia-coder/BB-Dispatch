import { btn, input, label } from "@/components/ui";
import type { PodBasis } from "@/services/pod";

export interface PodFormValues {
  from: string;
  to: string;
  /** "all" or a store id */
  store: string;
  basis: PodBasis;
}

const BASIS_TEXT: Record<PodBasis, { title: string; help: string }> = {
  fulfilled: { title: "Fulfilled date", help: "When the order was fulfilled in Shopify (or the AWB was booked)." },
  delivered: { title: "Delivered date", help: "When the carrier or Shopify reported it delivered. AWBs not delivered yet are left out." },
};

/**
 * The POD range form: a plain GET form back to /pod (works without JavaScript), so the preview
 * below is server-rendered for the chosen range. Dates are limited to the operations window.
 */
export function PodForm({ values, minDate, maxDate, stores, allowAll }: { values: PodFormValues; minDate: string; maxDate: string; stores: { id: string; name: string }[]; allowAll: boolean }) {
  return (
    <form method="get" action="/pod" className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <label htmlFor="pod-from" className={label}>
            From
          </label>
          <input id="pod-from" name="from" type="date" required min={minDate} max={maxDate} defaultValue={values.from} className={`${input} mt-1`} />
        </div>
        <div>
          <label htmlFor="pod-to" className={label}>
            To
          </label>
          <input id="pod-to" name="to" type="date" required min={minDate} max={maxDate} defaultValue={values.to} className={`${input} mt-1`} />
        </div>
        <div>
          <label htmlFor="pod-store" className={label}>
            Store
          </label>
          <select id="pod-store" name="store" defaultValue={values.store} className={`${input} mt-1`}>
            {allowAll && <option value="all">All my stores</option>}
            {stores.map((st) => (
              <option key={st.id} value={st.id}>
                {st.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <fieldset>
        <legend className={label}>Date to use</legend>
        <div className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(Object.keys(BASIS_TEXT) as PodBasis[]).map((b) => (
            <label key={b} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-surface p-3 text-sm has-[:checked]:border-accent-line has-[:checked]:bg-accent-soft has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/30">
              <input type="radio" name="basis" value={b} defaultChecked={values.basis === b} className="mt-0.5 accent-accent" />
              <span>
                <span className="block font-medium text-ink">
                  {BASIS_TEXT[b].title}
                  {b === "fulfilled" && <span className="font-normal text-muted"> (default)</span>}
                </span>
                <span className="block text-xs text-muted">{BASIS_TEXT[b].help}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <button type="submit" className={btn.secondary}>
        Show preview
      </button>
    </form>
  );
}
