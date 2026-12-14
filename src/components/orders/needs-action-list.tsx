import Link from "next/link";
import type { BoardRow } from "@/services/board";
import { ageWords } from "@/domain/order-stage";
import { StoreTag, cx, link } from "@/components/ui";
import { ActionCell, actionChip, lateDetail } from "./orders-table";
import { OpenClawBadge } from "./openclaw-badge";
import { StageBadge } from "./stage-badge";
import { WhatToDo } from "./what-to-do";

/**
 * "Do this now" rows for the home page (late first, then problems, then new; oldest first).
 * Each row: order, store, the reason in plain words, how long it has waited, what to do next
 * (who + action), and ONE button that fits the case.
 */
export function NeedsActionList({ rows, now, canSend, canView = false, canTrack = false }: { rows: BoardRow[]; now: Date; canSend: boolean; canView?: boolean; canTrack?: boolean }) {
  if (!rows.length) return <p className="px-5 py-6 text-center text-sm text-muted">Nothing to do right now 🎉</p>;
  return (
    <ul className="divide-y divide-line-2">
      {rows.map((r) => (
        <li key={r.orderId} className="flex flex-col gap-2.5 px-5 py-3.5 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <StoreTag storeId={r.storeId} long />
              <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono font-semibold")}>
                {r.orderNumber}
              </Link>
              {actionChip(r)}
              <StageBadge stage={r.stage} />
            </div>
            <div className={cx("text-xs leading-snug", r.late ? "font-medium text-[#a1231f]" : "text-ink-3")}>
              {r.late && r.lateText ? lateDetail(r.lateText) : r.reason}
              <span className="font-normal text-subtle"> · ordered {ageWords(now.getTime() - r.orderedAt.getTime())} ago</span>
            </div>
            {r.late && r.reason && r.lateText && <div className="text-xs leading-snug text-muted">{r.reason}</div>}
            {r.readyNote && <div className="text-xs leading-snug text-muted">{r.readyNote}</div>}
            <WhatToDo r={r} canSend={canSend} canTrack={canTrack} />
            {canView && r.openclaw && (
              <div>
                <OpenClawBadge item={r.openclaw} now={now} />
              </div>
            )}
          </div>
          <div className="shrink-0">
            <ActionCell r={r} canSend={canSend} canTrack={canTrack} wide />
          </div>
        </li>
      ))}
    </ul>
  );
}
