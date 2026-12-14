import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { listOpenClawRequests, openclawConfig, requestCode } from "@/services/openclaw";
import { isStaleOpenItem } from "@/services/board";
import { formatInZone } from "@/domain/time";
import { cancelOpenClawItemAction, retryOpenClawAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Empty, Forbidden, PageHeader, StoreTag, btn, cx, input, link } from "@/components/ui";
import { AlexPill, ItemStatusBadge, NotifyBadge, progressText } from "@/components/orders/alex-status";
import { Pagination } from "@/components/orders/orders-table";
import { requestOrdersText } from "@/components/orders/recent-requests";

export const metadata = { title: "Requests to ALEX" };
export const maxDuration = 60;

const PAGE_SIZE = 25;
const OPEN = new Set(["pending", "sent", "acknowledged"]);

export default async function OpenClawPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "openclaw.view")) return <Forbidden what="see requests to ALEX" />;
  const canSend = can(user.role, "openclaw.send");
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const db = getDb();
  const now = new Date();
  const { total, requests } = await listOpenClawRequests(db, actor, { page, pageSize: PAGE_SIZE });
  const cfg = openclawConfig();

  return (
    <>
      <PageHeader
        title="Requests to ALEX"
        subtitle="Every time someone pressed “Send to ALEX”: which orders went, whether ALEX received them, and what ALEX reported back."
        actions={<AlexPill mode={cfg.mode} reason={canSend ? cfg.reason : undefined} />}
      />
      <p className="mb-4 max-w-3xl text-sm text-muted">
        ALEX (OpenClaw) creates AWBs with its own tools. This app only records the request and tells ALEX about it. An order counts as done when its AWB shows up in Shopify or SMSA tracking, not only when ALEX says so.
      </p>
      {requests.length === 0 ? (
        <Empty>No orders have been sent to ALEX yet.</Empty>
      ) : (
        <ul className="space-y-2.5">
          {requests.map((r) => {
            const items = r.items.map((i) => ({ ...i, status: isStaleOpenItem(i, now) ? ("expired" as const) : i.status }));
            const retry = canSend && r.notifyStatus === "failed";
            return (
              <li key={r.id} className="min-w-0 rounded-xl border border-line bg-surface">
                <details>
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 [&::-webkit-details-marker]:hidden">
                    <span className="font-mono text-[13px] font-semibold text-ink">{requestCode(r.id)}</span>
                    <span className="tabular text-xs text-muted">{formatInZone(r.createdAt)}</span>
                    <span className="min-w-0 text-sm text-ink-3">
                      {r.requestedByName} · {requestOrdersText(r, user.storeIds)}
                    </span>
                    <span className="flex flex-wrap items-center gap-2 sm:ml-auto">
                      <NotifyBadge status={r.notifyStatus} />
                      <span className="tabular text-xs text-muted">{progressText(items)}</span>
                      <span className="text-xs font-medium text-link">Details</span>
                    </span>
                  </summary>
                  <div className="space-y-3 border-t border-line-2 px-4 py-3">
                    {(r.notifyError || r.notifyHttpStatus || r.openclawRunId) && (
                      <p className="text-xs text-muted">
                        {r.notifyError && <span className="text-[#a1231f]">{r.notifyError}</span>}
                        {r.notifyHttpStatus != null && <span> · answer code {r.notifyHttpStatus}</span>}
                        {r.openclawRunId && (
                          <span>
                            {" "}
                            · ALEX run <span className="font-mono text-[11px]">{r.openclawRunId}</span>
                          </span>
                        )}
                        {r.notifyAttempts > 0 && <span> · {r.notifyAttempts} attempt{r.notifyAttempts === 1 ? "" : "s"}</span>}
                      </p>
                    )}
                    {r.note && (
                      <p className="text-xs text-muted">
                        Note for ALEX: <span className="text-ink-3">“{r.note}”</span>
                      </p>
                    )}
                    {retry && (
                      <ActionForm action={retryOpenClawAction} submit="Retry sending" submitClassName={btn.secondary}>
                        <input type="hidden" name="requestId" value={r.id} />
                      </ActionForm>
                    )}
                    <ul className="divide-y divide-line-2 rounded-lg border border-line text-sm">
                      {items.map((i) => (
                        <li key={i.id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start">
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <StoreTag storeId={i.storeId} long />
                              <Link href={`/orders/${i.orderId}`} className={cx(link, "font-mono font-semibold")}>
                                {i.orderNumber}
                              </Link>
                              <ItemStatusBadge status={i.status} />
                              {i.resultAwb && <span className="font-mono text-xs text-ink-3">AWB {i.resultAwb}</span>}
                            </div>
                            <div className="text-xs text-muted">Needs: {i.pendingSummary}</div>
                            {i.resultNote && (
                              <div className="break-words text-xs text-muted">
                                {i.resultSource === "openclaw" ? "ALEX says: " : ""}“{i.resultNote}”{i.resultAt && <span className="text-subtle"> · {formatInZone(i.resultAt)}</span>}
                              </div>
                            )}
                          </div>
                          {canSend && OPEN.has(i.status) && (
                            <details className="shrink-0">
                              <summary className={cx(btn.small, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>Cancel…</summary>
                              <ActionForm action={cancelOpenClawItemAction} submit="Cancel this order for ALEX" submitClassName={btn.danger} className="mt-2 w-full max-w-xs space-y-1 sm:w-72">
                                <input type="hidden" name="itemId" value={i.id} />
                                <label htmlFor={`why-${i.id}`} className="block text-xs font-medium text-muted">
                                  Why? (required)
                                </label>
                                <input id={`why-${i.id}`} name="reason" required maxLength={200} className={input} placeholder="e.g. Booked by hand in SMSA" />
                              </ActionForm>
                            </details>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      )}
      {total > PAGE_SIZE && <Pagination total={total} page={page} pageSize={PAGE_SIZE} hrefFor={(n) => `/openclaw?page=${n}`} noun="requests" />}
    </>
  );
}
