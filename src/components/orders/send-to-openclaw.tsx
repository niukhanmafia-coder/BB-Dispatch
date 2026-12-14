"use client";
/**
 * "Send to ALEX" (OpenClaw): selection, confirmation dialog and result.
 *
 * Nothing is sent from the browser. The button asks the server for a preview (exactly which
 * orders would go, and why others are skipped); the dialog lists them; Confirm posts the exact
 * order ids from the preview to the server action, which re-checks permission, store scope
 * and eligibility before it records the request and (when connected) notifies ALEX.
 */
import Link from "next/link";
import { createContext, useActionState, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { Bot, Send, X } from "lucide-react";
import { previewOpenClawAction, sendToOpenClawAction } from "@/app/actions";
import type { ActionResult } from "@/components/action-form";
import type { BoardFilters } from "@/services/board";
import type { OpenClawPreview } from "@/services/openclaw";
import { btn, cx, input, label } from "@/components/ui";

type Mode = OpenClawPreview["mode"];
type Sel = { orderIds?: string[]; title?: string };

interface Ctx {
  canSend: boolean;
  selected: Set<string>;
  toggle: (id: string, on: boolean) => void;
  setMany: (ids: string[], on: boolean) => void;
  open: (sel: Sel) => void;
  last: ActionResult;
}
const OpenClawCtx = createContext<Ctx | null>(null);
const useOC = () => useContext(OpenClawCtx);

const NOTE_MAX = 280;
const STORE = (s: string) => (s === "me" ? "ME" : s === "ksa" ? "KSA" : s.toUpperCase());

function ageWords(ms: number) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

export const MODE_LINE: Record<Mode, string> = {
  configured: "ALEX will be notified now.",
  not_configured: "ALEX is not connected yet – the request will be saved and ALEX can collect it.",
  demo: "Demo: the request is saved but not sent.",
  invalid: "ALEX's connection settings need fixing – the request will be saved but not delivered until an admin fixes them.",
};

const MODE_TONE: Record<Mode, string> = {
  configured: "bg-[#e6f6ec] text-[#17663a]",
  invalid: "bg-[#fdecec] text-[#a1231f]",
  demo: "bg-[#eef1fd] text-[#2a41ad]",
  not_configured: "bg-chip text-ink-3",
};

/** `scopeNote`: which orders "Send New orders to ALEX" covers on this page (shown in the dialog). */
export function OpenClawProvider({ canSend, filters, scopeNote, children }: { canSend: boolean; filters: BoardFilters; scopeNote?: string; children: React.ReactNode }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState<Sel | null>(null);
  const [last, setLast] = useState<ActionResult>(null);
  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const setMany = useCallback((ids: string[], on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const value = useMemo<Ctx>(() => ({ canSend, selected, toggle, setMany, open: setSel, last }), [canSend, selected, toggle, setMany, last]);
  return (
    <OpenClawCtx.Provider value={value}>
      {children}
      {canSend && sel && (
        <SendDialog
          sel={sel}
          filters={filters}
          scopeNote={sel.orderIds ? undefined : scopeNote}
          onClose={(res) => {
            if (res?.ok) setSelected(new Set());
            if (res) setLast(res);
            setSel(null);
          }}
        />
      )}
    </OpenClawCtx.Provider>
  );
}

/** Row checkbox (only rendered for users who may send). */
export function SelectOrderBox({ orderId, labelText, disabled, disabledWhy }: { orderId: string; labelText: string; disabled?: boolean; disabledWhy?: string }) {
  const c = useOC();
  if (!c?.canSend) return null;
  return (
    <input
      type="checkbox"
      className="size-4 shrink-0 accent-accent disabled:opacity-30"
      aria-label={disabled ? `${labelText} – cannot be sent: ${disabledWhy ?? "not eligible"}` : `Select ${labelText} to send to ALEX`}
      title={disabled ? `Cannot be sent to ALEX: ${disabledWhy ?? "not eligible"}` : "Select to send to ALEX"}
      disabled={disabled}
      checked={!disabled && c.selected.has(orderId)}
      onChange={(e) => c.toggle(orderId, e.target.checked)}
    />
  );
}

/** Header checkbox: select / clear every eligible row on this page. */
export function SelectAllBox({ orderIds }: { orderIds: string[] }) {
  const c = useOC();
  if (!c?.canSend || orderIds.length === 0) return null;
  const all = orderIds.every((id) => c.selected.has(id));
  return <input type="checkbox" className="size-4 accent-accent" aria-label="Select all orders on this page that can be sent to ALEX" title="Select all that can be sent" checked={all} onChange={(e) => c.setMany(orderIds, e.target.checked)} />;
}

/** Link shown after a successful send, so the manager can follow what ALEX does. */
function FollowLink() {
  return (
    <Link href="/openclaw" className="font-medium text-link hover:underline">
      Follow progress on Requests to ALEX →
    </Link>
  );
}

/** Main button: sends the checked rows, or else every New order (last 90 days) matching the filters. */
export function SendPendingButton({ label: text = "Send New orders to ALEX", className }: { label?: string; className?: string }) {
  const c = useOC();
  if (!c?.canSend) return null;
  const n = c.selected.size;
  return (
    <div className={cx("flex flex-col items-start gap-1 sm:items-end", className)}>
      <button type="button" className={btn.primary} onClick={() => c.open(n ? { orderIds: [...c.selected] } : {})}>
        <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
        {n ? `Send ${n} selected to ALEX` : text}
      </button>
      {c.last?.message && (
        <p role="status" aria-live="polite" className={cx("max-w-[34rem] text-xs sm:text-right", c.last.ok ? "text-emerald-800" : "text-red-800")}>
          {c.last.message} {c.last.ok && <FollowLink />}
        </p>
      )}
    </div>
  );
}

/** Per-order button (table row, order page). */
export function SendOneButton({ orderId, orderNumber, storeId, wide = false, full = false }: { orderId: string; orderNumber: string; storeId: string; wide?: boolean; full?: boolean }) {
  const c = useOC();
  if (!c?.canSend) return null;
  return (
    <button type="button" className={cx(wide || full ? btn.primary : btn.small, "whitespace-nowrap", full && "w-full sm:w-auto")} onClick={() => c.open({ orderIds: [orderId] })} aria-label={`Send ${STORE(storeId)} ${orderNumber} to ALEX`}>
      <Send className={wide ? "size-4" : "size-3.5"} aria-hidden="true" strokeWidth={1.9} />
      Send to ALEX
    </button>
  );
}

/** Shows the result of the last send on pages without the bulk button (e.g. order page). */
export function LastSendResult() {
  const c = useOC();
  if (!c?.last?.message) return null;
  return (
    <p role="status" aria-live="polite" className={cx("text-xs", c.last.ok ? "text-emerald-800" : "text-red-800")}>
      {c.last.message} {c.last.ok && <FollowLink />}
    </p>
  );
}

function SendDialog({ sel, filters, scopeNote, onClose }: { sel: Sel; filters: BoardFilters; scopeNote?: string; onClose: (res: ActionResult) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<OpenClawPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const [result, formAction, sending] = useActionState(sendToOpenClawAction, null);
  const [note, setNote] = useState("");
  const now = useMemo(() => Date.now(), []);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  // Load the preview once per opening (later re-renders after the send must not re-query).
  const first = useRef({ sel, filters });
  useEffect(() => {
    const { sel, filters } = first.current;
    startLoading(async () => {
      try {
        const r = await previewOpenClawAction(sel.orderIds ? { orderIds: sel.orderIds } : { filters });
        if (r.ok) setPreview(r.preview);
        else setError(r.message);
      } catch {
        setError("Could not load the orders. Check your connection and try again.");
      }
    });
  }, []);

  const close = () => {
    ref.current?.close();
    onClose(result);
  };

  const toSend = preview?.toSend ?? [];
  const skipped = preview?.skipped ?? [];
  const n = toSend.length;
  const title = result?.ok ? "Done" : loading || !preview ? "Send to ALEX" : n === 0 ? "Nothing to send to ALEX" : `Send ${n} order${n === 1 ? "" : "s"} to ALEX?`;

  return (
    <dialog
      ref={ref}
      aria-labelledby="oc-title"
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
              <Bot className="size-[18px]" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <h2 id="oc-title" className="text-[17px] font-semibold leading-tight text-ink">
                {title}
              </h2>
              <p className="text-xs text-muted">ALEX (OpenClaw) is your order-processing agent. It creates the AWBs with its own tools.</p>
            </div>
          </div>
          <button type="button" onClick={close} className={btn.icon} aria-label="Close">
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="quiet-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
          {result?.ok ? (
            <p role="status" className="rounded-lg border border-emerald-200 bg-[#e6f6ec] p-3 text-[#17663a]">
              {result.message} <FollowLink />
            </p>
          ) : loading || (!preview && !error) ? (
            <p className="text-muted" role="status">
              Checking which orders can be sent…
            </p>
          ) : error ? (
            <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
              {error}
            </p>
          ) : (
            <>
              {n > 0 ? (
                <section aria-label="Orders that will be sent">
                  <h3 className="mb-1.5 text-[13px] font-semibold text-ink">These orders will be sent ({n})</h3>
                  {scopeNote && <p className="mb-2 text-xs text-muted">{scopeNote}</p>}
                  {preview!.truncated > 0 && (
                    <p className="mb-2 rounded-lg bg-[#fdf3dc] px-3 py-2 text-xs text-[#6b4100]">
                      {n} of {n + preview!.truncated} will be sent now (oldest first). Press the button again for the rest.
                    </p>
                  )}
                  <ul className="divide-y divide-line-2 rounded-lg border border-line">
                    {toSend.map((o) => (
                      <li key={o.orderId} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2">
                        <span className={cx("rounded-full px-2 text-xs font-medium leading-5", o.storeId === "me" ? "bg-[#eef1fd] text-[#2a41ad]" : "bg-ink text-white")}>{STORE(o.storeId)}</span>
                        <span className="font-mono font-semibold text-ink">{o.orderNumber}</span>
                        <span className="min-w-0 flex-1 truncate text-xs text-muted" title={o.items}>
                          {o.items}
                        </span>
                        <span className="tabular whitespace-nowrap text-xs text-muted">{ageWords(now - new Date(o.orderedAt).getTime())} old</span>
                        {o.late && <span className="rounded-full bg-[#fdecec] px-2 text-xs font-medium leading-5 text-[#a1231f]">Late</span>}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <div className="space-y-1.5 rounded-lg border border-line bg-pane p-3 text-ink-3">
                  <p>None of these orders can be sent to ALEX right now. Only orders in the stage “New – not processed” that ALEX does not have yet can be sent.</p>
                  {scopeNote && <p className="text-xs text-muted">{scopeNote}</p>}
                </div>
              )}

              {skipped.length > 0 && (
                <details open={skipped.length <= 5} className="rounded-lg border border-line bg-pane px-3 py-2">
                  <summary className="cursor-pointer text-[13px] font-semibold text-ink">Not sent ({skipped.length}) – and why</summary>
                  <ul className="mt-1.5 space-y-1 text-xs">
                    {skipped.map((o) => (
                      <li key={o.orderId} className="flex flex-wrap gap-x-1.5">
                        <span className="font-mono font-semibold text-ink-3">
                          {STORE(o.storeId)} {o.orderNumber}
                        </span>
                        <span className="text-muted">– {o.reason}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {n > 0 && (
                <>
                  <div className="rounded-lg border border-accent-line bg-accent-soft/50 p-3 text-xs leading-relaxed text-ink-3">
                    <strong className="text-ink">What ALEX receives:</strong> store, order number, Shopify order ID, what needs processing (items), a link to this app. No customer names, phone numbers, addresses or payment details.
                  </div>
                  <form id="oc-send" action={formAction} className="space-y-1">
                    {toSend.map((o) => (
                      <input key={o.orderId} type="hidden" name="orderId" value={o.orderId} />
                    ))}
                    <label htmlFor="oc-note" className={label}>
                      Note for ALEX (optional, no customer details)
                    </label>
                    <textarea id="oc-note" name="note" rows={2} maxLength={NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} className={cx(input, "resize-y")} placeholder="e.g. Please prioritise the late ones" />
                    <div className="tabular text-right text-[11px] text-subtle">
                      {note.length}/{NOTE_MAX}
                    </div>
                  </form>
                </>
              )}
              {result && !result.ok && (
                <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
                  {result.message}
                </p>
              )}
            </>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line-2 px-5 py-3">
          {!result?.ok && preview && n > 0 && (
            <p className={cx("mr-auto basis-full rounded-lg px-3 py-2 text-xs sm:basis-auto sm:flex-1", MODE_TONE[preview.mode])}>{MODE_LINE[preview.mode]}</p>
          )}
          <button type="button" onClick={close} className={btn.secondary}>
            {result?.ok ? "Close" : "Cancel"}
          </button>
          {!result?.ok && preview && n > 0 && (
            <button type="submit" form="oc-send" className={btn.primary} disabled={sending} aria-busy={sending}>
              <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
              {sending ? "Sending…" : `Yes, send ${n} order${n === 1 ? "" : "s"} to ALEX`}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
