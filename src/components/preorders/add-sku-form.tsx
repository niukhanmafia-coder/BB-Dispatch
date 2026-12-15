import { ActionForm } from "@/components/action-form";
import { input, label } from "@/components/ui";
import { addPreorderSkuAction } from "@/app/actions/preorder-skus";
import { PREORDER_NOTE_MAX } from "@/services/preorder-skus";

export interface StoreChoice {
  id: string;
  name: string;
}

/**
 * "Add SKU": mark a SKU as pre-order for one store or all stores. Marking the same SKU and
 * store again updates its ETA and note (the service upserts). The server checks the
 * permission and the store again; this form only offers the user's own stores.
 */
export function AddSkuForm({ stores, allowAll, defaultStore }: { stores: StoreChoice[]; allowAll: boolean; defaultStore?: string }) {
  return (
    <ActionForm action={addPreorderSkuAction} submit="Mark as pre-order" className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label htmlFor="pre-sku" className={label}>
            SKU
          </label>
          <input
            id="pre-sku"
            name="sku"
            required
            maxLength={64}
            pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
            title="Letters, numbers, dot and dash"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            placeholder="e.g. FDM-0001"
            className={`${input} mt-1 font-mono uppercase placeholder:normal-case placeholder:font-sans`}
          />
        </div>
        <div>
          <label htmlFor="pre-store" className={label}>
            Store
          </label>
          <select id="pre-store" name="store" required defaultValue={defaultStore ?? ""} className={`${input} mt-1`}>
            <option value="" disabled>
              Choose a store
            </option>
            {allowAll && <option value="all">All stores</option>}
            {stores.map((st) => (
              <option key={st.id} value={st.id}>
                {st.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="pre-eta" className={label}>
            ETA <span className="font-normal">(optional)</span>
          </label>
          <input id="pre-eta" name="eta" type="date" className={`${input} mt-1`} />
        </div>
        <div>
          <label htmlFor="pre-note" className={label}>
            Note <span className="font-normal">(optional)</span>
          </label>
          <input id="pre-note" name="note" maxLength={PREORDER_NOTE_MAX} autoComplete="off" placeholder="e.g. Container arrives week 52" className={`${input} mt-1`} />
        </div>
      </div>
      <p className="text-xs text-muted">Orders with this SKU that are not packed yet wait in Pre-order hold until you release the SKU. Orders that already have an AWB are not held.</p>
    </ActionForm>
  );
}
