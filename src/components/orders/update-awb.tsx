"use client";
/**
 * "AWB & Shopify tracking" card on the order page (docs/ROLES_AND_TRACKING.md §B, §I).
 *
 * Logistics, the Operations Specialist and the Admin / Owner record an AWB that already exists
 * (the app never books one at the carrier). The app saves it on the order and, when the live
 * gate is open, puts it on the Shopify order as tracking; Shopify emails the customer.
 *
 * Nothing is sent from the browser. "Review" asks the server for a preview (one fresh Shopify
 * read when live, nothing written), the dialog explains in plain words what will happen, and
 * only the confirm button posts to the server action, which re-checks permission and store,
 * re-reads Shopify and refuses if anything changed since the preview. Shopify and carrier text
 * is shown as plain text (React escapes it).
 */
import { useActionState, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { PackageCheck, RotateCcw, Send, X } from "lucide-react";
import { previewTrackingUpdateAction, pushTrackingUpdateAction, retryTrackingUpdateAction, type TrackingActionResult } from "@/app/actions";
import { AWB_MESSAGE, AWB_RE, normalizeAwb, type TrackingCarrier } from "@/domain/tracking-plan";
import type { TrackingPreview } from "@/services/tracking";
import { Badge, btn, cx, input, label, type Tone } from "@/components/ui";

export type TrackingMode = "live" | "off" | "demo";
export type TrackingStatus = "saved" | "sending" | "sent" | "failed" | "needs_check" | "blocked" | "superseded";

/** The card's data, serialised by the order page (dates as ISO strings). */
export interface UpdateAwbData {
  orderId: string;
  orderNumber: string;
  storeId: string;
  /** Server time of the page render (ISO), for the Retry wait. */
  now: string;
  mode: TrackingMode;
  gate: { code: string; message: string } | null;
  defaultCarrier: TrackingCarrier;
  accounts: { carrier: TrackingCarrier; id: string; label: string }[];
  onShopify: { shopifyFulfillmentId: string; status: string | null; company: string | null; numbers: string[]; links: { awb: string; url: string; label: string }[] }[];
  history: {
    id: string;
    at: string;
    by: string;
    carrier: TrackingCarrier;
    carrierAccountId: string;
    awb: string;
    status: TrackingStatus;
    result: "created" | "updated" | "created_updated" | "already_on_shopify" | null;
    customerNotified: boolean;
    attempts: number;
    lockedUntil: string | null;
    reason: string | null;
    code: string | null;
    pushedAt: string | null;
    pushedBy: string | null;
    canRetry: boolean;
    retryAfter: string | null;
  }[];
}

const CARRIER_NAME: Record<TrackingCarrier, string> = { geohaul: "GeoHaul", smsa: "SMSA" };
const STORE = (s: string) => (s === "me" ? "ME" : s === "ksa" ? "KSA" : s.toUpperCase());

const fmt = (iso: string | null) => {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
};
const clock = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));

/** §B.5 badge for one tracking-update row. */
export function trackingBadge(r: Pick<UpdateAwbData["history"][number], "status" | "result" | "customerNotified" | "lockedUntil">, nowMs: number): { tone: Tone; text: string } {
  switch (r.status) {
    case "saved":
      return { tone: "neutral", text: "Saved in app" };
    case "sending":
      return r.lockedUntil && new Date(r.lockedUntil).getTime() < nowMs ? { tone: "amber", text: "Not sure it reached Shopify – check" } : { tone: "blue", text: "Sending to Shopify…" };
    case "sent":
      return r.result === "already_on_shopify" ? { tone: "green", text: "Already on Shopify" } : { tone: "green", text: r.customerNotified ? "Sent to Shopify · customer emailed" : "Sent to Shopify" };
    case "failed":
      return { tone: "red", text: "Shopify failed – retry" };
    case "needs_check":
      return { tone: "amber", text: "Not sure it reached Shopify – check" };
    case "blocked":
      return { tone: "amber", text: "Can't send – see reason" };
    case "superseded":
      return { tone: "neutral", text: "Replaced by a later AWB" };
  }
}

/** "What happened" column of the history table. */
function whatHappened(r: UpdateAwbData["history"][number], nowMs: number): string {
  if (r.status === "sent") {
    if (r.result === "created") return "Created shipment";
    if (r.result === "updated") return "Updated tracking";
    if (r.result === "created_updated") return "Created shipment + updated tracking";
    return "Already on Shopify";
  }
  if (r.status === "superseded") return "Replaced";
  if (r.status === "failed") return "Failed";
  if (r.status === "blocked") return "Can't send";
  if (r.status === "needs_check") return "Not confirmed";
  if (r.status === "sending") return trackingBadge(r, nowMs).text;
  return "Saved in app";
}

/** Plain reason under a row (gate message, Shopify's refusal, …); the card's own gate note is not repeated. */
function rowReason(r: UpdateAwbData["history"][number], gateMessage?: string | null): string | null {
  if (r.code === "save_only") return "Saved in the app only – not sent to Shopify.";
  if (r.status === "sent" || r.status === "superseded") return null;
  if (r.reason && r.reason === gateMessage) return null;
  return r.reason;
}

const MODE_LINE: Record<TrackingMode, { text: string; tone: string }> = {
  live: { text: "Live – this changes the real Shopify order and Shopify emails the customer.", tone: "bg-[#fdf0e1] text-[#8a4b00]" },
  off: { text: "Shopify is not updated right now – the AWB is saved in the app only.", tone: "bg-chip text-ink-3" },
  demo: { text: "Demo – Shopify is not updated in demo. The AWB is saved in the app only.", tone: "bg-chip text-ink-3" },
};

type Open = { carrier: TrackingCarrier; carrierAccountId: string; awb: string; updateId?: string };

/** Retry / "Send to Shopify" for one history row (null when not offered now). */
function RetryButton({ r, live, nowMs, onOpen }: { r: UpdateAwbData["history"][number]; live: boolean; nowMs: number; onOpen: (o: Open) => void }) {
  const waiting = !!r.retryAfter && new Date(r.retryAfter).getTime() > nowMs;
  if (!(live && (r.canRetry || waiting) && r.status !== "sent" && r.status !== "superseded")) return null;
  return (
    <button
      type="button"
      className={btn.small}
      disabled={waiting}
      title={waiting ? `Shopify may still be working on the last try – Retry from ${clock(r.retryAfter!)}` : undefined}
      aria-label={`${waiting ? `Retry from ${clock(r.retryAfter!)}` : r.status === "saved" ? "Send to Shopify" : "Retry"}: AWB ${r.awb}`}
      onClick={() => onOpen({ carrier: r.carrier, carrierAccountId: r.carrierAccountId, awb: r.awb, updateId: r.id })}
    >
      <RotateCcw className="size-3.5" aria-hidden="true" />
      {waiting ? `Retry from ${clock(r.retryAfter!)}` : r.status === "saved" ? "Send to Shopify" : "Retry"}
    </button>
  );
}

export function UpdateAwbCard({ data }: { data: UpdateAwbData }) {
  const nowMs = useMemo(() => new Date(data.now).getTime(), [data.now]);
  const byCarrier = (c: TrackingCarrier) => data.accounts.filter((a) => a.carrier === c);
  const firstUsable: TrackingCarrier = byCarrier(data.defaultCarrier).length ? data.defaultCarrier : data.defaultCarrier === "geohaul" ? "smsa" : "geohaul";
  const [carrier, setCarrier] = useState<TrackingCarrier>(firstUsable);
  const [account, setAccount] = useState("");
  const [awb, setAwb] = useState("");
  const [touched, setTouched] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  const [last, setLast] = useState<TrackingActionResult>(null);

  const accounts = byCarrier(carrier);
  const norm = normalizeAwb(awb);
  const orderNo = data.orderNumber.replace(/^#/, "").trim().toUpperCase();
  const problem = !norm ? "Enter the AWB." : !AWB_RE.test(norm) ? AWB_MESSAGE : norm === orderNo ? `That is the order number, not the AWB. ${AWB_MESSAGE}` : null;
  const latest = data.history[0] ?? null;
  const live = data.mode === "live";
  const openRetry = (o: Open) => {
    setLast(null);
    setOpen(o);
  };

  // Opened from an "Add AWB" link (#update-awb): put the cursor in the AWB box.
  const awbRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#update-awb") awbRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <section id="update-awb" aria-labelledby="update-awb-h" className="mb-6 min-w-0 scroll-mt-20 rounded-xl border border-line bg-surface">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line-2 px-5 py-3.5">
        <h2 id="update-awb-h" className="flex items-center gap-2 text-[15px] font-semibold text-ink">
          <PackageCheck aria-hidden="true" className="size-[18px] text-accent" strokeWidth={1.9} />
          AWB &amp; Shopify tracking
        </h2>
        <span className={cx("rounded-md px-2 py-0.5 text-xs", MODE_LINE[data.mode].tone)}>{live ? "Live – updates Shopify" : data.mode === "demo" ? "Demo – Shopify not updated" : "Shopify updates off"}</span>
      </header>

      <div className="grid gap-6 p-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-4">
          <div>
            <h3 className="mb-1 text-xs font-medium text-muted">On Shopify now</h3>
            {data.onShopify.length === 0 ? (
              <p className="text-sm text-ink-3">No AWB on Shopify yet.</p>
            ) : (
              <ul className="space-y-1 text-sm">
                {data.onShopify.map((f) => (
                  <li key={f.shopifyFulfillmentId} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-ink-3">{f.company ?? "No carrier name"}</span>
                    <span className="font-mono text-xs font-semibold text-ink">{f.numbers.join(", ") || "no AWB"}</span>
                    {f.links.map((l) => (
                      <a key={l.awb} href={l.url} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-link hover:underline" aria-label={`${l.label} for AWB ${l.awb} (opens in a new tab)`}>
                        {l.label} ↗
                      </a>
                    ))}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {latest && (
            <div>
              <h3 className="mb-1 text-xs font-medium text-muted">Last AWB entered here</h3>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-mono text-xs font-semibold text-ink">{latest.awb}</span>
                <span className="text-xs text-muted">{CARRIER_NAME[latest.carrier]}</span>
                <Badge tone={trackingBadge(latest, nowMs).tone}>{trackingBadge(latest, nowMs).text}</Badge>
                {/* Also here: on a phone the History table's action column is off-screen. */}
                <RetryButton r={latest} live={live} nowMs={nowMs} onOpen={openRetry} />
              </div>
              {rowReason(latest, data.gate?.message) && <p className="mt-1 text-xs text-ink-3">{rowReason(latest, data.gate?.message)}</p>}
            </div>
          )}

          {!live && data.gate && <p className="rounded-lg bg-pane px-3 py-2 text-xs text-ink-3">{data.gate.message}</p>}
          {last?.message && (
            <p role="status" aria-live="polite" className={cx("rounded-lg px-3 py-2 text-xs", last.ok ? "bg-[#e6f6ec] text-[#17663a]" : "bg-[#fdecec] text-[#a1231f]")}>
              {last.ok && last.message === data.gate?.message ? "Saved in the app." : last.message}
            </p>
          )}
        </div>

        <form
          className="min-w-0 space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (problem || !accounts.length) return;
            setLast(null);
            setOpen({ carrier, carrierAccountId: account, awb: norm });
          }}
        >
          <fieldset>
            <legend className={label}>Carrier</legend>
            <div className="mt-1 flex flex-wrap gap-2">
              {(["geohaul", "smsa"] as const).map((c) => {
                const disabled = byCarrier(c).length === 0;
                return (
                  <label key={c} className={cx("flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm", carrier === c ? "border-accent bg-accent-soft/40" : "border-line", disabled ? "opacity-50" : "cursor-pointer")}>
                    <input
                      type="radio"
                      name="carrier"
                      value={c}
                      checked={carrier === c}
                      disabled={disabled}
                      onChange={() => {
                        setCarrier(c);
                        setAccount("");
                      }}
                      className="size-4 accent-accent"
                    />
                    {CARRIER_NAME[c]}
                  </label>
                );
              })}
            </div>
            {byCarrier("geohaul").length === 0 && <p className="mt-1 text-xs text-muted">GeoHaul does not ship for this store.</p>}
          </fieldset>

          {accounts.length > 1 && (
            <div>
              <label htmlFor="awb-account" className={label}>
                {CARRIER_NAME[carrier]} account
              </label>
              <select id="awb-account" value={account} onChange={(e) => setAccount(e.target.value)} className={cx(input, "mt-1")}>
                <option value="">Automatic (the order&apos;s usual account)</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label htmlFor="awb-number" className={label}>
              AWB number (as on the label)
            </label>
            <input
              ref={awbRef}
              id="awb-number"
              name="awb"
              type="text"
              inputMode="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={40}
              value={awb}
              onChange={(e) => setAwb(e.target.value)}
              onBlur={() => awb && setTouched(true)}
              aria-invalid={touched && !!problem}
              aria-describedby="awb-help"
              className={cx(input, "mt-1 font-mono uppercase placeholder:font-sans placeholder:normal-case")}
              placeholder={carrier === "geohaul" ? "e.g. GH12345678" : "e.g. 290012345678"}
            />
            <p id="awb-help" className={cx("mt-1 text-xs", touched && problem ? "text-[#a1231f]" : "text-muted")}>
              {touched && problem ? problem : "Only an AWB that already exists. The app does not book AWBs with the carrier."}
            </p>
          </div>

          <button type="submit" className={btn.primary}>
            <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
            {live ? "Review & send to Shopify" : "Review & save"}
          </button>
          {live && <p className="text-xs text-muted">You will see exactly what changes on Shopify before anything is sent.</p>}
        </form>
      </div>

      <div className="border-t border-line-2">
        <h3 className="px-5 pb-1 pt-3.5 text-[13px] font-semibold text-ink">History</h3>
        {data.history.length === 0 ? (
          <p className="px-5 pb-4 text-sm text-muted">No AWB entered here yet.</p>
        ) : (
          <div className="relative overflow-x-auto pb-2">
            <table className="w-full min-w-[720px] text-sm">
              <caption className="sr-only">AWBs entered for this order, newest first</caption>
              <thead>
                <tr>
                  {["When", "Who", "Carrier", "AWB", "What happened", "Customer emailed", "Tries", ""].map((h, i) => (
                    <th key={i} scope="col" className="whitespace-nowrap border-b border-line px-4 py-2 text-left text-xs font-medium text-muted first:pl-5">
                      {h || <span className="sr-only">Action</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.history.map((r) => {
                  const b = trackingBadge(r, nowMs);
                  const reason = rowReason(r, data.gate?.message);
                  return (
                    <tr key={r.id} className="align-top">
                      <td className="tabular whitespace-nowrap border-t border-line-2 px-4 py-2.5 pl-5 text-xs text-ink-3">{fmt(r.at)}</td>
                      <td className="border-t border-line-2 px-4 py-2.5 text-xs text-ink-3">{r.by}</td>
                      <td className="border-t border-line-2 px-4 py-2.5 text-xs text-ink-3">{CARRIER_NAME[r.carrier]}</td>
                      <td className="border-t border-line-2 px-4 py-2.5 font-mono text-xs font-semibold text-ink">{r.awb}</td>
                      <td className="border-t border-line-2 px-4 py-2.5">
                        <div className="flex flex-col items-start gap-1">
                          <Badge tone={b.tone}>{b.text}</Badge>
                          {whatHappened(r, nowMs) !== b.text && <span className="text-xs text-ink-3">{whatHappened(r, nowMs)}</span>}
                          {reason && <span className="max-w-[22rem] break-words text-xs text-muted">{reason}</span>}
                        </div>
                      </td>
                      <td className="border-t border-line-2 px-4 py-2.5 text-xs text-ink-3">{r.customerNotified ? "Yes" : "No"}</td>
                      <td className="tabular border-t border-line-2 px-4 py-2.5 text-xs text-ink-3">{r.attempts}</td>
                      <td className="border-t border-line-2 px-4 py-2.5 text-right">
                        <RetryButton r={r} live={live} nowMs={nowMs} onOpen={openRetry} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {open && (
        <ConfirmDialog
          data={data}
          req={open}
          onClose={(res) => {
            if (res) setLast(res);
            if (res?.ok && !open.updateId) {
              setAwb("");
              setTouched(false);
            }
            setOpen(null);
          }}
        />
      )}
    </section>
  );
}

function ConfirmDialog({ data, req, onClose }: { data: UpdateAwbData; req: Open; onClose: (res: TrackingActionResult) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<TrackingPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  /** Earlier shipments whose tracking this AWB replaces; undefined = the server default (all). */
  const [targets, setTargets] = useState<string[] | undefined>(undefined);
  /** Bumped to load a fresh preview (and plan token): "Check again", or after Shopify changed. */
  const [nonce, setNonce] = useState(0);
  const [pushResult, pushAction, pushing] = useActionState(pushTrackingUpdateAction, null);
  const [retryResult, retryAction, retrying] = useActionState(retryTrackingUpdateAction, null);
  const result = req.updateId ? retryResult : pushResult;
  const busy = pushing || retrying;

  // Shopify changed since the preview, or a push stopped part-way: the old plan token can never
  // match again, so load a fresh preview right away (the message stays above it).
  useEffect(() => {
    if (result && !result.ok && (result.code === "plan_changed" || result.code === "partial" || result.status === "failed")) setNonce((n) => n + 1);
  }, [result]);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  // One preview per opening, and again only when the person changes which shipments to replace.
  useEffect(() => {
    startLoading(async () => {
      try {
        const r = await previewTrackingUpdateAction({ orderId: data.orderId, carrier: req.carrier, carrierAccountId: req.carrierAccountId || undefined, awb: req.awb, targetFulfillmentIds: targets });
        if (r.ok) {
          setPreview(r.preview);
          setError(null);
        } else setError(r.message);
      } catch {
        setError("Could not check Shopify. Check your connection and try again.");
      }
    });
  }, [data.orderId, req.carrier, req.carrierAccountId, req.awb, targets, nonce]);

  const close = () => {
    ref.current?.close();
    onClose(result);
  };

  const p = preview;
  const plan = p?.plan ?? null;
  const live = p?.mode === "live";
  const writes = !!plan && (plan.kind === "create" || plan.kind === "update" || plan.kind === "create_update");
  const done = !!result?.ok;
  const order = `${STORE(data.storeId)} order ${data.orderNumber}`;
  const carrierName = p ? CARRIER_NAME[p.carrier] : CARRIER_NAME[req.carrier];
  const title = done ? "Done" : !p ? "Checking Shopify…" : p.inUse ? "This AWB is already used" : !live ? "Save this AWB in the app?" : writes ? "Send this AWB to Shopify?" : plan?.kind === "noop" ? "Already on Shopify" : "This AWB can't go to Shopify";

  // What the confirm button does.
  // A retry only makes sense when Shopify can be written now (a blocked or unreadable order stays as it is).
  const submit: null | { label: string; saveOnly?: boolean } = done || !p || p.inUse || (req.updateId && (!live || p.readError || !plan || plan.kind === "blocked"))
    ? null
    : !live
      ? { label: "Save in app" }
      : p.readError || !plan || plan.kind === "blocked"
        ? { label: "Save in app only", saveOnly: true }
        : plan.kind === "noop"
          ? { label: req.updateId ? "Mark as already on Shopify" : "Save in app" }
          : { label: plan.emails > 1 ? `Yes, send – customer gets ${plan.emails} emails` : "Yes, send to Shopify" };
  const canSaveOnly = !done && !!p && !p.inUse && live && writes && !req.updateId;

  const hidden = (saveOnly?: boolean) => (
    <>
      {req.updateId ? (
        <input type="hidden" name="updateId" value={req.updateId} />
      ) : (
        <>
          <input type="hidden" name="orderId" value={data.orderId} />
          <input type="hidden" name="carrier" value={p?.carrier ?? req.carrier} />
          <input type="hidden" name="carrierAccountId" value={p?.carrierAccountId ?? req.carrierAccountId} />
          <input type="hidden" name="awb" value={p?.awb ?? req.awb} />
          {p?.reopen && <input type="hidden" name="reopen" value="1" />}
          {saveOnly && <input type="hidden" name="saveOnly" value="1" />}
        </>
      )}
      {!saveOnly && plan && plan.kind !== "blocked" && <input type="hidden" name="plan" value={plan.kind} />}
      {!saveOnly && p?.planToken && <input type="hidden" name="planToken" value={p.planToken} />}
      {!saveOnly && targets && (
        <>
          <input type="hidden" name="targetsChosen" value="1" />
          {targets.map((t) => (
            <input key={t} type="hidden" name="targetFulfillmentId" value={t} />
          ))}
        </>
      )}
    </>
  );

  const items = plan?.creates.flatMap((g) => g.items) ?? [];
  const oldTracking = (t: { company: string | null; number: string | null }[]) => t.map((x) => [x.company, x.number].filter(Boolean).join(" ")).filter(Boolean).join(", ") || "no tracking";

  return (
    <dialog
      ref={ref}
      aria-labelledby="awb-dlg-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      className="m-auto w-[min(640px,calc(100vw-1.5rem))] max-w-none rounded-2xl border border-line bg-surface p-0 text-ink shadow-2xl backdrop:bg-black/30"
    >
      <div className="flex max-h-[min(86dvh,760px)] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-line-2 px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-dark">
              <PackageCheck className="size-[18px]" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <h2 id="awb-dlg-title" className="text-[17px] font-semibold leading-tight text-ink">
                {title}
              </h2>
              <p className="text-xs text-muted">
                {order} · {carrierName} AWB <span className="font-mono font-semibold text-ink-3">{p?.awb ?? req.awb}</span>
              </p>
            </div>
          </div>
          <button type="button" onClick={close} className={btn.icon} aria-label="Close">
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="quiet-scroll min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4 text-sm leading-relaxed">
          {done ? (
            <p role="status" className="rounded-lg border border-emerald-200 bg-[#e6f6ec] p-3 text-[#17663a]">
              {result!.message}
            </p>
          ) : loading && !p && !error ? (
            <p role="status" className="text-muted">
              {data.mode === "live" ? "Checking the order on Shopify (nothing is changed yet)…" : "Checking…"}
            </p>
          ) : error && !p ? (
            <div role="alert" className="space-y-2 rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
              <p>{error}</p>
              <button type="button" className={btn.small} disabled={loading} onClick={() => setNonce((n) => n + 1)}>
                <RotateCcw className="size-3.5" aria-hidden="true" />
                {loading ? "Checking…" : "Check again"}
              </button>
            </div>
          ) : p ? (
            <>
              {result && !result.ok && (
                <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
                  {result.message}
                  {(result.code === "plan_changed" || result.code === "partial" || result.status === "failed") && " Below is what Shopify shows now."}
                </p>
              )}
              {p.inUse && (
                <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
                  {p.inUse} Check the AWB on the label.
                </p>
              )}
              {!p.inUse && !live && p.gate && (
                <div className="space-y-1.5 rounded-lg border border-line bg-pane p-3 text-ink-3">
                  <p className="font-medium text-ink">{p.gate.code === "demo" ? "Demo – Shopify is not updated in demo." : p.gate.message}</p>
                  <p>
                    The app will save {carrierName} AWB <strong className="font-mono">{p.awb}</strong> on {order}. Nothing is sent to Shopify and the customer is not emailed.
                    {p.gate.code === "demo" ? "" : " Once Shopify updates are switched on, the AWB can be sent from the History list."}
                  </p>
                </div>
              )}
              {!p.inUse && live && p.readError && (
                <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
                  {p.readError.message} You can still save the AWB in the app.
                </p>
              )}
              {!p.inUse && live && plan?.kind === "blocked" && plan.blocked && (
                <div role="alert" className="space-y-2 rounded-lg border border-[#f1d58c] bg-[#fdf3dc] p-3 text-[#6b4100]">
                  <p>{plan.blocked.message}</p>
                  {plan.blocked.code === "nothing_to_ship" && targets !== undefined && (
                    <button type="button" className={btn.small} disabled={loading || busy} onClick={() => setTargets(undefined)}>
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      Undo – replace the earlier tracking
                    </button>
                  )}
                </div>
              )}
              {!p.inUse && live && plan?.kind === "noop" && (
                <div className="space-y-1.5 rounded-lg border border-line bg-pane p-3 text-ink-3">
                  <p>
                    Shopify already shows AWB <strong className="font-mono text-ink">{p.awb}</strong> for this order. Nothing will be sent and the customer will not be emailed again.
                  </p>
                  {plan.carrierNote && <p>Carrier on Shopify is “{plan.carrierNote}”. Fix the carrier name in Shopify admin if it is wrong.</p>}
                </div>
              )}
              {!p.inUse && live && writes && plan && (
                <>
                  <div className="rounded-lg border border-[#f3c48a] bg-[#fdf0e1] p-3 text-[#5c3200]">
                    {plan.creates.length > 0 && (
                      <p>
                        Shopify will mark <strong>{order}</strong> as shipped with <strong>{carrierName}</strong> AWB <strong className="font-mono">{p.awb}</strong> and <strong>email the customer</strong> a shipping confirmation with this tracking number{p.trackingUrl ? " and link" : ""}.
                      </p>
                    )}
                    {plan.creates.length === 0 && plan.updates.length > 0 && (
                      <p>
                        {order} already shows {oldTracking(plan.updates.flatMap((u) => u.oldTracking))} on Shopify. Shopify will <strong>replace</strong> it with <strong>{carrierName} {p.awb}</strong> and <strong>email the customer a shipping update</strong>.
                      </p>
                    )}
                    {plan.creates.length > 0 && plan.updates.length > 0 && <p className="mt-1.5">It will also replace the tracking on {plan.updates.length === 1 ? "an earlier shipment" : `${plan.updates.length} earlier shipments`} ({oldTracking(plan.updates.flatMap((u) => u.oldTracking))}) with this AWB.</p>}
                    {plan.creates.length > 1 && (
                      <p className="mt-1.5">
                        Items ship from {plan.creates.length} Shopify locations ({plan.creates.map((g) => g.locationName ?? "unknown location").join(", ")}), so Shopify records {plan.creates.length} shipments with this AWB.
                      </p>
                    )}
                    <p className="mt-1.5 font-medium">
                      {plan.emails > 1 ? `The customer may get ${plan.emails} emails from Shopify.` : "The customer gets 1 email from Shopify."} An email cannot be unsent.
                    </p>
                  </div>

                  {plan.holdReasons.length > 0 && (
                    <p className="rounded-lg bg-pane px-3 py-2 text-ink-3">
                      This order is on hold in Shopify (reason: {plan.holdReasons.join("; ")}). Sending releases the hold first.
                    </p>
                  )}
                  {plan.opens > 0 && <p className="rounded-lg bg-pane px-3 py-2 text-ink-3">Part of this order is scheduled for later in Shopify. Sending opens it now, then marks it shipped.</p>}

                  {items.length > 0 && (
                    <section aria-label="Items marked as shipped">
                      <h3 className="mb-1 text-[13px] font-semibold text-ink">Items marked as shipped</h3>
                      <ul className="divide-y divide-line-2 rounded-lg border border-line text-xs">
                        {plan.creates.map((g, gi) =>
                          g.items.map((it, ii) => (
                            <li key={`${gi}-${ii}`} className="flex flex-wrap justify-between gap-2 px-3 py-1.5">
                              <span className="font-mono font-semibold text-ink">{it.sku}</span>
                              <span className="text-ink-3">
                                ×{it.qty}
                                {plan.creates.length > 1 || g.locationName ? <span className="text-muted"> · from {g.locationName ?? "unknown location"}</span> : null}
                              </span>
                            </li>
                          )),
                        )}
                      </ul>
                    </section>
                  )}

                  {plan.updatable.length > 0 && (
                    <fieldset className="rounded-lg border border-line p-3">
                      <legend className="px-1 text-[13px] font-semibold text-ink">Earlier shipments on Shopify</legend>
                      <p className="mb-1.5 text-xs text-muted">Ticked ones get this AWB instead of their old tracking (the customer is emailed for each).</p>
                      <ul className="space-y-1">
                        {plan.updatable.map((u) => {
                          const chosen = targets ?? plan.updates.map((x) => x.fulfillmentId);
                          const on = chosen.includes(u.fulfillmentId);
                          return (
                            <li key={u.fulfillmentId}>
                              <label className="flex items-center gap-2 text-xs text-ink-3">
                                <input
                                  type="checkbox"
                                  className="size-4 accent-accent"
                                  checked={on}
                                  disabled={loading || busy}
                                  onChange={(e) => setTargets(e.target.checked ? [...chosen, u.fulfillmentId] : chosen.filter((x) => x !== u.fulfillmentId))}
                                />
                                Replace <span className="font-mono">{oldTracking(u.oldTracking)}</span>
                              </label>
                            </li>
                          );
                        })}
                      </ul>
                    </fieldset>
                  )}

                  {plan.notes.length > 0 && (
                    <section aria-label="Good to know">
                      <h3 className="mb-1 text-[13px] font-semibold text-ink">Good to know</h3>
                      <ul className="list-disc space-y-0.5 pl-5 text-xs text-ink-3">
                        {plan.notes.map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    </section>
                  )}
                </>
              )}
              {loading && <p role="status" className="text-xs text-muted">Checking Shopify again…</p>}
            </>
          ) : null}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line-2 px-5 py-3">
          {!done && p?.mode === "live" && <p className={cx("mr-auto basis-full rounded-lg px-3 py-2 text-xs sm:basis-auto sm:flex-1", MODE_LINE.live.tone)}>{MODE_LINE.live.text}</p>}
          <button type="button" onClick={close} className={btn.secondary}>
            {done ? "Close" : "Cancel"}
          </button>
          {canSaveOnly && (
            <form action={pushAction}>
              {hidden(true)}
              <button type="submit" className={btn.secondary} disabled={busy || loading}>
                Save in app only
              </button>
            </form>
          )}
          {submit && (
            <form action={req.updateId ? retryAction : pushAction}>
              {hidden(submit.saveOnly)}
              <button type="submit" className={btn.primary} disabled={busy || loading} aria-busy={busy}>
                <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
                {busy ? (live ? "Sending…" : "Saving…") : submit.label}
              </button>
            </form>
          )}
        </footer>
      </div>
    </dialog>
  );
}
