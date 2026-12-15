"use client";
/**
 * Admin-only "Live credentials" panel on Settings: runs read-only checks with the server's
 * saved Shopify/SMSA credentials (even while the app shows demo data) and shows a pass/fail
 * row per source. The server action returns only sanitized results — never secrets.
 */
import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import type { LiveCheckReport, LiveCheckResult } from "@/services/credential-check";
import { Badge, btn, cx } from "./ui";

type Result = { ok: boolean; message?: string; report?: LiveCheckReport } | null;
/** Panel state: the action's latest answer plus the last report, kept when a run returns none (e.g. throttled). */
type PanelState = (NonNullable<Result> & { stale?: boolean }) | null;

function Submit() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className={btn.primary}>
      {pending ? "Checking… (up to 20 s)" : "Check live credentials"}
    </button>
  );
}

function verdict(r: LiveCheckResult) {
  if (!r.configured) return <Badge tone="neutral">Not configured</Badge>;
  if (!r.ok) return <Badge tone="red">Fail</Badge>;
  if (r.status === "coverage_incomplete") return <Badge tone="amber">Pass · limited</Badge>;
  return <Badge tone="green">Pass</Badge>;
}

function Scopes({ s }: { s: NonNullable<LiveCheckResult["shopify"]> }) {
  const missing = [...s.missingRequired.map((x) => ({ x, required: true })), ...s.missingRecommended.map((x) => ({ x, required: false }))];
  if (!s.scopesGranted.length && !missing.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-muted">Scopes:</span>
      {s.scopesGranted.map((x) => (
        <span key={x} className="rounded-full bg-chip px-2 py-0.5 font-mono text-[11.5px] text-ink-3">{x}</span>
      ))}
      {missing.map(({ x, required }) => (
        <Badge key={x} tone={required ? "red" : "amber"} title={required ? "Required scope missing" : "Recommended scope missing"}>
          missing {x}{required ? " (required)" : " (recommended)"}
        </Badge>
      ))}
      {s.scopesGranted.length > 0 && (
        <Badge tone={s.scopesGranted.includes("write_merchant_managed_fulfillment_orders") ? "green" : "amber"} title="Needed for Update AWB → Shopify tracking">
          Tracking updates: {s.scopesGranted.includes("write_merchant_managed_fulfillment_orders") ? "allowed" : "missing"}
        </Badge>
      )}
    </div>
  );
}

export function LiveCredentialsPanel({ action, unavailable }: { action: (prev: Result, fd: FormData) => Promise<Result>; unavailable?: string }) {
  const [state, formAction] = useActionState<PanelState, FormData>(async (prev, fd) => {
    const next = await action(prev, fd);
    // A refused run (throttle, demo gate) carries no report: keep the results being read.
    if (next && !next.report && prev?.report) return { ...next, report: prev.report, stale: true };
    return next;
  }, null);
  const report = state?.report;
  return (
    <div>
      <p className="px-5 pt-4 text-sm text-muted">
        Makes read-only calls with the server’s saved credentials, even while the app shows demo data, and changes nothing in Shopify or SMSA.
      </p>
      {unavailable ? (
        <p role="note" className="mx-5 my-4 rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]">{unavailable}</p>
      ) : (
        <form action={formAction} className="flex flex-wrap items-center gap-3 px-5 py-4">
          <Submit />
          <p role="status" aria-live="polite" className={cx("text-xs", state?.ok ? "text-[#17663a]" : "text-[#a1231f]")}>
            {state?.message}
            {report && <span className="ml-1 text-muted">· {state?.stale ? "showing results from" : "checked"} {new Date(report.checkedAt).toLocaleTimeString()}</span>}
          </p>
        </form>
      )}
      {report && (
        <ul className="divide-y divide-line-2 border-t border-line-2" aria-label="Live credential results">
          {report.results.map((r) => (
            <li key={r.source} className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-start sm:gap-4">
              <div className="flex shrink-0 items-center gap-2 sm:w-56">
                {verdict(r)}
                <div className="min-w-0">
                  <div className="text-sm font-medium text-ink">{r.label}</div>
                  {r.target && <div className="break-all font-mono text-[11.5px] text-muted">{r.target}</div>}
                </div>
              </div>
              <div className="min-w-0 flex-1 text-sm">
                <p className={cx("break-words", r.configured && !r.ok ? "text-[#a1231f]" : "text-ink-3")}>{r.message}</p>
                {r.shopify && (
                  <>
                    {r.shopify.shopName && (
                      <p className="mt-1 text-xs text-muted">
                        <span className="font-medium text-ink-3">{r.shopify.shopName}</span>
                        {r.shopify.domain && <> · <span className="font-mono">{r.shopify.domain}</span></>}
                        {r.shopify.currency && <> · {r.shopify.currency}</>}
                        {r.shopify.timezone && <> · {r.shopify.timezone}</>}
                        {" · "}{r.shopify.auth}
                      </p>
                    )}
                    <Scopes s={r.shopify} />
                  </>
                )}
                {r.smsa && r.ok && (
                  <p className="mt-1 text-xs text-muted">
                    <span className="tabular">{r.smsa.statusCodes}</span> status code(s) · endpoint {r.smsa.endpointVerified ? "marked verified" : "not marked verified"}
                  </p>
                )}
                {r.error && <p className="mt-1 font-mono text-[11.5px] text-muted">code: {r.error}</p>}
              </div>
              <div className="tabular shrink-0 text-xs text-muted sm:text-right">{(r.durationMs / 1000).toFixed(1)} s</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
