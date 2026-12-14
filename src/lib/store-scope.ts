/**
 * Plain label for a store view: "ME + KSA" for "all" (the stores the person can see, in store
 * order), otherwise the one store's code. Pure: safe in server and client components.
 */
export function storeScopeText(store: string, storeIds: readonly string[], all = "All stores"): string {
  if (store !== "all") return store.toUpperCase();
  return storeIds.length ? storeIds.map((x) => x.toUpperCase()).join(" + ") : all;
}
