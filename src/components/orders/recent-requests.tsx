import type { OpenClawRequestWithItems } from "@/services/openclaw";
import { requestCode } from "@/services/openclaw";
import { formatInZone } from "@/domain/time";
import { NotifyBadge, progressText } from "./alex-status";

/**
 * "2 orders · ME + KSA", or for a viewer who sees only some stores:
 * "1 ME order (this request also had 1 KSA order)". Counts match the progress line, which
 * only counts the viewer's own orders.
 */
export function requestOrdersText(r: Pick<OpenClawRequestWithItems, "itemCount" | "storeIds" | "items">, viewerStores: string[]): string {
  const mine = r.items.length;
  const stores = [...new Set(r.items.map((i) => i.storeId))].sort();
  const storeWords = stores.map((s) => s.toUpperCase()).join(" + ");
  const others = Math.max(0, r.itemCount - mine);
  const foreign = [...new Set(r.storeIds)].filter((s) => !viewerStores.includes(s)).map((s) => s.toUpperCase()).join(" + ");
  const n = (k: number, prefix = "") => `${k} ${prefix}order${k === 1 ? "" : "s"}`;
  if (others > 0) return `${n(mine, storeWords ? `${storeWords} ` : "")} (this request also had ${n(others, foreign ? `${foreign} ` : "other ")})`;
  return `${n(mine)}${storeWords ? ` · ${storeWords}` : ""}`;
}

/** Last few "Send to ALEX" requests (home page card). */
export function RecentRequests({ requests, storeIds }: { requests: OpenClawRequestWithItems[]; storeIds: string[] }) {
  if (!requests.length) return <p className="px-5 py-6 text-center text-sm text-muted">No orders have been sent to ALEX yet.</p>;
  return (
    <ul className="divide-y divide-line-2 text-sm">
      {requests.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5">
          <span className="font-mono text-xs font-semibold text-ink">{requestCode(r.id)}</span>
          <span className="tabular text-xs text-muted">{formatInZone(r.createdAt)}</span>
          <span className="min-w-0 text-ink-3">
            {r.requestedByName} sent {requestOrdersText(r, storeIds)}
          </span>
          <span className="flex flex-wrap items-center gap-2 sm:ml-auto">
            <NotifyBadge status={r.notifyStatus} />
            <span className="tabular text-xs text-muted">{progressText(r.items)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
