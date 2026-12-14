/**
 * Carriers & sources → "Shopify stores": one row per store with its connection in plain
 * English, "Connect store" / "Reconnect" / "Disconnect" and "Edit store" for the Admin / Owner,
 * "Add a store", and the one-time Shopify setup note. Server component: it receives names,
 * dates and scope lists only — never a token or a secret.
 *
 * Connect is a plain link to /api/shopify/connect (a form would be blocked by the page's CSP
 * `form-action 'self'` when the answer redirects to Shopify). The server checks the permission
 * again; hiding the buttons here is only for clarity.
 */
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, btn, cx, input, label } from "@/components/ui";
import { formatInZone } from "@/domain/time";
import type { ShopifyConnectionStatus } from "@/services/shopify-connect";
import type { StoreMeta } from "@/services/stores";

export interface ShopifyStoreRow {
  store: StoreMeta;
  /** Address used to connect (the store row's, or SHOPIFY_{ME|KSA}_SHOP_DOMAIN). */
  shopDomain: string | null;
  /** Set when the address comes from SHOPIFY_{ME|KSA}_SHOP_DOMAIN (then it cannot be edited here). */
  shopDomainEnvVar: string | null;
  oauth: ShopifyConnectionStatus | null;
  /** Server env has a static token or client credentials for this store. */
  envAuth: "static" | "client_credentials" | null;
}

const summaryCls = "cursor-pointer text-sm font-medium text-link hover:underline";

function state(r: ShopifyStoreRow): { label: string; tone: "green" | "amber" | "red" | "neutral" | "blue"; detail: string } {
  if (r.oauth?.status === "connected") {
    const when = r.oauth.connectedAt ? formatInZone(r.oauth.connectedAt, "Asia/Dubai", { withDate: true }) : null;
    const who = [r.oauth.connectedByName ? `by ${r.oauth.connectedByName}` : null, when ? `on ${when}` : null].filter(Boolean).join(" ");
    const missing = r.oauth.missingScopes.length ? ` Shopify did not grant: ${r.oauth.missingScopes.join(", ")} — press Reconnect after adding them to the app version.` : "";
    return { label: "Connected via Shopify approval", tone: r.oauth.missingScopes.length ? "amber" : "green", detail: `Approved ${who}.${missing}`.replace(/^Approved \./, "Approved.") };
  }
  if (r.oauth?.status === "needs_reconnect") return { label: "Needs reconnect", tone: "red", detail: r.oauth.lastError ?? "Shopify no longer accepts this store's connection." };
  if (r.envAuth === "static") return { label: "Connected with a server token", tone: "blue", detail: "Uses the access token saved in the server settings." };
  if (r.envAuth === "client_credentials")
    return { label: "Server settings only", tone: "neutral", detail: "Uses the app's client ID and secret. This works only for stores inside the app's own Shopify organization — if Check live credentials says the store is outside it, press Connect store." };
  return { label: "Not connected", tone: "neutral", detail: r.shopDomain ? "Press Connect store to approve the app on this Shopify store." : "Add the store's .myshopify.com address (Edit store), then press Connect store." };
}

export function ShopifyStoresCard({
  rows,
  canManage,
  availability,
  redirectUri,
  appUrl,
  banner,
  warehouses,
  carrierAccounts,
}: {
  rows: ShopifyStoreRow[];
  canManage: boolean;
  /** Whether "Connect store" can run here, and why not. */
  availability: { allowed: true } | { allowed: false; reason: string };
  redirectUri: string | null;
  appUrl: string | null;
  banner: { ok: boolean; text: string } | null;
  warehouses: { id: string; name: string }[];
  carrierAccounts: { id: string; label: string; warehouseId: string | null }[];
}) {
  return (
    <Card title="Shopify stores" id="shopify-stores" flush>
      {banner && (
        <p role="status" className={cx("mx-5 mt-4 rounded-lg border px-3 py-2 text-sm", banner.ok ? "border-[#bfe3c9] bg-[#eef8f1] text-[#14532d]" : "border-[#f3c4c1] bg-[#fdf0ef] text-[#7f1d1d]")}>
          {banner.text}
        </p>
      )}
      <ul className="divide-y divide-line-2">
        {rows.map((r) => {
          const st = state(r);
          const connectLabel = r.oauth ? "Reconnect" : "Connect store";
          return (
            <li key={r.store.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">{r.store.name}</span>
                  <span className="font-mono text-[11.5px] text-muted">{r.store.code}{r.store.countryLabel ? ` · ${r.store.countryLabel}` : ""}</span>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                <div className="mt-0.5 break-all font-mono text-[11.5px] text-muted">{r.shopDomain ?? "no Shopify address yet"}</div>
                <p className="mt-1 text-xs text-ink-3">{st.detail}</p>
                {!canManage && st.label !== "Connected via Shopify approval" && <p className="mt-1 text-xs text-muted">Ask the Admin / Owner to connect this store.</p>}
                {canManage && (
                  <details className="mt-2">
                    <summary className={summaryCls}>Edit store</summary>
                    <ActionForm action={act.updateStoreAction} submit="Save store" submitClassName={btn.small} className="mt-2 grid gap-2 sm:grid-cols-2">
                      <input type="hidden" name="id" value={r.store.id} />
                      <div className="space-y-1"><label className={label} htmlFor={`st-n-${r.store.id}`}>Name</label><input id={`st-n-${r.store.id}`} name="name" defaultValue={r.store.name} maxLength={60} required className={input} /></div>
                      {r.shopDomainEnvVar ? (
                        <div className="space-y-1"><span className={label}>Shopify address (.myshopify.com)</span><div className="break-all font-mono text-[12.5px] text-ink-3">{r.shopDomain}</div><p className="text-xs text-muted">Set by {r.shopDomainEnvVar} on the server; change it there.</p></div>
                      ) : (
                        <div className="space-y-1"><label className={label} htmlFor={`st-d-${r.store.id}`}>Shopify address (.myshopify.com)</label><input id={`st-d-${r.store.id}`} name="shopDomain" defaultValue={r.store.shopDomain ?? ""} placeholder={r.shopDomain ?? "store-name.myshopify.com"} maxLength={255} className={cx(input, "font-mono")} /></div>
                      )}
                      <div className="space-y-1"><label className={label} htmlFor={`st-c-${r.store.id}`}>Country name</label><input id={`st-c-${r.store.id}`} name="countryLabel" defaultValue={r.store.countryLabel ?? ""} maxLength={20} className={input} /></div>
                      <div className="space-y-1"><label className={label} htmlFor={`st-t-${r.store.id}`}>Time zone</label><input id={`st-t-${r.store.id}`} name="timezone" defaultValue={r.store.timezone ?? ""} placeholder="Asia/Dubai" maxLength={64} className={input} /></div>
                      <div className="space-y-1"><label className={label} htmlFor={`st-p-${r.store.id}`}>Order number prefix</label><input id={`st-p-${r.store.id}`} name="orderPrefix" defaultValue={r.store.orderPrefix} maxLength={5} className={input} /></div>
                      <p className="text-xs text-muted sm:col-span-2">The store code ({r.store.code}) never changes. A connected store’s address can only change after Disconnect.</p>
                    </ActionForm>
                  </details>
                )}
              </div>
              {canManage && (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {availability.allowed && r.shopDomain ? (
                    // A plain link (see the header comment). rel=nofollow: never prefetched or followed by tools.
                    <a href={`/api/shopify/connect?store=${encodeURIComponent(r.store.id)}`} rel="nofollow" className={btn.small}>
                      {connectLabel}
                    </a>
                  ) : (
                    <span aria-disabled="true" title={availability.allowed ? "Add the store's .myshopify.com address first (Edit store)." : availability.reason} className={cx(btn.small, "cursor-not-allowed opacity-50")}>
                      {connectLabel}
                    </span>
                  )}
                  {r.oauth && availability.allowed && (
                    <ActionForm action={act.disconnectShopifyStoreAction} submit="Disconnect" submitClassName={btn.small} confirm={`Disconnect ${r.store.name}? Its orders stop syncing until the store is connected again.`}>
                      <input type="hidden" name="storeId" value={r.store.id} />
                    </ActionForm>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canManage && !availability.allowed && <p className="border-t border-line-2 px-5 py-3 text-xs text-[#8a5300]">Connect store is turned off: {availability.reason}</p>}
      {canManage && (
        <div className="space-y-3 border-t border-line-2 px-5 py-3">
          <details>
            <summary className={summaryCls}>One-time Shopify setup (Admin / Owner)</summary>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs text-ink-3">
              <li>
                In the Shopify Dev Dashboard (<a href="https://dev.shopify.com/dashboard" target="_blank" rel="noopener noreferrer" className="text-link hover:underline">dev.shopify.com/dashboard</a>), open the app <strong>Dispatch Control</strong> → Versions → create a version with App URL <code className="font-mono">{appUrl ?? "https://bb-dispatch.vercel.app"}</code> and Allowed redirection URL <code className="break-all font-mono">{redirectUri ?? "https://bb-dispatch.vercel.app/api/shopify/callback"}</code>.
              </li>
              <li>Turn off “Embed app in Shopify admin”, keep the scopes read_orders, read_all_orders and the fulfillment-order scopes, then release the version.</li>
              <li>
                In Vercel → Settings → Environment Variables (Production), add <code className="font-mono">TOKEN_ENCRYPTION_KEY</code>: create it with <code className="font-mono">openssl rand -base64 32</code>, paste it once and keep a copy in your password manager. Redeploy.
              </li>
              <li>Press Connect store next to each store and approve the app on Shopify. You come back here when it is done.</li>
            </ol>
            <p className="mt-2 text-xs text-muted">Details: docs/SHOPIFY_CONNECT.md. Shopify tokens are stored encrypted and never shown.</p>
          </details>
          <details>
            <summary className={summaryCls}>Add a store</summary>
            {!availability.allowed && availability.reason.includes("demo") ? (
              <p className="mt-2 text-xs text-muted">Adding stores is turned off in the demo.</p>
            ) : (
              <ActionForm action={act.addStoreAction} submit="Add store" submitClassName={btn.primary} className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="space-y-1"><label className={label} htmlFor="ns-id">Store code (cannot change later)</label><input id="ns-id" name="id" required pattern="[a-z][a-z0-9]{1,9}" maxLength={10} placeholder="uk" className={cx(input, "font-mono")} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-name">Display name</label><input id="ns-name" name="name" required maxLength={60} placeholder="Baby Brezza UK" className={input} /></div>
                <div className="space-y-1 sm:col-span-2"><label className={label} htmlFor="ns-dom">Shopify address (.myshopify.com, not a custom domain)</label><input id="ns-dom" name="shopDomain" required maxLength={255} placeholder="baby-brezza-uk.myshopify.com" className={cx(input, "font-mono")} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-cur">Currency</label><input id="ns-cur" name="currency" required pattern="[A-Za-z]{3}" maxLength={3} placeholder="GBP" className={input} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-tz">Time zone</label><input id="ns-tz" name="timezone" required maxLength={64} placeholder="Europe/London" className={input} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-co">Country code</label><input id="ns-co" name="country" required pattern="[A-Za-z]{2}" maxLength={2} placeholder="GB" className={input} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-col">Country name (short)</label><input id="ns-col" name="countryLabel" maxLength={20} placeholder="UK" className={input} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-pre">Order number prefix</label><input id="ns-pre" name="orderPrefix" maxLength={5} defaultValue="#" className={input} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-ref">AWB reference prefix</label><input id="ns-ref" name="referencePrefix" maxLength={8} placeholder="UK-" className={cx(input, "font-mono")} /></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-wh">Ships from warehouse</label><select id="ns-wh" name="warehouseId" required className={input}>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></div>
                <div className="space-y-1"><label className={label} htmlFor="ns-ca">Ships with carrier account</label><select id="ns-ca" name="carrierAccountId" required className={input}>{carrierAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</select></div>
                <p className="text-xs text-muted sm:col-span-2">The new store appears in every store list and filter. Admins see it at once; give other people access on the Admin page. Then press Connect store.</p>
              </ActionForm>
            )}
          </details>
        </div>
      )}
    </Card>
  );
}
