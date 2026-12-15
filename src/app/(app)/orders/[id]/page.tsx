import Link from "next/link";
import { notFound } from "next/navigation";
import { FileDown } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { orderDetail } from "@/services/queries";
import { orderSummary, requestNow } from "@/services/board";
import { DOCUMENT_KIND_LABEL, listOrderDocuments } from "@/services/documents";
import { OrderSummaryPanel } from "@/components/orders/order-summary";
import { OpenClawProvider } from "@/components/orders/send-to-openclaw";
import { Badge, Card, PageHeader, StoreTag, Time, btn, cx, link } from "@/components/ui";
import { publicTrackingUrl } from "@/lib/tracking-links";
import { TrackLink } from "@/components/orders/what-to-do";
import { UpdateAwbCard, type UpdateAwbData } from "@/components/orders/update-awb";
import { listTrackingUpdates } from "@/services/tracking";
import { KANBAN_META } from "@/domain/kanban";
import { stageHelpFor, stageLabelFor, stuckReasonFor } from "@/components/board/stage-style";
import { opsWindowText, tooOldMessage } from "@/domain/window";
import { awbsInCheckQueue } from "@/services/awb-contents";
import { awbContentsView } from "@/components/orders/awb-contents-line";

export const metadata = { title: "Order" };
/** "Send to ALEX" and "Update AWB" (one Shopify read + write, 50 s deadline) run as server actions on this route. */
export const maxDuration = 60;

const H3 = "mt-5 text-[13px] font-semibold text-ink";
const SUMMARY_LINK = "cursor-pointer text-xs font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * One order: where it is on the board, what to do, Update AWB, Send to ALEX, its lines,
 * parcels with tracking, and the files ALEX uploaded for it. ALEX's messages link here.
 */
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { user, actor } = await requireActor();
  const db = getDb();
  const now = requestNow();
  const d = await orderDetail(db, actor, id, now);
  if (!d) notFound();
  // Placed before the operations window (owner's rule): no order data, no actions.
  if (d.tooOld)
    return (
      <>
        <PageHeader title="Order" />
        <Card>
          <div role="status" className="text-sm text-ink">
            <p>{tooOldMessage()}</p>
            <p className="mt-2 text-ink-3">Dispatch only shows orders from the {opsWindowText()}.</p>
            <p className="mt-3">
              <Link href="/" className={link}>
                Back to the board
              </Link>
            </p>
          </div>
        </Card>
      </>
    );
  const o = d.order;
  const canSend = can(user.role, "openclaw.send");
  const canView = can(user.role, "openclaw.view");
  const canTrack = can(user.role, "tracking.update");
  const [summary, tracking, documents] = await Promise.all([
    orderSummary(db, actor, id, now),
    canTrack ? listTrackingUpdates(db, actor, id, now) : Promise.resolve(null),
    canView ? listOrderDocuments(db, actor, id) : Promise.resolve([]),
  ]);
  const iso = (x: Date | null) => (x ? x.toISOString() : null);
  const awbCard: UpdateAwbData | null = tracking && {
    orderId: o.id,
    orderNumber: o.orderNumber,
    storeId: o.storeId,
    now: now.toISOString(),
    mode: tracking.mode,
    gate: tracking.gate,
    defaultCarrier: tracking.defaultCarrier,
    accounts: tracking.accounts,
    onShopify: tracking.onShopify,
    history: tracking.history.map((h) => ({
      id: h.id,
      at: h.at.toISOString(),
      by: h.by,
      carrier: h.carrier,
      carrierAccountId: h.carrierAccountId,
      awb: h.awb,
      status: h.status,
      result: h.result,
      customerNotified: h.customerNotified,
      attempts: h.attempts,
      lockedUntil: iso(h.lockedUntil),
      reason: h.reason,
      code: h.code,
      pushedAt: iso(h.pushedAt),
      pushedBy: h.pushedBy,
      canRetry: h.canRetry,
      retryAfter: iso(h.retryAfter),
    })),
  };
  const board = summary?.board ?? null;
  const masters = d.parcels.filter((p) => !p.pieceId);
  // What each AWB holds (active allocations on the parcel or its pieces), SKU × qty, and who said so.
  // The KSA AWB check link only for AWBs that list shows, and only for users who may confirm.
  const inCheckQueue = can(user.role, "awb.contents") ? await awbsInCheckQueue(db, actor, masters.map((p) => p.id), { now }) : new Set<string>();
  const skuOfObligation = new Map(d.obligations.map(({ ob }) => [ob.id, ob.componentSku]));
  const byOfEvidence = new Map(d.evidence.map((x) => [x.e.id, x.by]));

  return (
    <OpenClawProvider canSend={canSend} filters={{ store: "all" }}>
      <PageHeader
        title={`${o.storeId.toUpperCase()} ${o.orderNumber}`}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <StoreTag storeId={o.storeId} />
            {board && (
              <Badge tone={KANBAN_META[board.stage].tone} title={stageHelpFor(board.stage, KANBAN_META[board.stage].help, canView)}>
                Board: {stageLabelFor(board.stage, KANBAN_META[board.stage].label, canView)}
              </Badge>
            )}
            {board?.stuck && <Badge tone={board.stuckTone === "amber" ? "amber" : "red"}>Stuck · {stuckReasonFor(board.stuckReason, canView)}</Badge>}
            <span>
              Ship to {o.shippingCountry ?? "?"} · placed <Time d={o.sourceCreatedAt} />
            </span>
            {o.test && <Badge tone="amber">Shopify test order — not on the board</Badge>}
            {o.importedVia === "csv_import" && <Badge tone="amber">Imported from an Orders CSV (fewer details)</Badge>}
          </span>
        }
        actions={
          <Link href="/" className={btn.secondary}>
            ← Board
          </Link>
        }
      />

      {summary && <OrderSummaryPanel s={summary} now={now} canSend={canSend} canView={canView} canTrack={canTrack} />}
      {awbCard && <UpdateAwbCard data={awbCard} />}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Order lines">
          <ul className="-my-1.5 divide-y divide-line-2 text-sm">
            {d.lines.map((l) => (
              <li key={l.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                <span className="min-w-0">
                  <span className="font-mono text-xs font-semibold text-ink">{l.sku ?? "no SKU"}</span> <span className="text-muted">{l.title}</span>
                </span>
                <span className="tabular text-xs text-muted">
                  qty {l.currentQuantity}
                  {l.currentQuantity !== l.quantity ? ` (ordered ${l.quantity})` : ""} · fulfilled in Shopify {l.shopifyFulfilledQuantity}
                  {l.refundedQuantity ? ` · refunded ${l.refundedQuantity}` : ""}
                </span>
              </li>
            ))}
          </ul>
          {d.obligations.some((x) => x.ob.isBundleComponent) && (
            <>
              <h3 className={H3}>Parts still owed</h3>
              <ul className="mt-1 divide-y divide-line-2 text-sm">
                {d.obligations.map(({ ob }) => (
                  <li key={ob.id} className="flex flex-wrap justify-between gap-2 py-1.5">
                    <span className="font-mono text-xs font-semibold text-ink">{ob.componentSku}</span>
                    <span className="tabular text-xs text-muted">
                      ordered {ob.orderedQty} · handed over {ob.handedOverQty} · <strong className="text-ink">owed {ob.stillOwedQty}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3 className={H3}>Shopify fulfilments</h3>
          {d.fulfillments.length === 0 ? (
            <p className="mt-1 text-sm text-muted">None</p>
          ) : (
            <ul className="mt-1 space-y-1 text-sm">
              {d.fulfillments.map((f) => (
                <li key={f.id}>
                  <Time d={f.createdAtSource} /> · {f.trackingCompany ?? "no carrier"} <span className="font-mono text-xs text-ink-3">{f.trackingNumbers.join(", ") || "no tracking"}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Parcels and tracking">
          {masters.length === 0 ? (
            <p className="text-sm text-muted">No AWB on this order yet.</p>
          ) : (
            <ul className="space-y-3">
              {masters.map((p) => {
                const pieces = d.parcels.filter((x) => x.parentParcelId === p.id);
                const evs = d.events.filter((e) => e.parcelId === p.id || pieces.some((x) => x.id === e.parcelId));
                const tl = publicTrackingUrl({ carrier: p.carrier, storeId: o.storeId, awb: p.awb });
                return (
                  <li key={p.id} className="rounded-lg border border-line p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono text-sm font-semibold text-ink">{p.awb}</span>
                        {tl && <TrackLink link={tl} awb={p.awb} className="text-xs" />}
                      </span>
                      <span className="flex flex-wrap gap-1">
                        <Badge>
                          <span className="font-mono">{p.carrierAccountId}</span>
                        </Badge>
                        <Badge tone={p.deliveredAt ? "green" : p.handoverAt ? "teal" : "amber"}>{p.deliveredAt ? "Delivered" : p.handoverAt ? "Picked up" : "Waiting for pickup"}</Badge>
                        {p.exceptionOpen && <Badge tone="red">Carrier problem</Badge>}
                      </span>
                    </div>
                    <div className="mt-1.5 text-xs leading-relaxed text-muted">
                      AWB created <Time d={p.bookedAt} />
                      {p.handoverAt && (
                        <>
                          {" "}
                          · picked up <Time d={p.handoverAt} />
                        </>
                      )}
                      {pieces.length > 0 && (
                        <>
                          {" "}
                          · {pieces.length} piece(s): {pieces.map((x) => x.pieceId).join(", ")}
                        </>
                      )}
                    </div>
                    {(() => {
                      const c = awbContentsView({ parcel: p, pieceIds: pieces.map((x) => x.id), allocations: d.allocations, skuOfObligation, byOfEvidence, inCheckQueue });
                      if (c.kind === "none") return null;
                      if (c.kind === "missing")
                        return (
                          <p className="mt-2 text-xs text-muted">
                            Contents not recorded yet.
                            {c.checkLink && (
                              <>
                                {" "}
                                <Link href="/awb-check" className={link}>
                                  Check them in KSA AWB check
                                </Link>
                              </>
                            )}
                          </p>
                        );
                      return (
                        <div className="mt-2 text-xs">
                          <span className="text-muted">In this AWB: </span>
                          <span className="text-ink">
                            {c.lines.map(([sku, n], i) => (
                              <span key={sku}>
                                {i > 0 && ", "}
                                <span className="font-mono font-semibold">{sku}</span> <span className="tabular">× {n}</span>
                              </span>
                            ))}
                          </span>
                          {c.confirmedAt && (
                            <span className="text-muted">
                              {" "}
                              · confirmed{c.confirmedBy ? ` by ${c.confirmedBy}` : ""} on <Time d={c.confirmedAt} />
                            </span>
                          )}
                        </div>
                      );
                    })()}
                    <details className="mt-2">
                      <summary className={SUMMARY_LINK}>Scans ({evs.length})</summary>
                      {evs.length === 0 ? (
                        <p className="mt-2 text-xs text-muted">No scans yet.</p>
                      ) : (
                        <ol className="mt-2 space-y-2 border-l-2 border-line pl-3 text-xs">
                          {evs.map((e) => (
                            <li key={e.id}>
                              <Time d={e.occurredAt} /> · <span className="font-mono">{e.rawCode}</span> → {e.mappedStatus.replace(/_/g, " ")}{" "}
                              {e.mappingVerified ? <Badge tone="green">verified</Badge> : <Badge tone="amber">not verified</Badge>}
                              {/* Carrier text: data, shown as plain text. */}
                              {(e.rawDescription || e.location) && <div className="break-words text-muted">{[e.rawDescription, e.location].filter(Boolean).join(" · ")}</div>}
                            </li>
                          ))}
                        </ol>
                      )}
                    </details>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      {canView && (
        <Card title="Files from ALEX" className="mt-4">
          {documents.length === 0 ? (
            <p className="text-sm text-muted">No files yet. AWB labels and invoices ALEX uploads for this order appear here.</p>
          ) : (
            <ul className="-my-1.5 divide-y divide-line-2 text-sm">
              {documents.map((doc) => (
                <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <a href={doc.url} className={cx(link, "inline-flex min-w-0 items-center gap-1.5 break-all")} download>
                    <FileDown className="size-4 shrink-0" aria-hidden="true" />
                    {doc.filename}
                  </a>
                  <span className="text-xs text-muted">
                    {DOCUMENT_KIND_LABEL[doc.kind]} · {kb(doc.sizeBytes)} · <Time d={doc.createdAt} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </OpenClawProvider>
  );
}
