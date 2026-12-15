import { settingsRedirect } from "@/lib/settings-redirect";

/** Old address: users, tokens and the SKU catalog now live on Settings. */
export default async function AdminRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  settingsRedirect(await searchParams, "users");
}
