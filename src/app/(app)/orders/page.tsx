import { redirect } from "next/navigation";

/** The orders list lives on the home page now; keep old links (and their filters) working. */
export default async function OrdersIndex({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of Array.isArray(v) ? v : v ? [v] : []) u.append(k, x);
  const qs = u.toString();
  redirect(qs ? `/?${qs}` : "/");
}
