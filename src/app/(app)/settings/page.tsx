import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL, SIGN_IN_ROLES, type Permission } from "@/auth/rbac";
import { getDb } from "@/db/client";
import type { Role } from "@/db/schema";
import { adminConfig, sourcesDetail, usersList } from "@/services/queries";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { LiveCredentialsPanel } from "@/components/live-credentials";
import { liveCheckAvailability } from "@/services/credential-check";
import { shopifySecretName, syncNowButton, syncProgressText } from "@/services/sync";
import { configuredSecrets, shopifyRedirectUri } from "@/lib/env";
import { envShopDomainVar, listStores } from "@/services/stores";
import { CONNECT_MESSAGES, shopifyConnectAvailability, shopifyConnectionStatuses } from "@/services/shopify-connect";
import { envShopifyAuth } from "@/adapters/registry";
import { ShopifyStoresCard, type ShopifyStoreRow } from "@/components/shopify-stores";
import * as s from "@/db/schema";
import { Badge, Card, Empty, FreshPill, Forbidden, PageHeader, Time, btn, cx, input, label, link, tbl } from "@/components/ui";
import { hiddenOpenOrdersCount, requestNow } from "@/services/board";
import { staticGate } from "@/services/tracking";
import { MAPPABLE_STATUSES, STATUS_BOARD_EFFECT, STATUS_TEXT, statusCodeOverview, unmappedStatusCodes } from "@/services/settings";
import { automaticSyncStatus, AUTOMATIC_TICK_OVERDUE_MIN, tickCallerLabel } from "@/services/scheduler";
import { canOpenSettings } from "@/lib/nav";
import { appVersion } from "@/lib/version";
import { opsWindowDays, opsWindowNote, opsWindowText } from "@/domain/window";

export const metadata = { title: "Settings" };
// "Check live credentials" runs in this page's function (four parallel checks, each capped at
// ~20 s), and so does "Sync now" (time-budgeted to ~35 s, then a reconcile; an unfinished
// import continues on the next sync). The reconcile after "Sync now" rebuilds every parcel's
// state and can take 20–30 s on live data, so the limit leaves room for it (see the tick route).
export const maxDuration = 300;

const summaryCls = "cursor-pointer text-sm font-medium text-link hover:underline";
const note = "rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]";
/** People's roles, then the ALEX service account (token only, cannot sign in). */
const ROLES: Role[] = [...SIGN_IN_ROLES, "openclaw_agent"];
const roleOption = (r: Role) => (r === "openclaw_agent" ? "ALEX agent (service account – cannot sign in)" : ROLE_LABEL[r]);

/** Plain status of "Update AWB → Shopify tracking" per store (no Shopify call; scopes are checked on send). */
const TRACKING_STATUS: Record<string, string> = {
  demo: "Demo – never sends to Shopify",
  disabled: "Off – SHOPIFY_TRACKING_WRITE_ENABLED is not true (AWBs are saved in the app only)",
  not_production: "Off – only the production deployment sends to Shopify",
  connection_not_live: "Off – this store's Shopify connection is not live",
};

function age(min: number | null) {
  if (min == null) return "never";
  if (min < 60) return `${Math.round(min)} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}

const carrierName = (c: string) => (c === "smsa" ? "SMSA" : c === "geohaul" ? "GeoHaul" : c);

export default async function SettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!canOpenSettings(user.role)) return <Forbidden what="open Settings" />;
  const perm = (p: Permission) => can(user.role, p);
  const db = getDb();
  const now = requestNow();
  const [d, stores, oauth, warehouses, carrierAccounts] = await Promise.all([
    sourcesDetail(db, now),
    listStores(db),
    shopifyConnectionStatuses(db),
    db.select({ id: s.warehouses.id, name: s.warehouses.name }).from(s.warehouses),
    db.select({ id: s.carrierAccounts.id, label: s.carrierAccounts.label, warehouseId: s.carrierAccounts.warehouseId, storeIds: s.carrierAccounts.storeIds }).from(s.carrierAccounts),
  ]);
  const [codes, autoSync] = await Promise.all([statusCodeOverview(db), automaticSyncStatus(db)]);
  const codesUnmapped = codes.filter((c) => !c.mapping && c.events > 0).length;
  const codesUnverified = codes.filter((c) => c.mapping && !c.mapping.verified && c.events > 0).length;
  const [users, cfg, unmapped, hiddenOld] = await Promise.all([
    perm("admin.users") || perm("admin.tokens") ? usersList(db) : Promise.resolve([]),
    perm("admin.tokens") || perm("admin.components") ? adminConfig(db) : Promise.resolve(null),
    perm("admin.mappings") ? unmappedStatusCodes(db, actor) : Promise.resolve([]),
    // Admin / Owner only: open orders hidden because they were placed before the window.
    user.role === "admin" ? hiddenOpenOrdersCount(db, user.storeIds, now) : Promise.resolve(0),
  ]);
  const trackingStatus = perm("admin.users")
    ? await Promise.all(
        stores
          .filter((x) => user.storeIds.includes(x.id))
          .map(async (store) => {
            const g = await staticGate(db, { storeId: store.id, importedVia: "api", shopifyOrderId: "gid://shopify/Order/1" });
            return { storeId: store.id, live: g.live, text: g.live ? "On – sends tracking to Shopify (the fulfillment scopes are checked before every send; see Check live credentials)" : (TRACKING_STATUS[g.code] ?? g.message) };
          }),
      )
    : [];
  const liveGate = liveCheckAvailability();
  // Names only (which sources have credentials on the server) — never values. A store
  // connected with "Connect store" counts as having credentials too.
  const secrets = configuredSecrets();
  for (const [storeId, o] of Object.entries(oauth)) if (o.status === "connected") secrets[shopifySecretName(storeId)] = true;
  const myStores = stores.filter((x) => user.storeIds.includes(x.id));
  const shopifyRows: ShopifyStoreRow[] = myStores.map((store) => {
    const env = envShopifyAuth(store.id, store.shopDomain);
    return { store, shopDomain: env.shopDomain, shopDomainEnvVar: envShopDomainVar(store.id), oauth: oauth[store.id] ?? null, envAuth: env.kind === "static" || env.kind === "client_credentials" ? env.kind : null };
  });
  // ?shopify=<code> after Connect store: fixed text only, never the query value itself.
  const code = typeof sp.shopify === "string" ? sp.shopify : null;
  const bannerStore = typeof sp.store === "string" ? stores.find((x) => x.id === sp.store) : undefined;
  const banner = code && code in CONNECT_MESSAGES ? { ok: code === "connected" || code === "connected_partial", text: `${bannerStore ? `${bannerStore.name}: ` : ""}${CONNECT_MESSAGES[code as keyof typeof CONNECT_MESSAGES]}` } : null;
  const redirectUri = shopifyRedirectUri();
  const smsaUnmapped = unmapped.filter((u) => u.carrier === "smsa").length;
  const parents = cfg ? [...new Set(cfg.components.map((c) => c.parentSku))] : [];

  const sections: { id: string; label: string; show: boolean }[] = [
    { id: "connections", label: "Connections", show: true },
    { id: "shopify-stores", label: "Shopify stores", show: true },
    { id: "credentials", label: "Live credentials", show: perm("admin.credentials") },
    { id: "mappings", label: unmapped.length ? `Status mappings (${unmapped.length} to map)` : "Status mappings", show: true },
    { id: "users", label: "Users", show: perm("admin.users") },
    { id: "tokens", label: "Agent tokens", show: perm("admin.tokens") },
    { id: "catalog", label: "SKU catalog", show: perm("admin.components") },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        subtitle={`${opsWindowNote()} The app reads orders placed in the ${opsWindowText()} (UAE time). Credentials stay on the server and are never shown here. Every change is audited.`}
        actions={<span className="font-mono text-xs text-muted">App version {appVersion()}</span>}
      />

      <nav aria-label="Settings sections" className="flex flex-wrap gap-2">
        {sections
          .filter((x) => x.show)
          .map((x) => (
            <a key={x.id} href={`#${x.id}`} className="rounded-full border border-line bg-surface px-3 py-1 text-sm text-ink-3 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              {x.label}
            </a>
          ))}
      </nav>

      {hiddenOld > 0 && (
        <p role="status" className={note}>
          {hiddenOld} open order{hiddenOld === 1 ? " was" : "s were"} placed more than {opsWindowDays()} days ago and {hiddenOld === 1 ? "is" : "are"} hidden from operations. Check {hiddenOld === 1 ? "it" : "them"} in Shopify if anything is still owed.
        </p>
      )}

      <Card title="Connections" id="connections" flush>
        <div className="border-b border-line-2 px-5 py-3 text-sm" role="status" aria-label="Automatic sync">
          {autoSync.overdue ? (
            <p className={note}>
              <strong className="font-semibold">No automatic sync has run in the last {AUTOMATIC_TICK_OVERDUE_MIN} minutes.</strong>{" "}
              {autoSync.last ? <>The last one started <Time d={autoSync.last.at} /> ({tickCallerLabel(autoSync.last.via)}){autoSync.last.error ? " and failed" : ""}.</> : "None has ever been recorded."}{" "}
              Orders and tracking only update when someone presses “Sync now” until the scheduler runs again (see docs/DEPLOY.md §3, “Automatic sync”).
            </p>
          ) : (
            <p className="text-ink-3">
              <span className="font-medium text-ink">Last automatic sync:</span> <Time d={autoSync.last!.at} /> via {tickCallerLabel(autoSync.last!.via)}
              {autoSync.last!.error ? <span className="text-[#a1231f]"> — failed: {autoSync.last!.error}</span> : autoSync.last!.finished ? ` — ${autoSync.last!.jobsRun} job(s) in ${Math.round((autoSync.last!.ms ?? 0) / 1000)} s` : " — running"}
              <span className="text-muted"> · {autoSync.lastHour} in the last hour, {autoSync.lastDay} in the last 24 h</span>
            </p>
          )}
          {perm("admin.credentials") && autoSync.keys.length > 0 && (
            <p className="mt-1 text-xs text-muted">Scheduler keys: {autoSync.keys.map((k) => `${k.label} (last used ${k.lastUsedAt ? formatInZone(k.lastUsedAt) : "never"})`).join(", ")}</p>
          )}
        </div>
        <div className="relative overflow-x-auto">
          <table className={cx(tbl.table, "min-w-[720px]")}>
            <caption className="sr-only">Store and carrier connections</caption>
            <thead><tr><th className={tbl.th}>Source</th><th className={tbl.th}>State</th><th className={tbl.th}>Last success</th><th className={tbl.th}>Notes</th><th className={tbl.th}><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {d.conns.map((c) => (
                <tr key={c.id} className="hover:bg-pane">
                  <td className={tbl.td}><div className="font-medium text-ink">{c.label}</div><div className="mt-0.5 font-mono text-[11.5px] text-muted">{c.id} · {c.mode}</div></td>
                  <td className={tbl.td}><FreshPill label={c.fresh.label} title={c.lastError ?? undefined} /></td>
                  <td className={cx(tbl.td, "text-xs text-ink-3")}>{age(c.fresh.ageMinutes)}<div className="text-muted"><Time d={c.lastSuccessAt} /></div></td>
                  <td className={cx(tbl.td, "max-w-xs text-xs text-muted")}>
                    {syncProgressText(c) && <div className="font-medium text-[#8a5300]">{syncProgressText(c)}</div>}
                    {!syncProgressText(c) && c.status === "not_connected" && syncNowButton(c, secrets) && <div className="text-ink-3">Credentials are set on the server. Not synced yet — {perm("sync.retry") ? "press Sync now." : "ask an admin to press Sync now."}</div>}
                    {c.lastError && <div className="text-[#a1231f]">Last error: {c.lastError}</div>}
                    {c.coverageNotes && <div className="whitespace-pre-line">{c.coverageNotes}</div>}
                  </td>
                  <td className={cx(tbl.td, "text-right")}>
                    {perm("sync.retry") && syncNowButton(c, secrets) && (
                      <ActionForm action={act.retrySourceAction} submit={syncNowButton(c, secrets)!.label} submitClassName={btn.small}><input type="hidden" name="connectionId" value={c.id} /></ActionForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-line-2 px-5 py-3 text-xs text-muted">“Not connected” means the source has not synced yet or has no credentials on the server. Each sync runs for up to about 35 seconds and saves its progress; a large first import continues on the next sync (the automatic sync runs every few minutes, or press “Continue sync”).</p>
        <details className="border-t border-line-2 px-5 py-3">
          <summary className={summaryCls}>Recent sync runs</summary>
          <div className="relative mt-3 overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[640px] text-xs")}>
              <caption className="sr-only">Recent sync runs</caption>
              <thead><tr><th className={tbl.th}>Started</th><th className={tbl.th}>Source</th><th className={tbl.th}>Status</th><th className={tbl.th}>Seen / updated</th><th className={tbl.th}>Notes</th></tr></thead>
              <tbody>
                {d.runs.slice(0, 20).map((r) => (
                  <tr key={r.id}>
                    <td className={cx(tbl.td, "tabular whitespace-nowrap text-ink-3")}>{formatInZone(r.startedAt)}</td>
                    <td className={cx(tbl.td, "whitespace-nowrap font-mono text-ink")}>{r.connectionId}</td>
                    <td className={tbl.td}><Badge tone={r.status === "succeeded" ? "green" : r.status === "partial" ? "amber" : r.status === "failed" ? "red" : "neutral"}>{r.status}</Badge></td>
                    <td className={cx(tbl.td, "tabular whitespace-nowrap")}>{r.recordsSeen} / {r.recordsUpserted}{r.recordsRejected ? ` (${r.recordsRejected} rejected)` : ""}</td>
                    <td className={cx(tbl.td, "text-muted")}>{r.error && <span className="text-[#a1231f]">{r.error} </span>}{r.notes.join(" · ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </Card>

      <ShopifyStoresCard
        rows={shopifyRows}
        canManage={perm("stores.manage")}
        availability={shopifyConnectAvailability()}
        redirectUri={redirectUri}
        appUrl={redirectUri ? new URL(redirectUri).origin : null}
        banner={banner}
        warehouses={warehouses}
        carrierAccounts={carrierAccounts}
      />

      {perm("admin.credentials") && (
        <Card title="Live credentials" id="credentials" flush>
          <LiveCredentialsPanel action={act.liveCredentialCheckAction} unavailable={liveGate.allowed ? undefined : liveGate.reason} />
        </Card>
      )}

      <Card title="Status mappings" id="mappings" flush>
        <div className="space-y-3 px-5 pt-4">
          <p className="text-sm text-ink-3">
            Each carrier status code is mapped to a step. Only <strong className="font-medium text-ink">verified</strong> codes move cards on the board or count as a pickup; unmapped or unverified codes change nothing.
          </p>
          {perm("admin.mappings") && unmapped.length > 0 && (
            <p role="status" className={note}>
              {unmapped.length} carrier code{unmapped.length === 1 ? " is" : "s are"} not mapped yet{smsaUnmapped ? ` (${smsaUnmapped} from SMSA)` : ""}. Map each one below so parcels with it move on the board.
            </p>
          )}
          {!perm("admin.mappings") && d.unmapped.length > 0 && <p role="status" className={note}>{d.unmapped.length} carrier code(s) are not mapped yet. Ask the Admin / Owner to map them.</p>}
        </div>

        {perm("admin.mappings") && unmapped.length > 0 && (
          <ul className="mt-3 divide-y divide-line-2 border-y border-line-2" aria-label="Codes to map">
            {unmapped.map((u) => {
              const idp = `um-${u.carrier}-${u.rawCode}`.replace(/[^a-zA-Z0-9_-]/g, "_");
              return (
                <li key={`${u.carrier}:${u.rawCode}`} className="px-5 py-3">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <Badge tone="amber">{carrierName(u.carrier)}</Badge>
                    <span className="font-mono text-sm font-semibold text-ink">{u.rawCode}</span>
                    <span className="text-xs text-muted">
                      {u.events} scan{u.events === 1 ? "" : "s"} · last seen <Time d={u.lastSeenAt} />
                    </span>
                  </div>
                  {/* Carrier wording: data from the carrier, shown as plain text. */}
                  {u.description && <p className="mt-1 break-words text-sm text-ink-3">Carrier says: “{u.description}”</p>}
                  <ActionForm action={act.statusMappingAction} submit="Save mapping" submitClassName={btn.small} className="mt-2 grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-end">
                    <input type="hidden" name="carrier" value={u.carrier} />
                    <input type="hidden" name="rawCode" value={u.rawCode} />
                    <div className="space-y-1">
                      <label className={label} htmlFor={`${idp}-m`}>Step</label>
                      <select id={`${idp}-m`} name="mappedStatus" className={input} defaultValue="unknown">
                        {MAPPABLE_STATUSES.map((x) => <option key={x} value={x}>{STATUS_TEXT[x]} → board: {STATUS_BOARD_EFFECT[x]}</option>)}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className={label} htmlFor={`${idp}-s`}>Where this meaning comes from</label>
                      <input id={`${idp}-s`} name="source" required minLength={5} maxLength={200} className={input} placeholder="SMSA status list, email of 12 Dec" />
                    </div>
                    <label className="flex items-center gap-2 pb-2 text-xs text-ink-3"><input type="checkbox" name="verified" value="1" className="size-4 accent-accent" /> Verified</label>
                  </ActionForm>
                </li>
              );
            })}
          </ul>
        )}

        <details className="border-t border-line-2 px-5 py-3" open>
          <summary className={summaryCls}>
            All status codes ({codes.length}){codesUnmapped ? ` · ${codesUnmapped} not mapped` : ""}{codesUnverified ? ` · ${codesUnverified} not verified` : ""}
          </summary>
          <p className="mt-2 text-xs text-muted">Codes not mapped come first, then codes not verified yet. “Carrier says” is the carrier’s own wording from tracking.</p>
          <div className="relative mt-3 overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[860px]")}>
              <caption className="sr-only">Carrier status codes, their descriptions, scan counts and mappings</caption>
              <thead><tr><th className={tbl.th}>Carrier</th><th className={tbl.th}>Code</th><th className={tbl.th}>Carrier says</th><th className={cx(tbl.th, "text-right")}>Scans</th><th className={tbl.th}>Step</th><th className={tbl.th}>On the board</th><th className={tbl.th}>Verified</th>{perm("admin.mappings") && <th className={tbl.th}><span className="sr-only">Edit</span></th>}</tr></thead>
              <tbody>
                {codes.map((m) => {
                  const idp = `sc-${m.carrier}-${m.rawCode}`.replace(/[^a-zA-Z0-9_-]/g, "_");
                  return (
                    <tr key={`${m.carrier}:${m.rawCode}`} className="align-top hover:bg-pane">
                      <td className={tbl.td}>{carrierName(m.carrier)}</td>
                      <td className={cx(tbl.td, "font-mono text-xs text-ink")}>{m.rawCode}</td>
                      {/* Carrier wording: data from the carrier, shown as plain text. */}
                      <td className={cx(tbl.td, "max-w-xs break-words text-xs text-ink-3")}>{m.description ?? <span className="text-muted">—</span>}</td>
                      <td className={cx(tbl.td, "tabular whitespace-nowrap text-right text-xs")}>{m.events}<div className="text-muted">{m.parcels} parcel{m.parcels === 1 ? "" : "s"}</div></td>
                      <td className={tbl.td}>{m.mapping ? (STATUS_TEXT[m.mapping.mappedStatus] ?? m.mapping.mappedStatus) : <Badge tone="red">not mapped</Badge>}</td>
                      <td className={cx(tbl.td, "text-xs text-ink-3")}>{m.mapping?.verified ? (STATUS_BOARD_EFFECT[m.mapping.mappedStatus] ?? "No change") : m.mapping ? "No change until verified" : "No change until mapped"}</td>
                      <td className={tbl.td}>{m.mapping ? (m.mapping.verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified</Badge>) : <span className="text-muted">—</span>}</td>
                      {perm("admin.mappings") && (
                        <td className={tbl.td}>
                          <details>
                            <summary className={cx(btn.small, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>{m.mapping ? (m.mapping.verified ? "Edit" : "Verify / edit") : "Map"}</summary>
                            <ActionForm action={act.statusMappingAction} submit="Save mapping" submitClassName={btn.small} className="mt-2 w-72 space-y-2 rounded-lg border border-line bg-pane p-3 text-xs">
                              <input type="hidden" name="carrier" value={m.carrier} />
                              <input type="hidden" name="rawCode" value={m.rawCode} />
                              <label className={label} htmlFor={`${idp}-m`}>Step</label>
                              <select id={`${idp}-m`} name="mappedStatus" className={input} defaultValue={m.mapping?.mappedStatus ?? "unknown"}>
                                {MAPPABLE_STATUSES.map((x) => <option key={x} value={x}>{STATUS_TEXT[x]} → board: {STATUS_BOARD_EFFECT[x]}</option>)}
                              </select>
                              <label className={label} htmlFor={`${idp}-s`}>Where this meaning comes from</label>
                              <input id={`${idp}-s`} name="source" required minLength={5} maxLength={200} className={input} defaultValue={m.mapping?.source ?? ""} placeholder="SMSA status list, email of 12 Dec" />
                              <label className="flex items-center gap-2 text-ink-3"><input type="checkbox" name="verified" value="1" defaultChecked={m.mapping?.verified ?? false} className="size-4 accent-accent" /> Verified</label>
                            </ActionForm>
                          </details>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
        {perm("admin.mappings") && (
          <details className="border-t border-line-2 px-5 py-3">
            <summary className={summaryCls}>Add or correct a mapping</summary>
            <ActionForm action={act.statusMappingAction} submit="Save mapping" submitClassName={btn.primary} className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1"><label className={label} htmlFor="sm-c">Carrier</label><select id="sm-c" name="carrier" className={input}><option value="smsa">SMSA</option><option value="geohaul">GeoHaul</option></select></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-r">Code</label><input id="sm-r" name="rawCode" required maxLength={40} className={input} /></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-m">Step</label><select id="sm-m" name="mappedStatus" className={input}>{MAPPABLE_STATUSES.map((x) => <option key={x} value={x}>{STATUS_TEXT[x]} → board: {STATUS_BOARD_EFFECT[x]}</option>)}</select></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-s">Where this meaning comes from</label><input id="sm-s" name="source" required maxLength={200} className={input} placeholder="SMSA status list, email of 12 Dec" /></div>
              <label className="flex items-center gap-2 text-xs text-ink-3 sm:col-span-2"><input type="checkbox" name="verified" value="1" className="size-4 accent-accent" /> Verified against the carrier’s own status list (only verified codes move cards or count as a pickup)</label>
            </ActionForm>
          </details>
        )}
      </Card>

      {perm("admin.users") && (
        <Card title="Users" id="users" flush>
          <div className="relative overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[720px]")}>
              <caption className="sr-only">Users</caption>
              <thead><tr><th className={tbl.th}>Name</th><th className={tbl.th}>Role</th><th className={tbl.th}>Stores</th><th className={tbl.th}>Last sign-in</th><th className={tbl.th}>Change</th></tr></thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className="hover:bg-pane">
                    <td className={tbl.td}><div className="flex flex-wrap items-center gap-2 font-medium text-ink">{u.name} {!u.active && <Badge tone="red">inactive</Badge>}</div><div className="mt-0.5 text-xs text-muted">{u.email}</div></td>
                    <td className={cx(tbl.td, "text-ink-3")}>{ROLE_LABEL[u.role]}</td>
                    <td className={cx(tbl.td, "font-mono text-xs text-ink-3")}>{u.storeIds.map((x) => x.toUpperCase()).join(" + ") || "—"}</td>
                    <td className={cx(tbl.td, "text-xs text-muted")}><Time d={u.lastLoginAt} /></td>
                    <td className={tbl.td}>
                      {u.id !== user.id && (
                        <details>
                          <summary className={cx(btn.small, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>Edit</summary>
                          <ActionForm action={act.updateUserAction} submit="Save" submitClassName={btn.small} className="mt-2 w-60 space-y-2 rounded-lg border border-line bg-pane p-3 text-xs">
                            <input type="hidden" name="userId" value={u.id} />
                            <input type="hidden" name="storeScope" value="1" />
                            <select name="role" defaultValue={u.role} className={input} aria-label={`Role of ${u.name}`}>{ROLES.map((r) => <option key={r} value={r}>{roleOption(r)}</option>)}</select>
                            <fieldset className="flex flex-wrap gap-3 text-ink-3"><legend className="sr-only">Stores of {u.name}</legend>{stores.map((st) => <label key={st.id} className="flex items-center gap-1" title={st.name}><input type="checkbox" name="storeIds" value={st.id} defaultChecked={u.storeIds.includes(st.id)} className="accent-accent" /> {st.code}</label>)}</fieldset>
                            <select name="active" defaultValue={u.active ? "1" : "0"} className={input} aria-label={`Can ${u.name} sign in`}><option value="1">Active</option><option value="0">Disabled</option></select>
                          </ActionForm>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details className="border-t border-line-2 px-5 py-3">
            <summary className={summaryCls}>Add user</summary>
            <ActionForm action={act.createUserAction} submit="Create user" submitClassName={btn.primary} className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1"><label className={label} htmlFor="nu-name">Name</label><input id="nu-name" name="name" required className={input} /></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-email">Email</label><input id="nu-email" name="email" type="email" required className={input} autoComplete="off" /></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-role">Role</label><select id="nu-role" name="role" className={input}>{ROLES.map((r) => <option key={r} value={r}>{roleOption(r)}</option>)}</select></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-pw">First password (12+ characters; not used for the ALEX agent)</label><input id="nu-pw" name="password" type="password" minLength={12} required className={input} autoComplete="new-password" /></div>
              <fieldset className="flex flex-wrap gap-3 text-sm text-ink-3 sm:col-span-2"><legend className={cx(label, "mb-1")}>Stores</legend>{stores.map((st) => <label key={st.id} className="flex items-center gap-1" title={st.name}><input type="checkbox" name="storeIds" value={st.id} className="accent-accent" /> {st.code}</label>)}</fieldset>
            </ActionForm>
          </details>
          {trackingStatus.length > 0 && (
            <div className="border-t border-line-2 px-5 py-3">
              <h3 className="text-[13px] font-semibold text-ink">Shopify tracking updates (Update AWB)</h3>
              <p className="mt-1 text-xs text-muted">Logistics, the Operations Specialist and the Admin / Owner can put an AWB on a Shopify order as tracking; Shopify then emails the customer. This is the app&apos;s only Shopify write.</p>
              <ul className="mt-2 space-y-1.5 text-sm">
                {trackingStatus.map((t) => (
                  <li key={t.storeId} className="flex flex-wrap items-center gap-2">
                    <span className="w-10 font-mono text-xs font-semibold text-ink">{t.storeId.toUpperCase()}</span>
                    <Badge tone={t.live ? "green" : "neutral"}>{t.live ? "On" : "Off"}</Badge>
                    <span className="text-ink-3">{t.text}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}

      {perm("admin.tokens") && cfg && (
        <Card title="Agent tokens (ALEX)" id="tokens">
          <p className="mb-3 text-xs text-muted">
            ALEX (OpenClaw) calls <code className="rounded bg-chip px-1 py-0.5 font-mono text-[11.5px] text-ink-3">/api/agent/v1</code> with a token. A token acts with its user’s role and stores and is shown once; only its hash is stored. A token with the <strong className="font-medium text-ink-3">process</strong> scope lets ALEX read task cards, report AWBs, upload files and answer chat for its user’s stores.
          </p>
          <ul className={cx("divide-y divide-line-2 text-sm", cfg.tokens.length > 0 && "rounded-lg border border-line")}>
            {cfg.tokens.map(({ t, user: owner, userRole }) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="min-w-0">
                  <span className="font-medium text-ink">{t.label}</span> · <span className="text-xs text-muted">acts as {owner} · created <Time d={t.createdAt} /> · last used <Time d={t.lastUsedAt} /></span>{" "}
                  {(t.scopes ?? ["read"]).map((sc) => <Badge key={sc} tone={sc === "process" ? "violet" : "neutral"}>{sc === "process" ? "process (ALEX results)" : "read"}</Badge>)} {t.revokedAt && <Badge tone="red">revoked</Badge>}
                  {!t.revokedAt && (t.scopes ?? []).includes("process") && !can(userRole, "openclaw.report") && <span className="mt-1 block text-xs font-medium text-[#8a5300]">This token can no longer report results – change its user&apos;s role to ALEX agent.</span>}
                </span>
                {!t.revokedAt && <ActionForm action={act.revokeTokenAction} submit="Revoke" submitClassName={btn.danger} confirm="Revoke this token? Agents using it stop working immediately."><input type="hidden" name="tokenId" value={t.id} /></ActionForm>}
              </li>
            ))}
          </ul>
          {cfg.tokens.length === 0 && <Empty>No tokens yet.</Empty>}
          <ActionForm action={act.createTokenAction} submit="Create token" submitClassName={btn.primary} className="mt-4 flex flex-wrap items-end gap-3">
            <div className="min-w-0 space-y-1"><label className={label} htmlFor="tk-label">Label</label><input id="tk-label" name="label" required maxLength={80} className={input} placeholder="ALEX – production" /></div>
            <div className="min-w-0 space-y-1"><label className={label} htmlFor="tk-user">Acts as</label><select id="tk-user" name="userId" className={input}>{users.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABEL[u.role]}</option>)}</select></div>
            <label className="flex basis-full items-start gap-2 text-sm text-ink-3"><input type="checkbox" name="scopeProcess" value="1" className="mt-0.5 size-4 accent-accent" /> <span>Let ALEX work on task cards and orders and report results (process scope). Only for a user with the role “ALEX agent (service account)”.</span></label>
          </ActionForm>
        </Card>
      )}

      {perm("admin.components") && cfg && (
        <Card title="SKU catalog" id="catalog" flush>
          <div className="relative overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[640px]")}>
              <caption className="sr-only">SKU catalog</caption>
              <thead><tr><th className={tbl.th}>SKU</th><th className={tbl.th}>Title</th><th className={tbl.th}>Category</th><th className={tbl.th}>HS code</th><th className={tbl.th}>Origin</th></tr></thead>
              <tbody>
                {cfg.skus.map((k) => (
                  <tr key={k.sku} className="hover:bg-pane"><td className={cx(tbl.td, "font-mono text-xs font-semibold text-ink")}>{k.sku}</td><td className={cx(tbl.td, "text-ink")}>{k.title}</td><td className={cx(tbl.td, "text-ink-3")}>{k.category}</td><td className={cx(tbl.td, "font-mono text-xs")}>{k.hsCode ?? "—"}</td><td className={cx(tbl.td, "text-ink-3")}>{k.countryOfOrigin ?? "—"}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-line-2 px-5 py-4">
            <h3 className="text-[13px] font-semibold text-ink">Bundles (one sold SKU → several physical SKUs)</h3>
            {parents.length === 0 ? <p className="mt-1 text-sm text-muted">No bundles.</p> : (
              <ul className="mt-2 divide-y divide-line-2 text-sm">
                {parents.map((p) => {
                  const comps = cfg.components.filter((c) => c.parentSku === p);
                  return (
                    <li key={p} className="py-1.5">
                      <span className="font-mono text-xs font-semibold text-ink">{p}</span> <span className="text-ink-3">→ <span className="font-mono text-xs">{comps.map((c) => `${c.qtyPerUnit}× ${c.componentSku}`).join(" + ")}</span></span>
                    </li>
                  );
                })}
              </ul>
            )}
            <details className="mt-3">
              <summary className={summaryCls}>Set the parts of a bundle SKU</summary>
              <ActionForm action={act.bundleAction} submit="Save" submitClassName={btn.primary} className="mt-3 space-y-2">
                <div className="space-y-1"><label className={label} htmlFor="bd-p">Sold SKU</label><input id="bd-p" name="parentSku" required className={input} placeholder="BND-FPA-BWP-W" /></div>
                <div className="space-y-1"><label className={label} htmlFor="bd-c">Parts (SKU:qty, one per line)</label><textarea id="bd-c" name="components" rows={3} required className={cx(input, "font-mono text-xs")} placeholder={"FPA-0001:1\nBRZ0103:1"} /></div>
                <div className="space-y-1"><label className={label} htmlFor="bd-pol">Rule</label><select id="bd-pol" name="policy" className={input}><option value="partial_release">Parts can ship separately (the sold SKU stays unfulfilled in Shopify)</option><option value="fpa_washer_split">FPA + washer exception</option><option value="none">No split without approval</option></select></div>
              </ActionForm>
            </details>
          </div>
        </Card>
      )}

      <p className="text-xs text-muted">
        Need something that is not here? Ask the Admin / Owner. Order pages: open an order from the <a href="/" className={link}>board</a>.
      </p>
    </div>
  );
}
