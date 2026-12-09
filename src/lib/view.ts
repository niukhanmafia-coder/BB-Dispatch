import "server-only";
import { cookies } from "next/headers";
import type { StoreFilter } from "@/services/queries";

/** The store switcher value (All / ME / KSA), from an explicit ?store= or the saved cookie. */
export async function currentStore(param?: string | null): Promise<StoreFilter> {
  const v = param ?? (await cookies()).get("bbd_store")?.value;
  return v === "me" || v === "ksa" ? v : "all";
}
