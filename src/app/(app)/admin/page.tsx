import { redirect } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL, SIGN_IN_ROLES } from "@/auth/rbac";
import { staticGate } from "@/services/tracking";
import { getDb } from "@/db/client";
import { adminConfig, recentAudit, usersList } from "@/services/queries";
import { listStores } from "@/services/stores";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { appVersion } from "@/lib/version";
import { Badge, Card, PageHeader, Time, btn, cx, input, label, tbl } from "@/components/ui";
import type { Role } from "@/db/schema";

export const metadata = { title: "Admin" };
const summaryCls = "cursor-pointer text-sm font-medium text-link hover:underline";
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

export default async function AdminPage() {
  const { user, actor } = await requireActor();
  const isAdmin = can(user.role, "admin.users");
  if (!isAdmin && !can(user.role, "admin.calendars")) redirect("/");
  const db = getDb();
  const [users, cfg, audit, stores] = await Promise.all([usersList(db), adminConfig(db), recentAudit(db, actor, 60), listStores(db)]);
  const storeIds = stores.map((x) => x.id);
  const parents = [...new Set(cfg.components.map((c) => c.parentSku))];
  const trackingStatus = await Promise.all(
    storeIds.map(async (storeId) => {
      const g = await staticGate(db, { storeId, importedVia: "api", shopifyOrderId: "gid://shopify/Order/1" });
      return { storeId, live: g.live, text: g.live ? "On – sends tracking to Shopify (the fulfillment scopes are checked before every send; see Check live credentials)" : (TRACKING_STATUS[g.code] ?? g.message) };
    }),
  );

  return (
    <div className="space-y-6">
      <PageHeader title="Admin" subtitle="Users and store scope, agent tokens, carrier calendars, bundle component maps and the SKU catalog. Every change is audited." actions={<span className="font-mono text-xs text-muted">App version {appVersion()}</span>} />

      <Card title="Users" flush>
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
                          <select name="role" defaultValue={u.role} className={input} aria-label="Role">{ROLES.map((r) => <option key={r} value={r}>{roleOption(r)}</option>)}</select>
                          <div className="flex flex-wrap gap-3 text-ink-3">{stores.map((st) => <label key={st.id} className="flex items-center gap-1" title={st.name}><input type="checkbox" name="storeIds" value={st.id} defaultChecked={u.storeIds.includes(st.id)} className="accent-accent" /> {st.code}</label>)}</div>
                          <select name="active" defaultValue={u.active ? "1" : "0"} className={input} aria-label="Active"><option value="1">Active</option><option value="0">Deactivated</option></select>
                        </ActionForm>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {isAdmin && (
          <details className="border-t border-line-2 px-5 py-3">
            <summary className={summaryCls}>Add user</summary>
            <ActionForm action={act.createUserAction} submit="Create user" submitClassName={btn.primary} className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1"><label className={label} htmlFor="nu-name">Name</label><input id="nu-name" name="name" required className={input} /></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-email">Email</label><input id="nu-email" name="email" type="email" required className={input} autoComplete="off" /></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-role">Role</label><select id="nu-role" name="role" className={input}>{ROLES.map((r) => <option key={r} value={r}>{roleOption(r)}</option>)}</select></div>
              <div className="space-y-1"><label className={label} htmlFor="nu-pw">Initial password (12+ characters; not used for the ALEX agent)</label><input id="nu-pw" name="password" type="password" minLength={12} required className={input} autoComplete="new-password" /></div>
              <fieldset className="flex flex-wrap gap-3 text-sm text-ink-3 sm:col-span-2"><legend className={cx(label, "mb-1")}>Stores</legend>{stores.map((st) => <label key={st.id} className="flex items-center gap-1" title={st.name}><input type="checkbox" name="storeIds" value={st.id} className="accent-accent" /> {st.code}</label>)}</fieldset>
            </ActionForm>
          </details>
        )}
      </Card>

      {isAdmin && (
        <Card title="Shopify tracking updates (Update AWB)">
          <p className="mb-3 text-xs text-muted">Logistics, the Operations Specialist and the Admin / Owner can put an AWB on a Shopify order as tracking; Shopify then emails the customer. This is the app&apos;s only Shopify write. Setup steps: docs/HANDOVER.md.</p>
          <ul className="space-y-1.5 text-sm">
            {trackingStatus.map((t) => (
              <li key={t.storeId} className="flex flex-wrap items-center gap-2">
                <span className="w-10 font-mono text-xs font-semibold text-ink">{t.storeId.toUpperCase()}</span>
                <Badge tone={t.live ? "green" : "neutral"}>{t.live ? "On" : "Off"}</Badge>
                <span className="text-ink-3">{t.text}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {can(user.role, "admin.tokens") && (
        <Card title="Agent API tokens">
          <p className="mb-3 text-xs text-muted">For OpenClaw or other agents calling <code className="rounded bg-chip px-1 py-0.5 font-mono text-[11.5px] text-ink-3">/api/agent/v1</code>. A token acts with its user’s role and stores and is shown once; only its hash is stored. Tokens are read-only, except a token with the <strong className="font-medium text-ink-3">process</strong> scope, which lets ALEX (OpenClaw) collect “Send to ALEX” requests and report results for its user’s stores.</p>
          <ul className={cx("divide-y divide-line-2 text-sm", cfg.tokens.length > 0 && "rounded-lg border border-line")}>
            {cfg.tokens.map(({ t, user: owner, userRole }) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <span className="min-w-0"><span className="font-medium text-ink">{t.label}</span> · <span className="text-xs text-muted">acts as {owner} · created <Time d={t.createdAt} /> · last used <Time d={t.lastUsedAt} /></span> {(t.scopes ?? ["read"]).map((sc) => <Badge key={sc} tone={sc === "process" ? "violet" : "neutral"}>{sc === "process" ? "process (ALEX results)" : "read"}</Badge>)} {t.revokedAt && <Badge tone="red">revoked</Badge>}
                  {!t.revokedAt && (t.scopes ?? []).includes("process") && !can(userRole, "openclaw.report") && <span className="mt-1 block text-xs font-medium text-[#8a5300]">This token can no longer report results – change its user&apos;s role to ALEX agent.</span>}
                </span>
                {!t.revokedAt && <ActionForm action={act.revokeTokenAction} submit="Revoke" submitClassName={btn.danger} confirm="Revoke this token? Agents using it stop working immediately."><input type="hidden" name="tokenId" value={t.id} /></ActionForm>}
              </li>
            ))}
          </ul>
          <ActionForm action={act.createTokenAction} submit="Create token" submitClassName={btn.primary} className="mt-4 flex flex-wrap items-end gap-3">
            <div className="min-w-0 space-y-1"><label className={label} htmlFor="tk-label">Label</label><input id="tk-label" name="label" required className={input} placeholder="OpenClaw – ops channel" /></div>
            <div className="min-w-0 space-y-1"><label className={label} htmlFor="tk-user">Acts as</label><select id="tk-user" name="userId" className={input}>{users.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABEL[u.role]}</option>)}</select></div>
            <label className="flex basis-full items-start gap-2 text-sm text-ink-3"><input type="checkbox" name="scopeProcess" value="1" className="mt-0.5 size-4 accent-accent" /> <span>Allow ALEX to collect processing requests and report results (process scope). Only for a user with the role “ALEX agent (service account)”.</span></label>
          </ActionForm>
        </Card>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Carrier calendars (versioned)">
          <ul className="space-y-2 text-sm">
            {cfg.calendars.map((c) => (
              <li key={c.id} className="rounded-lg border border-line bg-pane p-3">
                <div className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs font-semibold text-ink">{c.carrierAccountId}</span> <span className="text-ink-3">v{c.version} · from <span className="tabular">{c.effectiveFrom}</span> · {c.warehouseId}{c.laneId && ` · ${c.laneId}`}</span> {c.verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified</Badge>}</div>
                <div className="mt-1.5 break-words font-mono text-[11.5px] leading-relaxed text-muted">
                  {(["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((d) => { const day = c.config.days[d]; return `${d} ${day?.open ? `${day.batches.join("/")} cut ${day.cutoff}` : "closed"}`; }).join(" · ")}
                  {c.config.holidays.length > 0 && ` · holidays ${c.config.holidays.join(", ")}`}
                </div>
                {c.notes && <div className="mt-1 text-xs text-muted">{c.notes}</div>}
              </li>
            ))}
          </ul>
          {can(user.role, "admin.calendars") && (
            <details className="mt-4 border-t border-line-2 pt-3">
              <summary className={summaryCls}>Add calendar version</summary>
              <p className="mt-2 text-xs text-muted">New versions apply to items that become eligible on or after the effective date; existing deadlines keep their version.</p>
              <ActionForm action={act.calendarAction} submit="Save version" submitClassName={btn.primary} className="mt-3 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <select name="carrierAccountId" className={input} aria-label="Carrier account">{cfg.accounts.map((a) => <option key={a.id} value={a.id}>{a.id}</option>)}</select>
                  <select name="warehouseId" className={input} aria-label="Warehouse">{cfg.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
                  <select name="laneId" className={input} aria-label="Lane (optional)"><option value="">All lanes</option>{cfg.lanes.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select>
                  <input name="effectiveFrom" type="date" required className={input} aria-label="Effective from" />
                </div>
                <textarea name="config" rows={8} required className={`${input} font-mono text-xs`} aria-label="Calendar JSON" defaultValue={JSON.stringify(cfg.calendars[0]?.config ?? {}, null, 1)} />
                <input name="notes" className={input} placeholder="Source of this calendar (e.g. GeoHaul email 2026-12-09)" aria-label="Notes" />
                <label className="flex items-center gap-2 text-xs text-ink-3"><input type="checkbox" name="verified" value="1" className="accent-accent" /> Verified with the carrier</label>
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title="Bundle component map">
          <ul className="divide-y divide-line-2 text-sm">
            {parents.map((p) => {
              const comps = cfg.components.filter((c) => c.parentSku === p);
              return (
                <li key={p} className="py-2 first:pt-0 last:pb-0">
                  <span className="font-mono text-xs font-semibold text-ink">{p}</span> <span className="text-ink-3">→ <span className="font-mono text-xs">{comps.map((c) => `${c.qtyPerUnit}× ${c.componentSku}`).join(" + ")}</span></span>{" "}
                  <Badge tone={comps[0].policy === "fpa_washer_split" ? "green" : "violet"}>{comps[0].policy === "fpa_washer_split" ? "FPA + washer exception" : comps[0].policy === "partial_release" ? "partial release" : "no exception"}</Badge>
                </li>
              );
            })}
          </ul>
          {can(user.role, "admin.components") && (
            <details className="mt-4 border-t border-line-2 pt-3">
              <summary className={summaryCls}>Set components for a bundle SKU</summary>
              <p className="mt-2 text-xs text-muted">Use this for any SKU sold as one unit that ships as several physical SKUs. Only FPA + washer bundles may use the owed-washer exception.</p>
              <ActionForm action={act.bundleAction} submit="Save map" submitClassName={btn.primary} className="mt-3 space-y-2">
                <input name="parentSku" required className={input} placeholder="Sold SKU, e.g. BND-FPA-BWP-W" aria-label="Sold SKU" />
                <textarea name="components" rows={3} required className={`${input} font-mono text-xs`} placeholder={"FPA-0001:1\nBRZ0103:1"} aria-label="Components (SKU:qty per line)" />
                <select name="policy" className={input} aria-label="Policy"><option value="partial_release">Partial release (parent stays unfulfilled in Shopify)</option><option value="fpa_washer_split">FPA + washer exception</option><option value="none">No split without approval</option></select>
              </ActionForm>
            </details>
          )}
        </Card>
      </div>

      <Card title="SKU catalog (declared values & customs data)" flush>
        <div className="relative overflow-x-auto">
          <table className={cx(tbl.table, "min-w-[720px]")}>
            <caption className="sr-only">SKU catalog</caption>
            <thead><tr><th className={tbl.th}>SKU</th><th className={tbl.th}>Title</th><th className={tbl.th}>Category</th><th className={tbl.th}>HS code</th><th className={tbl.th}>Origin</th><th className={tbl.th}>Standalone values</th></tr></thead>
            <tbody>
              {cfg.skus.map((k) => (
                <tr key={k.sku} className="hover:bg-pane"><td className={cx(tbl.td, "font-mono text-xs font-semibold text-ink")}>{k.sku}</td><td className={cx(tbl.td, "text-ink")}>{k.title}</td><td className={cx(tbl.td, "text-ink-3")}>{k.category}</td><td className={cx(tbl.td, "font-mono text-xs")}>{k.hsCode ?? "—"}</td><td className={cx(tbl.td, "text-ink-3")}>{k.countryOfOrigin ?? "—"}</td><td className={cx(tbl.td, "tabular text-xs text-ink-3")}>{Object.entries(k.standaloneValue).map(([c, v]) => `${v} ${c}`).join(" · ") || "—"}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-line-2 px-5 py-3 text-xs text-muted">Placeholder SKUs (FPA-0001, TAB-0001 …) must be replaced with the real catalog before the pilot.</p>
      </Card>

      <Card title="Recent audit log">
        <ol className="divide-y divide-line-2 text-xs">
          {audit.map((a) => (
            <li key={a.id} className="flex flex-wrap gap-x-2 gap-y-0.5 py-1.5 first:pt-0 last:pb-0"><span className="tabular font-mono text-[11.5px] text-subtle">{formatInZone(a.at)}</span><span className="font-medium text-ink">{a.actorLabel}</span><span className="text-ink-3">{a.action.replace(/_/g, " ")}</span><span className="text-muted">{a.entityType}</span>{a.reason && <span className="text-muted">“{a.reason}”</span>}</li>
          ))}
        </ol>
      </Card>
    </div>
  );
}
