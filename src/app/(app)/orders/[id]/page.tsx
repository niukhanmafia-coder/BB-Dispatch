import Link from "next/link";
import { notFound } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { assignableUsers, orderDetail } from "@/services/queries";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, DueBadge, KV, PageHeader, SeverityBadge, StatusBadge, StoreTag, Time, btn, input, label } from "@/components/ui";
import { formatInZone } from "@/domain/time";

export const metadata = { title: "Order detail" };

const HOLD_CODES = [
  ["customer_request", "Customer request"],
  ["stop_shipment", "Stop shipment"],
  ["refund_pending", "Refund pending"],
  ["declared_value_correction", "Declared value correction"],
  ["address", "Address / contact"],
  ["other", "Other"],
];

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { user, actor } = await requireActor();
  const db = getDb();
  const d = await orderDetail(db, actor, id);
  if (!d) notFound();
  const o = d.order;
  const now = new Date();
  const users = await assignableUsers(db, [o.storeId]);
  const accounts = ["smsa-uae", "smsa-ksa", "geohaul-ksa"];
  const perm = (p: Parameters<typeof can>[1]) => can(user.role, p);

  return (
    <>
      <PageHeader
        title={`${o.storeId.toUpperCase()} ${o.orderNumber}`}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <StoreTag storeId={o.storeId} /> Ship to {o.shippingCountry ?? "?"} · lane {d.lane?.label ?? "none"} · created <Time d={o.sourceCreatedAt} />
            {o.test && <Badge tone="amber">Shopify test order — excluded</Badge>}
            {o.importedVia === "csv_import" && <Badge tone="amber">Imported from Orders CSV (limited fields)</Badge>}
          </span>
        }
        actions={<Link href="/queue" className={btn.secondary}>← Queue</Link>}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Shopify (administrative record)">
          <KV
            items={[
              ["Financial status", o.financialStatus ?? "—"],
              ["Payment", o.isCod ? (o.codApproved ? "COD — approved" : "COD — not approved") : o.paymentClearedAt ? <>Cleared <Time d={o.paymentClearedAt} /></> : "Not cleared"],
              ["Fulfillment status", o.shopifyFulfillmentStatus ?? "—"],
              ["Canceled", o.cancelledAt ? <Time d={o.cancelledAt} /> : "No"],
              ["Shipping details", o.shippingValid ? "Valid" : `Invalid: ${o.shippingIssue}`],
              ["Consignee ID", <ConsigneeStatus key="c" status={o.consigneeIdStatus} />],
            ]}
          />
          <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate">Lines</h3>
          <ul className="mt-1 divide-y divide-slate-100 text-sm">
            {d.lines.map((l) => (
              <li key={l.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span className="min-w-0"><span className="font-mono text-xs font-semibold">{l.sku ?? "no SKU"}</span> <span className="text-slate">{l.title}</span></span>
                <span className="tabular text-xs text-slate">qty {l.quantity} · current {l.currentQuantity} · Shopify fulfilled {l.shopifyFulfilledQuantity}{l.refundedQuantity ? ` · refunded ${l.refundedQuantity}` : ""}</span>
              </li>
            ))}
          </ul>
          <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate">Shopify fulfillments</h3>
          {d.fulfillments.length === 0 ? <p className="text-sm text-slate">None</p> : (
            <ul className="mt-1 space-y-1 text-sm">
              {d.fulfillments.map((f) => (
                <li key={f.id}>
                  <Time d={f.createdAtSource} /> · {f.trackingCompany ?? "no carrier"} <span className="font-mono text-xs">{f.trackingNumbers.join(", ") || "no tracking"}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-slate">A Shopify fulfillment is not proof of shipment. Handover needs a verified carrier pickup scan or lead-reviewed proof.</p>
        </Card>

        <Card title="Physical evidence (packing · carrier)">
          {d.parcels.filter((p) => !p.pieceId).length === 0 ? <p className="text-sm text-slate">No parcels linked yet.</p> : (
            <ul className="space-y-3">
              {d.parcels.filter((p) => !p.pieceId).map((p) => {
                const pieces = d.parcels.filter((x) => x.parentParcelId === p.id);
                const evs = d.events.filter((e) => e.parcelId === p.id || pieces.some((x) => x.id === e.parcelId));
                return (
                  <li key={p.id} className="rounded-lg border border-slate-200 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-sm font-semibold">{p.awb}</span>
                      <span className="flex flex-wrap gap-1">
                        <Badge>{p.carrierAccountId}</Badge>
                        <Badge tone={p.handoverAt ? "green" : p.physicalState === "label_created" || p.physicalState === "booked" ? "amber" : "neutral"}>{p.handoverAt ? "Handed over" : p.physicalState.replace(/_/g, " ")}</Badge>
                        {p.exceptionOpen && <Badge tone="red">Exception</Badge>}
                        {p.referenceOnly && <Badge>Reference only</Badge>}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-slate">
                      Match: {p.matchStatus} ({p.matchBasis ?? "—"}) · ref “{p.reference ?? "—"}” · booked <Time d={p.bookedAt} />
                      {p.declaredValue && <> · declared {p.declaredValue} {p.declaredCurrency}</>}
                      {pieces.length > 0 && <> · {pieces.length} piece(s): {pieces.map((x) => x.pieceId).join(", ")}</>}
                    </div>
                    {p.handoverAt && <div className="mt-1 text-xs text-emerald-800">Handover <Time d={p.handoverAt} /> · basis: {p.handoverBasis === "carrier_scan" ? "verified carrier scan" : "lead-reviewed proof"}</div>}
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs font-medium text-teal">Scan timeline ({evs.length})</summary>
                      <ol className="mt-2 space-y-1 border-l-2 border-slate-200 pl-3 text-xs">
                        {evs.map((e) => (
                          <li key={e.id}>
                            <Time d={e.occurredAt} /> · <span className="font-mono">{e.rawCode}</span> → {e.mappedStatus.replace(/_/g, " ")}{" "}
                            {e.mappingVerified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">unverified — not evidence</Badge>}
                            {e.pieceId && <span className="text-slate"> · piece {e.pieceId}</span>}
                            <div className="text-slate">{e.rawDescription} {e.location && `· ${e.location}`} · source {e.sourceLocalTime ?? "—"} {e.sourceTimezone ?? ""}</div>
                          </li>
                        ))}
                      </ol>
                    </details>
                    {perm("evidence.handover.submit") && !p.handoverAt && (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs font-medium text-teal">Submit handover proof</summary>
                        <ActionForm action={act.handoverProofAction} submit="Submit for Lead review" className="mt-2 space-y-2">
                          <input type="hidden" name="parcelId" value={p.id} />
                          <div><label className={label} htmlFor={`ho-${p.id}`}>Handover time</label><input id={`ho-${p.id}`} name="handoverAt" type="datetime-local" required className={input} /></div>
                          <div><label className={label} htmlFor={`hs-${p.id}`}>Proof</label><input id={`hs-${p.id}`} name="summary" required className={input} placeholder="Signed SMSA pickup sheet, 15:00 run" /></div>
                          <div><label className={label} htmlFor={`hu-${p.id}`}>Link (https, optional)</label><input id={`hu-${p.id}`} name="externalUrl" type="url" className={input} /></div>
                        </ActionForm>
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Components owed (SKU-level reconciliation)" className="mt-4">
        <div className="space-y-4">
          {d.lines.map((l) => {
            const obs = d.obligations.filter((x) => x.ob.lineId === l.id);
            if (!obs.length) return null;
            const isBundle = obs.length > 1 || obs[0].ob.isBundleComponent;
            const splits = d.splits.filter((sp) => sp.lineId === l.id);
            return (
              <div key={l.id} className="rounded-lg border border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-3 py-2 text-sm">
                  <span><span className="font-mono text-xs font-semibold">{l.sku}</span> × {l.currentQuantity} {isBundle && <Badge tone="violet">Bundle · {obs[0].ob.bundlePolicy === "fpa_washer_split" ? "FPA exception allowed" : obs[0].ob.bundlePolicy === "partial_release" ? "partial release (parent stays unfulfilled)" : "lead approval"}</Badge>}</span>
                  <span className="text-xs text-slate">1 sold unit → {obs.map((x) => `${x.ob.qtyPerUnit}× ${x.ob.componentSku}`).join(" + ")}</span>
                </div>
                <ul className="divide-y divide-slate-100">
                  {obs.map(({ ob, ownerName }) => {
                    const pre = d.preorders.find((p) => p.obligationId === ob.id);
                    const allocs = d.allocations.filter((a) => a.obligationId === ob.id);
                    return (
                      <li key={ob.id} className="p-3">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-sm font-semibold">{ob.componentSku}</span>
                              <StatusBadge status={ob.status} />
                              {ob.isWasher && <Badge tone="teal">Washer</Badge>}
                              {ob.fpaExceptionRecordedAt && <Badge tone="green">Owed-washer exception recorded <Time d={ob.fpaExceptionRecordedAt} /></Badge>}
                            </div>
                            <div className="text-xs text-slate">{ob.componentTitle}</div>
                            <div className="tabular mt-1 text-xs">
                              ordered {ob.orderedQty} · canceled/refunded {ob.canceledQty}{ob.closedByEvidenceQty ? ` · closed by evidence ${ob.closedByEvidenceQty}` : ""} · packed {ob.packedQty} · booked {ob.bookedQty} · handed over {ob.handedOverQty} · <strong>owed {ob.stillOwedQty}</strong>
                            </div>
                            {ob.blockedReasons.length > 0 && <div className="mt-1 text-xs text-amber-900">{ob.blockedReasons.join("; ")}</div>}
                            <div className="mt-1 text-xs text-slate">
                              Shopify: {ob.shopifyState} · physical: {ob.physicalState} · delivery: {ob.deliveryState}
                              {ob.handedOverAt && <> · handed over <Time d={ob.handedOverAt} /> {ob.handedOverOnTime === false ? <Badge tone="red">late</Badge> : ob.handedOverOnTime ? <Badge tone="green">on time</Badge> : null}</>}
                            </div>
                            {allocs.length > 0 && <div className="mt-1 text-xs text-slate">Packing: {allocs.map((a) => `${a.qty} on ${d.parcels.find((p) => p.id === a.parcelId)?.pieceId || d.parcels.find((p) => p.id === a.parcelId)?.awb} (${a.source.replace(/_/g, " ")}${a.status === "voided" ? ", voided" : ""})`).join("; ")}</div>}
                            {pre && <div className="mt-1 text-xs">Preorder ETA: original <strong>{pre.originalPromisedDate ?? "—"}</strong> · current <strong>{pre.currentPromisedDate ?? "missing"}</strong> · {pre.reservationStatus}{pre.releasedAt && <> (released <Time d={pre.releasedAt} />)</>}</div>}
                          </div>
                          <div className="text-right text-xs">
                            <DueBadge dueBy={ob.dueBy} now={now} />
                            {ob.firstEligibleAt && <div className="text-slate">eligible since <Time d={ob.firstEligibleAt} /></div>}
                            <div className="mt-1 font-medium">{ownerName ?? <span className="text-amber-900">Unassigned</span>}</div>
                            {ob.nextAction && <div className="text-slate">{ob.nextAction}</div>}
                          </div>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-3 text-xs">
                          {perm("queue.assign") && (
                            <details>
                              <summary className="cursor-pointer font-medium text-teal">Assign</summary>
                              <ActionForm action={act.assignAction} submit="Save" className="mt-2 w-72 space-y-2">
                                <input type="hidden" name="obligationId" value={ob.id} />
                                <select name="ownerUserId" defaultValue={ob.ownerUserId ?? ""} className={input} aria-label="Owner">
                                  <option value="">Unassigned</option>
                                  {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                                </select>
                                <input name="nextAction" defaultValue={ob.nextAction ?? ""} placeholder="Next action" className={input} aria-label="Next action" />
                              </ActionForm>
                            </details>
                          )}
                          {perm("evidence.packing") && ob.stillOwedQty > 0 && (
                            <details>
                              <summary className="cursor-pointer font-medium text-teal">Record packing</summary>
                              <ActionForm action={act.recordPackingAction} submit="Record" className="mt-2 w-72 space-y-2">
                                <input type="hidden" name="obligationId" value={ob.id} />
                                <select name="carrierAccountId" className={input} aria-label="Carrier account">{accounts.map((a) => <option key={a}>{a}</option>)}</select>
                                <input name="awb" required placeholder="AWB" className={input} aria-label="AWB" />
                                <input name="pieceId" placeholder="Piece AWB (optional)" className={input} aria-label="Piece AWB" />
                                <input name="qty" type="number" min={1} max={ob.stillOwedQty} defaultValue={ob.stillOwedQty} className={input} aria-label="Quantity" />
                              </ActionForm>
                            </details>
                          )}
                          {perm("hold.place") && ob.stillOwedQty > 0 && (
                            <details>
                              <summary className="cursor-pointer font-medium text-teal">Place hold</summary>
                              <ActionForm action={act.placeHoldAction} submit="Place hold" className="mt-2 w-72 space-y-2">
                                <input type="hidden" name="obligationId" value={ob.id} />
                                <select name="reasonCode" className={input} aria-label="Hold reason">{HOLD_CODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                                <input name="reason" required placeholder="Details" className={input} aria-label="Details" />
                              </ActionForm>
                            </details>
                          )}
                          {perm("evidence.closure.submit") && ob.stillOwedQty > 0 && (
                            <details>
                              <summary className="cursor-pointer font-medium text-teal">Refund/cancel evidence</summary>
                              <ActionForm action={act.closureAction} submit="Submit for review" className="mt-2 w-72 space-y-2">
                                <input type="hidden" name="obligationId" value={ob.id} />
                                <select name="kind" className={input} aria-label="Kind"><option value="refund_confirmation">Refund confirmation</option><option value="cancellation_confirmation">Cancellation confirmation</option></select>
                                <input name="units" type="number" min={1} max={ob.stillOwedQty} defaultValue={1} className={input} aria-label="Units" />
                                <input name="summary" required placeholder="e.g. Refund approved in Shopify by CS" className={input} aria-label="Summary" />
                              </ActionForm>
                            </details>
                          )}
                          {pre && perm("preorder.eta") && pre.reservationStatus !== "released" && (
                            <details>
                              <summary className="cursor-pointer font-medium text-teal">Update ETA</summary>
                              <ActionForm action={act.preorderEtaAction} submit="Save ETA" className="mt-2 w-72 space-y-2">
                                <input type="hidden" name="obligationId" value={ob.id} />
                                <input name="currentPromisedDate" type="date" defaultValue={pre.currentPromisedDate ?? ""} className={input} aria-label="ETA" />
                                <input name="reason" required placeholder="Reason for change" className={input} aria-label="Reason" />
                              </ActionForm>
                            </details>
                          )}
                          {pre && perm("preorder.release") && pre.reservationStatus !== "released" && (
                            <ActionForm action={act.releasePreorderAction} submit="Release preorder to queue" submitClassName={btn.small} confirm="Release to the dispatch queue? The SLA clock starts now; the original ETA is kept.">
                              <input type="hidden" name="obligationId" value={ob.id} />
                            </ActionForm>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {isBundle && (
                  <div className="border-t border-slate-100 p-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate">Split fulfillment</h3>
                    {splits.map((sp) => (
                      <div key={sp.id} className="mt-2 rounded-md bg-slate-50 p-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={sp.status === "approved" ? "green" : sp.status === "voided" ? "neutral" : "amber"}>{sp.status}</Badge>
                          <span>{sp.policyApplied.replace(/_/g, " ")} · ship now {sp.shipNow.map((x) => `${x.qty}× ${x.componentSku}`).join(", ")} · owed later {sp.deferred.map((x) => `${x.qty}× ${x.componentSku}`).join(", ") || "—"}</span>
                        </div>
                        <div className="mt-1 text-slate">“{sp.reason}” · <Time d={sp.createdAt} />{sp.shipNowAwb && <> · AWB {sp.shipNowAwb}</>}{sp.requiredDeclaredValue && <> · must declare {sp.requiredDeclaredValue} {sp.requiredDeclaredCurrency}</>}</div>
                        <div className="mt-1 flex gap-2">
                          {sp.status === "recorded" && perm("split.approve") && <ActionForm action={act.approveSplitAction} submit="Approve" submitClassName={btn.small}><input type="hidden" name="splitId" value={sp.id} /></ActionForm>}
                          {sp.status !== "voided" && perm("split.record") && (
                            <details><summary className="cursor-pointer text-teal">Void</summary>
                              <ActionForm action={act.voidSplitAction} submit="Void split" submitClassName={btn.danger}><input type="hidden" name="splitId" value={sp.id} /><input name="reason" required placeholder="Reason" className={input} aria-label="Reason" /></ActionForm>
                            </details>
                          )}
                        </div>
                      </div>
                    ))}
                    {perm("split.record") && !splits.some((x) => x.status !== "voided") && obs.some((x) => x.ob.stillOwedQty > 0) && (
                      <ActionForm action={act.recordSplitAction} submit="Record split" className="mt-2 space-y-2 text-xs">
                        <input type="hidden" name="lineId" value={l.id} />
                        <p className="text-slate">Record which components ship now <strong>before</strong> the existing workflow touches Shopify. This app never fulfills in Shopify.</p>
                        <div className="flex flex-wrap gap-3">
                          {obs.map(({ ob }) => (
                            <label key={ob.id} className="flex items-center gap-2">
                              <input type="hidden" name="componentSku" value={ob.componentSku} />
                              <span className="font-mono">{ob.componentSku}</span>
                              <input name={`qty:${ob.componentSku}`} type="number" min={0} max={Math.max(0, ob.stillOwedQty - ob.bookedQty)} defaultValue={0} className="w-16 rounded border border-slate-300 px-2 py-1" aria-label={`Ship now quantity ${ob.componentSku}`} />
                              <span className="text-slate">of {Math.max(0, ob.stillOwedQty - ob.bookedQty)}</span>
                            </label>
                          ))}
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <input name="reason" required placeholder="Reason (e.g. washer out of stock)" className={input} aria-label="Reason" />
                          <input name="shipNowAwb" placeholder="AWB for the part shipping now (optional)" className={input} aria-label="AWB" />
                        </div>
                      </ActionForm>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Holds">
          {d.holds.length === 0 ? <p className="text-sm text-slate">No holds.</p> : (
            <ul className="space-y-2 text-sm">
              {d.holds.map((h) => (
                <li key={h.id} className="rounded-md border border-slate-200 p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={h.active ? "violet" : "neutral"}>{h.active ? "Active" : "Released"}</Badge>
                    <span className="font-medium">{h.reasonCode.replace(/_/g, " ")}</span>
                    <span className="text-xs text-slate">{h.scope}{h.confirmedAt ? " · confirmed" : " · not yet confirmed"}</span>
                  </div>
                  <div className="text-xs text-slate">{h.reason} · <Time d={h.createdAt} />{h.releaseNote && ` · released: ${h.releaseNote}`}</div>
                  {h.active && (
                    <div className="mt-1 flex flex-wrap gap-2">
                      {!h.confirmedAt && perm("hold.confirm") && <ActionForm action={act.confirmHoldAction} submit="Confirm hold" submitClassName={btn.small}><input type="hidden" name="holdId" value={h.id} /></ActionForm>}
                      {perm("hold.release") && (
                        <details><summary className="cursor-pointer text-xs text-teal">Release</summary>
                          <ActionForm action={act.releaseHoldAction} submit="Release" submitClassName={btn.small}><input type="hidden" name="holdId" value={h.id} /><input name="note" required placeholder="Release note" className={input} aria-label="Release note" /></ActionForm>
                        </details>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {perm("hold.place") && (
            <details className="mt-3">
              <summary className="cursor-pointer text-xs font-medium text-teal">Place order-level hold</summary>
              <ActionForm action={act.placeHoldAction} submit="Place hold" className="mt-2 space-y-2">
                <input type="hidden" name="orderId" value={o.id} />
                <select name="reasonCode" className={input} aria-label="Hold reason">{HOLD_CODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                <input name="reason" required placeholder="Details" className={input} aria-label="Details" />
              </ActionForm>
            </details>
          )}
        </Card>

        <Card title="Review cases">
          {d.cases.length === 0 ? <p className="text-sm text-slate">No cases.</p> : (
            <ul className="space-y-2 text-sm">
              {d.cases.map((c) => (
                <li key={c.id} className="flex flex-wrap items-start justify-between gap-2">
                  <Link href={`/review/${c.id}`} className="min-w-0 flex-1 text-teal hover:underline">{c.title}</Link>
                  <span className="flex gap-1"><SeverityBadge severity={c.severity} /><Badge>{c.status.replace("_", " ")}</Badge></span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Evidence">
          {d.evidence.length === 0 ? <p className="text-sm text-slate">No evidence records.</p> : (
            <ul className="space-y-1 text-sm">
              {d.evidence.map(({ e, by }) => (
                <li key={e.id}>
                  <Badge tone={e.reviewStatus === "accepted" ? "green" : e.reviewStatus === "rejected" ? "red" : "amber"}>{e.reviewStatus}</Badge> <span className="font-medium">{e.kind.replace(/_/g, " ")}</span> — {e.summary} <span className="text-xs text-slate">· {by ?? "system"} · <Time d={e.submittedAt} /></span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Washer ledger rows (reference only)">
          {d.ledger.length === 0 ? <p className="text-sm text-slate">Not in the imported ledger.</p> : (
            <ul className="space-y-1 text-sm">
              {d.ledger.map((l) => (
                <li key={l.id}>Row {l.rowNumber}: {l.sku} × {l.qtyOwed} — “{l.ledgerStatus}” {l.ledgerAwb && <span className="font-mono text-xs">AWB {l.ledgerAwb}</span>}</li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-slate">The old sheet is never treated as a fulfillment ledger; the verified state above wins.</p>
        </Card>
      </div>

      <Card title="Audit history" className="mt-4">
        {d.audit.length === 0 ? <p className="text-sm text-slate">No changes recorded.</p> : (
          <ol className="space-y-1 text-xs">
            {d.audit.map((a) => (
              <li key={a.id} className="flex flex-wrap gap-x-2">
                <span className="tabular text-slate">{formatInZone(a.at)}</span>
                <span className="font-medium">{a.actorLabel}</span>
                <span>{a.action.replace(/_/g, " ")}</span>
                <span className="break-all text-slate">{a.newValue ? JSON.stringify(a.newValue).slice(0, 160) : ""}</span>
                {a.reason && <span className="text-slate">“{a.reason}”</span>}
              </li>
            ))}
          </ol>
        )}
      </Card>
    </>
  );
}

function ConsigneeStatus({ status }: { status: string }) {
  const tone = status === "present" ? "green" : status === "missing" || status === "invalid" ? "red" : status === "unverified" ? "amber" : "neutral";
  const text = { not_required: "Not required", present: "Present (format valid)", missing: "Missing", invalid: "Invalid", unverified: "Present — unverified format" }[status] ?? status;
  return <Badge tone={tone}>{text}</Badge>;
}
