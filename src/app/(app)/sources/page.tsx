import { settingsRedirect } from "@/lib/settings-redirect";

/** Old address: data sources now live on Settings. Keeps the ?shopify= result of old links. */
export default async function SourcesRedirect({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  settingsRedirect(await searchParams, "connections");
}
