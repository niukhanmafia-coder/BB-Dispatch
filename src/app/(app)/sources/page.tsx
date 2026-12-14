import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { sourcesDetail } from "@/services/queries";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { LiveCredentialsPanel } from "@/components/live-credentials";
import { liveCheckAvailability } from "@/services/credential-check";
import { syncNowButton, syncProgressText } from "@/services/sync";
import { configuredSecrets } from "@/lib/env";
import { Badge, Card, Empty, FreshPill, PageHeader, Time, btn, cx, input, label, tbl } from "@/components/ui";

export const metadata = { title: "Sources & carrier health" };
// The admin "Check live credentials" action runs in this page's function (four parallel
// checks, each capped at ~20 s), and so does "Sync now" (time-budgeted to ~35 s, then a
// reconcile; an unfinished import continues on the next sync).
export const maxDuration = 60;

const STATUSES = ["label_created", "picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_failed", "returned", "exception", "notification", "unknown"];

const summaryCls = "cursor-pointer text-sm font-medium text-link hover:underline";
const fileInput = "block w-full min-w-0 text-sm text-ink-3 file:mr-3 file:rounded-lg file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-ink hover:file:bg-pane";
const note = "rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]";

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
  const liveGate = liveCheckAvailability();
  // Names only (which sources have credentials on the server) — never values.
  const secrets = configuredSecrets();

  return (
    <div className="space-y-6">
      <PageHeader title="Sources & carrier health" subtitle="Each source has its own adapter. A failed or partial run never advances the watermark or erases evidence — the last good values stay visible and are marked stale." />

      <Card title="Connections" flush>
        <div className="relative overflow-x-auto">
          <table className={cx(tbl.table, "min-w-[720px]")}>
            <caption className="sr-only">Source connections and freshness</caption>
            <thead><tr><th className={tbl.th}>Source</th><th className={tbl.th}>State</th><th className={tbl.th}>Last success</th><th className={tbl.th}>Coverage</th><th className={tbl.th}>Notes</th><th className={tbl.th}><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {d.conns.map((c) => (
                <tr key={c.id} className="hover:bg-pane">
                  <td className={tbl.td}><div className="font-medium text-ink">{c.label}</div><div className="mt-0.5 font-mono text-[11.5px] text-muted">{c.id} · {c.mode}{c.endpointVerified ? " · endpoint verified" : c.kind === "geohaul" ? " · endpoint unverified" : ""}</div></td>
                  <td className={tbl.td}><FreshPill label={c.fresh.label} title={c.lastError ?? undefined} /></td>
                  <td className={cx(tbl.td, "text-xs text-ink-3")}>{age(c.fresh.ageMinutes)}<div className="text-muted"><Time d={c.lastSuccessAt} /></div></td>
                  <td className={cx(tbl.td, "text-xs text-ink-3")}>{c.oldestCoveredAt ? <>from <Time d={c.oldestCoveredAt} withDate /></> : "—"}{c.completedWatermark && <div className="text-muted">watermark <Time d={c.completedWatermark} /></div>}</td>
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
        <p className="border-t border-line-2 px-5 py-3 text-xs text-muted">“Not connected” means the source has not synced yet or has no credentials on the server. Credentials live only in server environment variables — never in this UI. Each sync runs for up to about 35 seconds and saves its progress; a large first import continues on the next sync (every 15 minutes, or press “Continue sync”).</p>
      </Card>

      {perm("admin.credentials") && (
        <Card title="Live credentials" flush>
          <LiveCredentialsPanel action={act.liveCredentialCheckAction} unavailable={liveGate.allowed ? undefined : liveGate.reason} />
        </Card>
      )}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card title="Carrier health (master AWBs)" flush>
          {d.carrierHealth.length === 0 ? <div className="p-5"><Empty>No parcels yet.</Empty></div> : (
            <div className="relative overflow-x-auto">
            <table className={cx(tbl.table, "min-w-[520px]")}>
              <caption className="sr-only">Carrier health</caption>
              <thead><tr><th className={tbl.th}>Account</th><th className={cx(tbl.th, "text-right")}>Parcels</th><th className={cx(tbl.th, "text-right")}>No pickup</th><th className={cx(tbl.th, "text-right")}>Exceptions</th><th className={cx(tbl.th, "text-right")}>Unmatched</th><th className={tbl.th}>Latest event</th></tr></thead>
              <tbody className="tabular">
                {d.carrierHealth.map((h) => (
                  <tr key={h.account} className="hover:bg-pane"><td className={cx(tbl.td, "whitespace-nowrap font-mono text-xs font-semibold text-ink")}>{h.account}</td><td className={cx(tbl.td, "text-right")}>{h.parcels}</td><td className={cx(tbl.td, "text-right")}>{h.noPickup}</td><td className={cx(tbl.td, "text-right", h.exceptions ? "font-semibold text-[#a1231f]" : "")}>{h.exceptions}</td><td className={cx(tbl.td, "text-right", h.unmatched ? "font-semibold text-[#8a5300]" : "")}>{h.unmatched}</td><td className={cx(tbl.td, "whitespace-nowrap text-xs text-muted")}>{h.latestEvent ? formatInZone(new Date(h.latestEvent)) : "—"}</td></tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          {perm("parcel.match") && (
            <details className="border-t border-line-2 px-5 py-3">
              <summary className={summaryCls}>Add AWBs to tracking</summary>
              <p className="mt-2 text-xs text-muted">SMSA has no “list my shipments” endpoint, so AWBs not in Shopify or a manifest must be added here.</p>
              <ActionForm action={act.trackAwbsAction} submit="Add to tracking" submitClassName={btn.primary} className="mt-3 space-y-2">
                <select name="carrierAccountId" className={input} aria-label="Carrier account"><option>smsa-uae</option><option>smsa-ksa</option><option>geohaul-ksa</option></select>
                <textarea name="awbs" rows={3} required className={cx(input, "font-mono")} placeholder="One AWB per line" aria-label="AWBs" />
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title="Imports">
          <ul className="divide-y divide-line-2 text-sm">
            {d.imports.length === 0 && <li className="text-muted">No imports yet.</li>}
            {d.imports.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0">
                <span className="flex min-w-0 flex-wrap items-center gap-2"><Badge tone={b.status === "succeeded" ? "green" : b.status === "partial" ? "amber" : "red"}>{b.status}</Badge> <span className="text-ink">{b.kind.replace(/_/g, " ")}</span> · <span className="break-all font-mono text-xs text-muted">{b.filename}</span></span>
                <span className="tabular text-xs text-muted">{b.rowsAccepted}/{b.rowsTotal} rows · <Time d={b.createdAt} /></span>
                {b.limitsNote && <span className="w-full text-xs text-[#8a5300]">{b.limitsNote}</span>}
                {b.errors.length > 0 && <span className="w-full text-xs text-muted">First issue: row {b.errors[0].row} — {b.errors[0].message}</span>}
              </li>
            ))}
          </ul>
          <div className="mt-4 space-y-3 border-t border-line-2 pt-4">
            {perm("import.manifest") && (
              <details>
                <summary className={summaryCls}>Upload packing manifest (CSV)</summary>
                <p className="mt-2 break-words text-xs text-muted">Columns: <span className="font-mono">carrier_account, awb, piece_id, store, order_number, sku, qty, shopify_line_id, declared_value, declared_currency, packed_at</span>. Re-uploading the same rows is safe.</p>
                <ActionForm action={act.importManifestAction} submit="Import manifest" submitClassName={btn.primary} className="mt-3 space-y-2"><input type="file" name="file" accept=".csv,text/csv" required className={fileInput} aria-label="Manifest CSV" /></ActionForm>
              </details>
            )}
            {perm("import.ledger") && (
              <details>
                <summary className={summaryCls}>Upload washer sheet export (CSV, reference only)</summary>
                <ActionForm action={act.importLedgerAction} submit="Import for comparison" submitClassName={btn.primary} className="mt-3 space-y-2"><input type="file" name="file" accept=".csv,text/csv" required className={fileInput} aria-label="Ledger CSV" /></ActionForm>
              </details>
            )}
            {perm("import.orders") && (
              <details>
                <summary className={summaryCls}>Upload Shopify Orders CSV (history beyond API reach)</summary>
                <p className="mt-2 text-xs text-muted">Only orders not already synced from the API are imported. The CSV has no line IDs or fulfillment IDs — coverage is marked limited.</p>
                <ActionForm action={act.importOrdersCsvAction} submit="Import orders" submitClassName={btn.primary} className="mt-3 space-y-2">
                  <select name="storeId" className={input} aria-label="Store"><option value="me">Baby Brezza ME</option><option value="ksa">Baby Brezza KSA</option></select>
                  <input type="file" name="file" accept=".csv,text/csv" required className={fileInput} aria-label="Orders CSV" />
                </ActionForm>
              </details>
            )}
          </div>
        </Card>
      </div>

      <Card title="Status mappings" id="mappings" className="scroll-mt-20" flush>
        {d.unmapped.length > 0 && (
          <div className="px-5 pt-4">
            <p className={note}>
              {d.unmapped.length} unmapped code(s) seen: {d.unmapped.map((u) => `${(u.details as { carrier?: string }).carrier ?? ""} ${(u.details as { rawCode?: string }).rawCode ?? u.title}`).join(", ")}. Events with unmapped or unverified codes never count as handover.
            </p>
          </div>
        )}
        <div className={cx("relative overflow-x-auto", d.unmapped.length > 0 && "mt-3")}>
          <table className={cx(tbl.table, "min-w-[600px]")}>
            <caption className="sr-only">Carrier status code mappings</caption>
            <thead><tr><th className={tbl.th}>Carrier</th><th className={tbl.th}>Raw code</th><th className={tbl.th}>Maps to</th><th className={tbl.th}>Verified</th><th className={tbl.th}>Source</th></tr></thead>
            <tbody>
              {d.mappings.map((m) => (
                <tr key={m.id} className="hover:bg-pane"><td className={tbl.td}>{m.carrier}</td><td className={cx(tbl.td, "font-mono text-xs text-ink")}>{m.rawCode}</td><td className={tbl.td}>{m.mappedStatus.replace(/_/g, " ")}</td><td className={tbl.td}>{m.verified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified</Badge>}</td><td className={cx(tbl.td, "text-xs text-muted")}>{m.source}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        {perm("admin.mappings") && (
          <details className="border-t border-line-2 px-5 py-3">
            <summary className={summaryCls}>Add or correct a mapping</summary>
            <ActionForm action={act.statusMappingAction} submit="Save mapping" submitClassName={btn.primary} className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1"><label className={label} htmlFor="sm-c">Carrier</label><select id="sm-c" name="carrier" className={input}><option value="smsa">SMSA</option><option value="geohaul">GeoHaul</option></select></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-r">Raw code</label><input id="sm-r" name="rawCode" required className={input} /></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-m">Maps to</label><select id="sm-m" name="mappedStatus" className={input}>{STATUSES.map((x) => <option key={x} value={x}>{x.replace(/_/g, " ")}</option>)}</select></div>
              <div className="space-y-1"><label className={label} htmlFor="sm-s">Source of truth</label><input id="sm-s" name="source" required className={input} placeholder="SMSA statuslookup response, 2026-12-09" /></div>
              <label className="flex items-center gap-2 text-xs text-ink-3 sm:col-span-2"><input type="checkbox" name="verified" value="1" className="accent-accent" /> Verified against the carrier’s own status list (only verified pickup codes count as handover)</label>
            </ActionForm>
          </details>
        )}
      </Card>

      <Card title="Recent sync runs" flush>
        <div className="relative overflow-x-auto">
          <table className={cx(tbl.table, "min-w-[760px] text-xs")}>
            <caption className="sr-only">Recent sync runs</caption>
            <thead><tr><th className={tbl.th}>Started</th><th className={tbl.th}>Source</th><th className={tbl.th}>Kind</th><th className={tbl.th}>Status</th><th className={tbl.th}>Seen / updated</th><th className={tbl.th}>Retries</th><th className={tbl.th}>Watermark</th><th className={tbl.th}>Notes</th></tr></thead>
            <tbody>
              {d.runs.map((r) => (
                <tr key={r.id} className="hover:bg-pane">
                  <td className={cx(tbl.td, "tabular whitespace-nowrap text-ink-3")}>{formatInZone(r.startedAt)}</td>
                  <td className={cx(tbl.td, "whitespace-nowrap font-mono text-ink")}>{r.connectionId}</td>
                  <td className={tbl.td}>{r.kind}</td>
                  <td className={tbl.td}><Badge tone={r.status === "succeeded" ? "green" : r.status === "partial" ? "amber" : r.status === "failed" ? "red" : "neutral"}>{r.status}</Badge></td>
                  <td className={cx(tbl.td, "tabular whitespace-nowrap")}>{r.recordsSeen} / {r.recordsUpserted}{r.recordsRejected ? ` (${r.recordsRejected} rejected)` : ""}</td>
                  <td className={cx(tbl.td, "tabular")}>{r.retries}</td>
                  <td className={tbl.td}>{r.watermarkAdvanced ? "advanced" : "held"}</td>
                  <td className={cx(tbl.td, "text-muted")}>{r.error && <span className="text-[#a1231f]">{r.error} </span>}{r.notes.join(" · ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
