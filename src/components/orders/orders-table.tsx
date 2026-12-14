import Link from "next/link";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import type { BoardRow } from "@/services/board";
import { ageWords } from "@/domain/order-stage";
import { Help } from "@/components/help";
import { Badge, Empty, StoreTag, btn, cx, link, tbl } from "@/components/ui";
import { OpenClawBadge } from "./openclaw-badge";
import { SelectAllBox, SelectOrderBox, SendOneButton } from "./send-to-openclaw";
import { StageBadge } from "./stage-badge";
import { TrackingCell } from "./tracking-cell";
import { TrackLink, WhatToDo } from "./what-to-do";

/** "12 Dec 14:05" in UAE time. */
export function orderDate(d: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.hour}:${p.minute}`;
}

/** Why an order is on the Needs action list. */
export function actionChip(r: BoardRow) {
  if (r.late) return <Badge tone="red">Late</Badge>;
  if (r.stage === "problem") return <Badge tone="red">Problem</Badge>;
  return <Badge tone="amber">Not processed</Badge>;
}

export function skipWhy(r: BoardRow): string {
  if (r.stage === "new") return "ALEX already has it";
  return "only New orders can be sent to ALEX";
}

function Reason({ r }: { r: BoardRow }) {
  if (!r.reason && !r.partialNote && !r.readyNote) return null;
  return (
    <div className="mt-1 text-xs leading-snug text-muted">
      {r.reason}
      {r.partialNote && <span className="text-ink-3">{r.reason ? " · " : ""}{r.partialNote}</span>}
      {r.readyNote && <div className="text-ink-3">{r.readyNote}</div>}
    </div>
  );
}

/** Stages where the parcel is with the carrier: the useful button is the tracking page. */
const TRACKABLE = new Set(["awb_created", "on_the_way", "out_for_delivery", "problem"]);

/** Late text without the leading "Late – " (the badge or chip already says Late). */
export const lateDetail = (t: string | null) => {
  const s = (t ?? "").replace(/^Late – /, "");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

function AgeCell({ r, now, chip }: { r: BoardRow; now: Date; chip: boolean }) {
  return (
    <div className="text-xs">
      <div className="tabular whitespace-nowrap text-ink-3">{ageWords(now.getTime() - r.orderedAt.getTime())}</div>
      {r.late && (
        <div className="mt-1">
          {chip && (
            <Badge tone="red" title={r.lateText ?? "Late"}>
              Late
            </Badge>
          )}
          {r.lateText && (
            <div className="mt-1 max-w-[11rem] leading-snug text-[#a1231f]">
              <span className="sr-only">Late: </span>
              {lateDetail(r.lateText)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Stages where an order can still get its first AWB ("Add AWB" for people who update AWBs). */
const NEEDS_AWB = new Set(["new", "waiting", "problem"]);

/**
 * One button per order that fits the case: Send to ALEX, Track on GeoHaul/SMSA, Add AWB (opens
 * the order's "AWB & Shopify tracking" card), or Open order. The page passes the permissions.
 */
export function ActionCell({ r, canSend, canTrack = false, wide = false }: { r: BoardRow; canSend: boolean; canTrack?: boolean; wide?: boolean }) {
  if (canSend && r.canSendToOpenClaw) return <SendOneButton orderId={r.orderId} orderNumber={r.orderNumber} storeId={r.storeId} full={wide} />;
  if (r.tracking.link && r.tracking.awb && TRACKABLE.has(r.stage)) return <TrackLink link={r.tracking.link} awb={r.tracking.awb} variant={wide ? "wide" : "button"} className={wide ? "w-full sm:w-auto" : undefined} />;
  if (canTrack && !r.tracking.awb && NEEDS_AWB.has(r.stage)) {
    return (
      <Link href={`/orders/${r.orderId}#update-awb`} className={cx(wide ? btn.primary : btn.small, "whitespace-nowrap", wide && "w-full sm:w-auto")} aria-label={`Add AWB for ${r.storeId.toUpperCase()} ${r.orderNumber}`}>
        <Plus className={wide ? "size-4" : "size-3.5"} aria-hidden="true" strokeWidth={2} />
        Add AWB
      </Link>
    );
  }
  return (
    <Link href={`/orders/${r.orderId}`} className={cx(wide ? btn.secondary : btn.small, "whitespace-nowrap", wide && "w-full sm:w-auto")} aria-label={`Open ${r.storeId.toUpperCase()} ${r.orderNumber}`}>
      Open order
    </Link>
  );
}

export function Pagination({ total, page, pageSize, hrefFor, noun = "orders" }: { total: number; page: number; pageSize: number; hrefFor: (page: number) => string; noun?: string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2 px-1 pt-3 text-sm">
      <span className="tabular text-muted">
        Page {page} of {pages} · {total} {noun}
      </span>
      <span className="flex gap-2">
        {page > 1 ? (
          <Link href={hrefFor(page - 1)} className={btn.secondary} rel="prev">
            <ChevronLeft className="size-4" aria-hidden="true" /> Previous
          </Link>
        ) : (
          <span aria-disabled="true" className={cx(btn.secondary, "pointer-events-none opacity-40")}>
            <ChevronLeft className="size-4" aria-hidden="true" /> Previous
          </span>
        )}
        {page < pages ? (
          <Link href={hrefFor(page + 1)} className={btn.secondary} rel="next">
            Next <ChevronRight className="size-4" aria-hidden="true" />
          </Link>
        ) : (
          <span aria-disabled="true" className={cx(btn.secondary, "pointer-events-none opacity-40")}>
            Next <ChevronRight className="size-4" aria-hidden="true" />
          </span>
        )}
      </span>
    </nav>
  );
}

/**
 * The orders list: a table on wide screens, cards on phones/tablets. Same content in both.
 * Checkboxes and "Send to ALEX" render only for users who may send (client islands read the
 * permission from the provider; the server re-checks on send). ALEX badges only with
 * `canView` (the server already drops them for Logistics); "Add AWB" only with `canTrack`.
 */
export function OrdersTable({
  rows,
  now,
  canSend,
  canView = false,
  canTrack = false,
  variant = "all",
  empty,
  caption,
}: {
  rows: BoardRow[];
  now: Date;
  canSend: boolean;
  canView?: boolean;
  canTrack?: boolean;
  variant?: "all" | "needs";
  empty: string;
  caption: string;
}) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  const eligible = rows.filter((r) => r.canSendToOpenClaw).map((r) => r.orderId);
  const label = (r: BoardRow) => `${r.storeId.toUpperCase()} ${r.orderNumber}`;
  return (
    <>
      <div className={cx(tbl.wrap, "hidden lg:block")}>
        <table className={tbl.table}>
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {canSend && (
                <th scope="col" className={cx(tbl.th, "w-9 pr-0")}>
                  <SelectAllBox orderIds={eligible} />
                </th>
              )}
              <th scope="col" className={tbl.th}>Order</th>
              <th scope="col" className={tbl.th}>Date</th>
              <th scope="col" className={tbl.th}>Items</th>
              <th scope="col" className={tbl.th}>
                <span className="inline-flex items-center gap-1">
                  Stage <Help k="stage" />
                </span>
              </th>
              <th scope="col" className={tbl.th}>
                <span className="inline-flex items-center gap-1">
                  Tracking <Help k="tracking" />
                </span>
              </th>
              <th scope="col" className={tbl.th}>
                <span className="inline-flex items-center gap-1">
                  Age <Help k="late" align="right" />
                </span>
              </th>
              <th scope="col" className={tbl.th}>
                <span className="sr-only">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.orderId} className={cx("hover:bg-pane", r.late && "bg-[#fffafa]")}>
                {canSend && (
                  <td className={cx(tbl.td, "pr-0")}>
                    {r.canSendToOpenClaw ? <SelectOrderBox orderId={r.orderId} labelText={label(r)} /> : <span className="sr-only">{`${label(r)}: ${skipWhy(r)}`}</span>}
                  </td>
                )}
                <td className={tbl.td}>
                  <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono text-[14px] font-semibold")}>
                    {r.orderNumber}
                  </Link>
                  <div className="mt-1">
                    <StoreTag storeId={r.storeId} long />
                  </div>
                </td>
                <td className={cx(tbl.td, "tabular whitespace-nowrap text-xs text-ink-3")}>{orderDate(r.orderedAt)}</td>
                <td className={cx(tbl.td, "max-w-[13rem] text-xs text-ink-3")}>
                  <span className="line-clamp-2" title={r.items}>
                    {r.items || "—"}
                  </span>
                </td>
                <td className={cx(tbl.td, "min-w-[12rem] max-w-[17rem]")}>
                  <div className="flex flex-wrap items-center gap-1">
                    {variant === "needs" && actionChip(r)}
                    <StageBadge stage={r.stage} />
                  </div>
                  <Reason r={r} />
                  <WhatToDo r={r} canSend={canSend} canTrack={canTrack} className="mt-1" />
                  {canView && r.openclaw && (
                    <div className="mt-1.5">
                      <OpenClawBadge item={r.openclaw} now={now} />
                    </div>
                  )}
                </td>
                <td className={tbl.td}>
                  <TrackingCell t={r.tracking} now={now} />
                </td>
                <td className={tbl.td}>
                  <AgeCell r={r} now={now} chip={variant !== "needs"} />
                </td>
                <td className={cx(tbl.td, "text-right")}>
                  <ActionCell r={r} canSend={canSend} canTrack={canTrack} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="space-y-2.5 lg:hidden" aria-label={caption}>
        {rows.map((r) => (
          <li key={r.orderId} className={cx("min-w-0 rounded-xl border bg-surface p-4", r.late ? "border-red-200" : "border-line")}>
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {canSend && r.canSendToOpenClaw && <SelectOrderBox orderId={r.orderId} labelText={label(r)} />}
                <Link href={`/orders/${r.orderId}`} className={cx(link, "font-mono text-[15px] font-semibold")}>
                  {r.orderNumber}
                </Link>
                <StoreTag storeId={r.storeId} long />
              </div>
              <span className="tabular shrink-0 text-xs text-muted">{orderDate(r.orderedAt)}</span>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              {variant === "needs" && actionChip(r)}
              <StageBadge stage={r.stage} long />
            </div>
            <Reason r={r} />
            {r.late && r.lateText && <div className="mt-1 text-xs font-medium text-[#a1231f]">{r.lateText}</div>}
            <WhatToDo r={r} canSend={canSend} canTrack={canTrack} className="mt-1.5" />
            {canView && r.openclaw && (
              <div className="mt-2">
                <OpenClawBadge item={r.openclaw} now={now} />
              </div>
            )}
            <dl className="mt-3 grid grid-cols-1 gap-2 border-t border-line-2 pt-3 text-xs sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-subtle">Items</dt>
                <dd className="mt-0.5 break-words text-ink-3">{r.items || "—"}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-subtle">Tracking</dt>
                <dd className="mt-0.5">
                  <TrackingCell t={r.tracking} now={now} compact />
                </dd>
              </div>
            </dl>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <span className="tabular text-xs text-muted">
                Ordered {ageWords(now.getTime() - r.orderedAt.getTime())} ago
                {r.late && (
                  <>
                    {" "}
                    · <span className="font-semibold text-[#a1231f]">Late</span>
                  </>
                )}
              </span>
              <ActionCell r={r} canSend={canSend} canTrack={canTrack} />
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}
