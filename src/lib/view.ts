import "server-only";
import { cookies } from "next/headers";
import { parseStoreFilter, type StoreFilter } from "@/services/queries";

/**
 * The store switcher value ("all" or a store id), from an explicit ?store= or the saved
 * cookie. With `allowed` (the user's stores) a store outside it reads as "all"; every query
 * also intersects the value with the actor's stores (storeScope), so a stale cookie is harmless.
 */
export async function currentStore(param?: string | null, allowed?: readonly string[]): Promise<StoreFilter> {
  const v = param ?? (await cookies()).get("bbd_store")?.value;
  return parseStoreFilter(v, allowed);
}
