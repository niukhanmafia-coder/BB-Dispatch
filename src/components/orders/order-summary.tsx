import { Check } from "lucide-react";
import type { OrderSummary } from "@/services/board";
import { formatInZone } from "@/domain/time";
import { Card, cx } from "@/components/ui";
import { Help } from "@/components/help";
import { OpenClawBadge } from "./openclaw-badge";
import { LastSendResult, SendOneButton } from "./send-to-openclaw";
import { StageBadge } from "./stage-badge";
import { TrackingCell } from "./tracking-cell";
import { WhatToDo, whatToDo } from "./what-to-do";

/**
 * Plain summary at the top of the order page: stage, tracking, a simple timeline and ALEX.
 * The ALEX block renders only with `canView` (openclaw.view); Logistics never sees it.
 */
export function OrderSummaryPanel({ s, now, canSend, canView, canTrack = false }: { s: OrderSummary; now: Date; canSend: boolean; canView: boolean; canTrack?: boolean }) {
  const r = s.row;
  return (
    <Card title="Where is this order?" className="mb-6">
      <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <div>
            <StageBadge stage={r.stage} long />
            {(r.reason || r.partialNote) && (
              <p className="mt-2 text-sm text-ink-3">
                {r.reason}
                {r.partialNote && <span className="text-muted">{r.reason ? " · " : ""}{r.partialNote}</span>}
              </p>
            )}
            {r.readyNote && <p className="mt-1 text-sm text-ink-3">{r.readyNote}</p>}
            {r.late && r.lateText && <p className="mt-1 text-sm font-medium text-[#a1231f]">{r.lateText}</p>}
            <div className="mt-2.5 rounded-lg border border-line-2 bg-pane px-3 py-2">
              <h3 className="text-xs font-medium text-muted">What to do</h3>
              {whatToDo(r, canSend, canTrack) ? <WhatToDo r={r} canSend={canSend} canTrack={canTrack} className="mt-1 text-sm" /> : <p className="mt-1 text-sm text-ink-3">Nothing to do right now.</p>}
            </div>
          </div>
          <div>
            <h3 className="mb-1 flex items-center gap-1 text-xs font-medium text-muted">
              Tracking <Help k="tracking" />
            </h3>
            <TrackingCell t={r.tracking} now={now} compact />
          </div>
          <div>
            <h3 className="mb-1 text-xs font-medium text-muted">Items</h3>
            <p className="text-sm text-ink-3">{r.items || "—"}</p>
          </div>
          {canView && (
          <div className="space-y-2 border-t border-line-2 pt-4">
            <h3 className="flex items-center gap-1 text-xs font-medium text-muted">
              ALEX (OpenClaw) <Help k="openclaw" />
            </h3>
            {s.openclawItems.length === 0 ? (
              <p className="text-sm text-muted">{r.stage === "new" ? (canSend ? "Not sent to ALEX yet." : "Not sent to ALEX yet. Ask the Operations Specialist to send it.") : "Not sent to ALEX."}</p>
            ) : (
              <ul className="space-y-1.5">
                {s.openclawItems.map((i) => (
                  <li key={i.itemId} className="flex flex-col gap-0.5">
                    <OpenClawBadge item={i} now={now} />
                    {i.resultNote && i.status !== "failed" && <span className="break-words text-xs text-muted">“{i.resultNote}”</span>}
                  </li>
                ))}
              </ul>
            )}
            {canSend && r.canSendToOpenClaw && (
              <div className="flex flex-col items-start gap-1 pt-1">
                <SendOneButton orderId={r.orderId} orderNumber={r.orderNumber} storeId={r.storeId} wide />
                <span className="text-xs text-muted">Asks ALEX to create the AWB and process this order.</span>
              </div>
            )}
            <LastSendResult />
          </div>
          )}
        </div>

        <div className="min-w-0">
          <h3 className="mb-3 text-xs font-medium text-muted">Steps</h3>
          <ol className="relative space-y-0">
            {s.timeline.map((t, idx) => {
              const last = idx === s.timeline.length - 1;
              return (
                <li key={t.key} className="relative flex gap-3 pb-5 last:pb-0">
                  {!last && <span aria-hidden="true" className={cx("absolute left-[11px] top-6 h-[calc(100%-1.25rem)] w-px", t.done ? "bg-emerald-300" : "bg-line")} />}
                  <span aria-hidden="true" className={cx("relative z-10 inline-flex size-6 shrink-0 items-center justify-center rounded-full border", t.done ? "border-emerald-600 bg-emerald-600 text-white" : "border-line bg-surface text-subtle")}>
                    {t.done ? <Check className="size-3.5" strokeWidth={2.5} /> : <span className="size-1.5 rounded-full bg-zinc-300" />}
                  </span>
                  <div className="min-w-0 pt-0.5">
                    <div className={cx("text-sm font-medium", t.done ? "text-ink" : "text-subtle")}>
                      {t.label}
                      <span className="sr-only">{t.done ? " – done" : " – not yet"}</span>
                    </div>
                    <div className="tabular text-xs text-muted">{t.at ? formatInZone(t.at) : t.done ? "time not known" : "not yet"}</div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </Card>
  );
}
