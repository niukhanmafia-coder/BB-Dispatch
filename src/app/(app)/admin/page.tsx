import { redirect } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { adminConfig, recentAudit, usersList } from "@/services/queries";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, PageHeader, Time, btn, input, label } from "@/components/ui";
import type { Role } from "@/db/schema";

export const metadata = { title: "Admin" };
const ROLES: Role[] = ["warehouse", "dispatch", "customer_service", "admin"];

export default async function AdminPage() {
  const { user, actor } = await requireActor();
  const isAdmin = can(user.role, "admin.users");
  if (!isAdmin && !can(user.role, "admin.calendars")) redirect("/");
  const db = getDb();
  const [users, cfg, audit] = await Promise.all([usersList(db), adminConfig(db), recentAudit(db, actor, 60)]);
  const parents = [...new Set(cfg.components.map((c) => c.parentSku))];

  return (
    <>
      <PageHeader title="Admin" subtitle="Users and store scope, agent tokens, carrier calendars, bundle component maps and the SKU catalog. Every change is audited." />

      <Card title="Users">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <caption className="sr-only">Users</caption>
            <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Name</th><th className="pr-2">Role</th><th className="pr-2">Stores</th><th className="pr-2">Last sign-in</th><th>Change</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((u) => (
                <tr key={u.id} className="align-top">
                  <td className="py-2 pr-2"><div className="font-medium">{u.name} {!u.active && <Badge tone="red">inactive</Badge>}</div><div className="text-xs text-slate">{u.email}</div></td>
                  <td className="pr-2">{ROLE_LABEL[u.role]}</td>
                  <td className="pr-2">{u.storeIds.map((x) => x.toUpperCase()).join(" + ") || "—"}</td>
                  <td className="pr-2 text-xs"><Time d={u.lastLoginAt} /></td>
                  <td>
                    {u.id !== user.id && (
                      <details>
                        <summary className="cursor-pointer text-xs text-teal">Edit</summary>
                        <ActionForm action={act.updateUserAction} submit="Save" submitClassName={btn.small} className="mt-2 w-60 space-y-2 text-xs">
                          <input type="hidden" name="userId" value={u.id} />
                          <input type="hidden" name="storeScope" value="1" />
                          <select name="role" defaultValue={u.role} className={input} aria-label="Role">{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select>
                          <div className="flex gap-3">{["me", "ksa"].map((st) => <label key={st} className="flex items-center gap-1"><input type="checkbox" name="storeIds" value={st} defaultChecked={u.storeIds.includes(st)} /> {st.toUpperCase()}</label>)}</div>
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
          <details className="mt-3">
            <summary className="cursor-pointer text-sm font-medium text-teal">Add user</summary>
            <ActionForm action={act.createUserAction} submit="Create user" className="mt-2 grid gap-2 sm:grid-cols-2">
              <div><label className={label} htmlFor="nu-name">Name</label><input id="nu-name" name="name" required className={input} /></div>
              <div><label className={label} htmlFor="nu-email">Email</label><input id="nu-email" name="email" type="email" required className={input} autoComplete="off" /></div>
              <div><label className={label} htmlFor="nu-role">Role</label><select id="nu-role" name="role" className={input}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</select></div>
              <div><label className={label} htmlFor="nu-pw">Initial password (12+ characters)</label><input id="nu-pw" name="password" type="password" minLength={12} required className={input} autoComplete="new-password" /></div>
              <fieldset className="flex gap-3 text-sm sm:col-span-2"><legend className={label}>Stores</legend>{["me", "ksa"].map((st) => <label key={st} className="flex items-center gap-1"><input type="checkbox" name="storeIds" value={st} /> {st.toUpperCase()}</label>)}</fieldset>
            </ActionForm>
          </details>
        )}
      </Card>

      {can(user.role, "admin.tokens") && (
        <Card title="Agent API tokens" className="mt-4">
          <p className="mb-2 text-xs text-slate">For OpenClaw or other agents calling <code>/api/agent/v1</code>. A token acts with its user’s role and stores, is read-only, and is shown once. Only its hash is stored.</p>
          <ul className="divide-y divide-slate-100 text-sm">
            {cfg.tokens.map(({ t, user: owner }) => (
              <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span>{t.label} · <span className="text-xs text-slate">acts as {owner} · created <Time d={t.createdAt} /> · last used <Time d={t.lastUsedAt} /></span> {t.revokedAt && <Badge tone="red">revoked</Badge>}</span>
                {!t.revokedAt && <ActionForm action={act.revokeTokenAction} submit="Revoke" submitClassName={btn.danger} confirm="Revoke this token? Agents using it stop working immediately."><input type="hidden" name="tokenId" value={t.id} /></ActionForm>}
              </li>
            ))}
          </ul>
          <ActionForm action={act.createTokenAction} submit="Create token" className="mt-3 flex flex-wrap items-end gap-2">
            <div><label className={label} htmlFor="tk-label">Label</label><input id="tk-label" name="label" required className={input} placeholder="OpenClaw – ops channel" /></div>
            <div><label className={label} htmlFor="tk-user">Acts as</label><select id="tk-user" name="userId" className={input}>{users.filter((u) => u.active).map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABEL[u.role]}</option>)}</select></div>
          </ActionForm>
        </Card>
      )}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Carrier calendars (versioned)">
          <ul className="space-y-2 text-sm">
            {cfg.calendars.map((c) => (
              <li key={c.id} className="rounded-md border border-slate-200 p-2">
                <div className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs font-semibold">{c.carrierAccountId}</span> v{c.version} · from {c.effectiveFrom} · {c.warehouseId}{c.laneId && ` · ${c.laneId}`} {c.verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified</Badge>}</div>
                <div className="mt-1 text-xs text-slate">
                  {(["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((d) => { const day = c.config.days[d]; return `${d} ${day?.open ? `${day.batches.join("/")} cut ${day.cutoff}` : "closed"}`; }).join(" · ")}
                  {c.config.holidays.length > 0 && ` · holidays ${c.config.holidays.join(", ")}`}
                </div>
                {c.notes && <div className="text-xs text-slate">{c.notes}</div>}
              </li>
            ))}
          </ul>
          {can(user.role, "admin.calendars") && (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-medium text-teal">Add calendar version</summary>
              <p className="mt-1 text-xs text-slate">New versions apply to items that become eligible on or after the effective date; existing deadlines keep their version.</p>
              <ActionForm action={act.calendarAction} submit="Save version" className="mt-2 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <select name="carrierAccountId" className={input} aria-label="Carrier account">{cfg.accounts.map((a) => <option key={a.id} value={a.id}>{a.id}</option>)}</select>
                  <select name="warehouseId" className={input} aria-label="Warehouse">{cfg.warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
                  <select name="laneId" className={input} aria-label="Lane (optional)"><option value="">All lanes</option>{cfg.lanes.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select>
                  <input name="effectiveFrom" type="date" required className={input} aria-label="Effective from" />
                </div>
                <textarea name="config" rows={8} required className={`${input} font-mono text-xs`} aria-label="Calendar JSON" defaultValue={JSON.stringify(cfg.calendars[0]?.config ?? {}, null, 1)} />
                <input name="notes" className={input} placeholder="Source of this calendar (e.g. GeoHaul email 2026-12-09)" aria-label="Notes" />
                <label className="flex items-center gap-2 text-xs"><input type="checkbox" name="verified" value="1" /> Verified with the carrier</label>
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title="Bundle component map">
          <ul className="space-y-2 text-sm">
            {parents.map((p) => {
              const comps = cfg.components.filter((c) => c.parentSku === p);
              return (
                <li key={p}>
                  <span className="font-mono text-xs font-semibold">{p}</span> → {comps.map((c) => `${c.qtyPerUnit}× ${c.componentSku}`).join(" + ")}{" "}
                  <Badge tone={comps[0].policy === "fpa_washer_split" ? "green" : "violet"}>{comps[0].policy === "fpa_washer_split" ? "FPA + washer exception" : comps[0].policy === "partial_release" ? "partial release" : "no exception"}</Badge>
                </li>
              );
            })}
          </ul>
          {can(user.role, "admin.components") && (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-medium text-teal">Set components for a bundle SKU</summary>
              <p className="mt-1 text-xs text-slate">Use this for any SKU sold as one unit that ships as several physical SKUs. Only FPA + washer bundles may use the owed-washer exception.</p>
              <ActionForm action={act.bundleAction} submit="Save map" className="mt-2 space-y-2">
                <input name="parentSku" required className={input} placeholder="Sold SKU, e.g. BND-FPA-BWP-W" aria-label="Sold SKU" />
                <textarea name="components" rows={3} required className={`${input} font-mono text-xs`} placeholder={"FPA-0001:1\nBRZ0103:1"} aria-label="Components (SKU:qty per line)" />
                <select name="policy" className={input} aria-label="Policy"><option value="partial_release">Partial release (parent stays unfulfilled in Shopify)</option><option value="fpa_washer_split">FPA + washer exception</option><option value="none">No split without Lead approval</option></select>
              </ActionForm>
            </details>
          )}
        </Card>
      </div>

      <Card title="SKU catalog (declared values & customs data)" className="mt-4">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <caption className="sr-only">SKU catalog</caption>
            <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">SKU</th><th className="pr-2">Title</th><th className="pr-2">Category</th><th className="pr-2">HS code</th><th className="pr-2">Origin</th><th>Standalone values</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {cfg.skus.map((k) => (
                <tr key={k.sku}><td className="py-1 pr-2 font-mono text-xs">{k.sku}</td><td className="pr-2">{k.title}</td><td className="pr-2">{k.category}</td><td className="pr-2 font-mono text-xs">{k.hsCode ?? "—"}</td><td className="pr-2">{k.countryOfOrigin ?? "—"}</td><td className="text-xs">{Object.entries(k.standaloneValue).map(([c, v]) => `${v} ${c}`).join(" · ") || "—"}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-slate">Placeholder SKUs (FPA-0001, TAB-0001 …) must be replaced with the real catalog before the pilot.</p>
      </Card>

      <Card title="Recent audit log" className="mt-4">
        <ol className="space-y-1 text-xs">
          {audit.map((a) => (
            <li key={a.id} className="flex flex-wrap gap-x-2"><span className="tabular text-slate">{formatInZone(a.at)}</span><span className="font-medium">{a.actorLabel}</span><span>{a.action.replace(/_/g, " ")}</span><span className="text-slate">{a.entityType}</span>{a.reason && <span className="text-slate">“{a.reason}”</span>}</li>
          ))}
        </ol>
      </Card>
    </>
  );
}
