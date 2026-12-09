import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { sourcesDetail } from "@/services/queries";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, FreshPill, PageHeader, Time, btn, input, label } from "@/components/ui";

export const metadata = { title: "Sources & carrier health" };

const STATUSES = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_failed", "returned", "exception", "notification", "unknown"];

function age(min: number | null) {
  if (min == null) return "never";
  if (min < 60) return `${Math.round(min)} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}

export default async function SourcesPage() {
  const { user } = await requireActor();
  const d = await sourcesDetail(getDb());
  const perm = (p: Parameters<typeof can>[1]) => can(user.role, p);

  return (
    <>
      <PageHeader title="Sources & carrier health" subtitle="Each source has its own adapter. A failed or partial run never advances the watermark or erases evidence — the last good values stay visible and are marked stale." />

      <Card title="Connections">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-sm">
            <caption className="sr-only">Source connections and freshness</caption>
            <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Source</th><th className="pr-2">State</th><th className="pr-2">Last success</th><th className="pr-2">Coverage</th><th className="pr-2">Notes</th><th></th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {d.conns.map((c) => (
                <tr key={c.id} className="align-top">
                  <td className="py-2 pr-2"><div className="font-medium">{c.label}</div><div className="font-mono text-xs text-slate">{c.id} · {c.mode}{c.endpointVerified ? " · endpoint verified" : c.kind === "geohaul" ? " · endpoint unverified" : ""}</div></td>
                  <td className="pr-2"><FreshPill label={c.fresh.label} title={c.lastError ?? undefined} /></td>
                  <td className="pr-2 text-xs">{age(c.fresh.ageMinutes)}<div className="text-slate"><Time d={c.lastSuccessAt} /></div></td>
                  <td className="pr-2 text-xs">{c.oldestCoveredAt ? <>from <Time d={c.oldestCoveredAt} withDate /></> : "—"}{c.completedWatermark && <div className="text-slate">watermark <Time d={c.completedWatermark} /></div>}</td>
                  <td className="max-w-xs pr-2 text-xs text-slate">{c.lastError && <div className="text-red-700">{c.lastError}</div>}{c.coverageNotes}</td>
                  <td className="text-right">
                    {perm("sync.retry") && c.kind !== "warehouse" && c.status !== "not_connected" && (
                      <ActionForm action={act.retrySourceAction} submit="Retry" submitClassName={btn.small}><input type="hidden" name="connectionId" value={c.id} /></ActionForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-slate">“Not connected” means no credentials are configured on the server. Credentials live only in server environment variables — never in this UI.</p>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Carrier health (master AWBs)">
          {d.carrierHealth.length === 0 ? <Empty>No parcels yet.</Empty> : (
            <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-sm">
              <caption className="sr-only">Carrier health</caption>
              <thead className="text-xs uppercase text-slate"><tr><th className="py-1">Account</th><th>Parcels</th><th>No pickup</th><th>Exceptions</th><th>Unmatched</th><th>Latest event</th></tr></thead>
              <tbody className="tabular divide-y divide-slate-100">
                {d.carrierHealth.map((h) => (
                  <tr key={h.account}><td className="py-1.5 font-mono text-xs">{h.account}</td><td>{h.parcels}</td><td>{h.noPickup}</td><td className={h.exceptions ? "text-red-700" : ""}>{h.exceptions}</td><td className={h.unmatched ? "text-amber-900" : ""}>{h.unmatched}</td><td className="text-xs">{h.latestEvent ? formatInZone(new Date(h.latestEvent)) : "—"}</td></tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          {perm("parcel.match") && (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm font-medium text-teal">Add AWBs to tracking</summary>
              <p className="mt-1 text-xs text-slate">SMSA has no “list my shipments” endpoint, so AWBs not in Shopify or a manifest must be added here.</p>
              <ActionForm action={act.trackAwbsAction} submit="Add to tracking" className="mt-2 space-y-2">
                <select name="carrierAccountId" className={input} aria-label="Carrier account"><option>smsa-uae</option><option>smsa-ksa</option><option>geohaul-ksa</option></select>
                <textarea name="awbs" rows={3} required className={input} placeholder="One AWB per line" aria-label="AWBs" />
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title="Imports">
          <ul className="space-y-1 text-sm">
            {d.imports.length === 0 && <li className="text-slate">No imports yet.</li>}
            {d.imports.map((b) => (
              <li key={b.id} className="flex flex-wrap justify-between gap-2">
                <span><Badge tone={b.status === "succeeded" ? "green" : b.status === "partial" ? "amber" : "red"}>{b.status}</Badge> {b.kind.replace(/_/g, " ")} · <span className="text-xs">{b.filename}</span></span>
                <span className="text-xs text-slate">{b.rowsAccepted}/{b.rowsTotal} rows · <Time d={b.createdAt} /></span>
                {b.limitsNote && <span className="w-full text-xs text-amber-900">{b.limitsNote}</span>}
                {b.errors.length > 0 && <span className="w-full text-xs text-slate">First issue: row {b.errors[0].row} — {b.errors[0].message}</span>}
              </li>
            ))}
          </ul>
          <div className="mt-3 space-y-3">
            {perm("import.manifest") && (
              <details>
                <summary className="cursor-pointer text-sm font-medium text-teal">Upload packing manifest (CSV)</summary>
                <p className="mt-1 text-xs text-slate">Columns: carrier_account, awb, piece_id, store, order_number, sku, qty, shopify_line_id, declared_value, declared_currency, packed_at. Re-uploading the same rows is safe.</p>
                <ActionForm action={act.importManifestAction} submit="Import manifest" className="mt-2 space-y-2"><input type="file" name="file" accept=".csv,text/csv" required className="text-sm" aria-label="Manifest CSV" /></ActionForm>
              </details>
            )}
            {perm("import.ledger") && (
              <details>
                <summary className="cursor-pointer text-sm font-medium text-teal">Upload washer sheet export (CSV, reference only)</summary>
                <ActionForm action={act.importLedgerAction} submit="Import for comparison" className="mt-2 space-y-2"><input type="file" name="file" accept=".csv,text/csv" required className="text-sm" aria-label="Ledger CSV" /></ActionForm>
              </details>
            )}
            {perm("import.orders") && (
              <details>
                <summary className="cursor-pointer text-sm font-medium text-teal">Upload Shopify Orders CSV (history beyond API reach)</summary>
                <p className="mt-1 text-xs text-slate">Only orders not already synced from the API are imported. The CSV has no line IDs or fulfillment IDs — coverage is marked limited.</p>
                <ActionForm action={act.importOrdersCsvAction} submit="Import orders" className="mt-2 space-y-2">
                  <select name="storeId" className={input} aria-label="Store"><option value="me">Baby Brezza ME</option><option value="ksa">Baby Brezza KSA</option></select>
                  <input type="file" name="file" accept=".csv,text/csv" required className="text-sm" aria-label="Orders CSV" />
                </ActionForm>
              </details>
            )}
          </div>
        </Card>
      </div>

      <Card title="Status mappings" id="mappings" className="mt-4 scroll-mt-20">
        {d.unmapped.length > 0 && (
          <p className="mb-2 rounded-md bg-amber-50 p-2 text-sm text-amber-900 ring-1 ring-amber-200">
            {d.unmapped.length} unmapped code(s) seen: {d.unmapped.map((u) => `${(u.details as { carrier?: string }).carrier ?? ""} ${(u.details as { rawCode?: string }).rawCode ?? u.title}`).join(", ")}. Events with unmapped or unverified codes never count as handover.
          </p>
        )}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <caption className="sr-only">Carrier status code mappings</caption>
            <thead className="text-xs uppercase text-slate"><tr><th className="py-1 pr-2">Carrier</th><th className="pr-2">Raw code</th><th className="pr-2">Maps to</th><th className="pr-2">Verified</th><th>Source</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {d.mappings.map((m) => (
                <tr key={m.id}><td className="py-1 pr-2">{m.carrier}</td><td className="pr-2 font-mono text-xs">{m.rawCode}</td><td className="pr-2">{m.mappedStatus.replace(/_/g, " ")}</td><td className="pr-2">{m.verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified</Badge>}</td><td className="text-xs text-slate">{m.source}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        {perm("admin.mappings") && (
          <details className="mt-3">
            <summary className="cursor-pointer text-sm font-medium text-teal">Add or correct a mapping</summary>
            <ActionForm action={act.statusMappingAction} submit="Save mapping" className="mt-2 grid gap-2 sm:grid-cols-2">
              <div><label className={label} htmlFor="sm-c">Carrier</label><select id="sm-c" name="carrier" className={input}><option value="smsa">SMSA</option><option value="geohaul">GeoHaul</option></select></div>
              <div><label className={label} htmlFor="sm-r">Raw code</label><input id="sm-r" name="rawCode" required className={input} /></div>
              <div><label className={label} htmlFor="sm-m">Maps to</label><select id="sm-m" name="mappedStatus" className={input}>{STATUSES.map((x) => <option key={x} value={x}>{x.replace(/_/g, " ")}</option>)}</select></div>
              <div><label className={label} htmlFor="sm-s">Source of truth</label><input id="sm-s" name="source" required className={input} placeholder="SMSA statuslookup response, 2026-12-09" /></div>
              <label className="flex items-center gap-2 text-xs sm:col-span-2"><input type="checkbox" name="verified" value="1" /> Verified against the carrier’s own status list (only verified pickup codes count as handover)</label>
            </ActionForm>
          </details>
        )}
      </Card>

      <Card title="Recent sync runs" className="mt-4">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <caption className="sr-only">Recent sync runs</caption>
            <thead className="uppercase text-slate"><tr><th className="py-1 pr-2">Started</th><th className="pr-2">Source</th><th className="pr-2">Kind</th><th className="pr-2">Status</th><th className="pr-2">Seen / updated</th><th className="pr-2">Retries</th><th className="pr-2">Watermark</th><th>Notes</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {d.runs.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="tabular py-1 pr-2">{formatInZone(r.startedAt)}</td>
                  <td className="pr-2 font-mono">{r.connectionId}</td>
                  <td className="pr-2">{r.kind}</td>
                  <td className="pr-2"><Badge tone={r.status === "succeeded" ? "green" : r.status === "partial" ? "amber" : r.status === "failed" ? "red" : "neutral"}>{r.status}</Badge></td>
                  <td className="tabular pr-2">{r.recordsSeen} / {r.recordsUpserted}{r.recordsRejected ? ` (${r.recordsRejected} rejected)` : ""}</td>
                  <td className="tabular pr-2">{r.retries}</td>
                  <td className="pr-2">{r.watermarkAdvanced ? "advanced" : "held"}</td>
                  <td className="text-slate">{r.error && <span className="text-red-700">{r.error} </span>}{r.notes.join(" · ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
