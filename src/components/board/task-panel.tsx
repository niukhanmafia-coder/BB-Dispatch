"use client";
/**
 * Task card detail panel on the board. A task card's "open" button asks the server for that
 * one task (taskDetailAction: openclaw.view and the task's store are checked there), so the
 * recipient details are only loaded when a person opens the card. Buttons call the task
 * actions in src/app/actions/ops-tasks.ts, which check openclaw.send again.
 *
 * Everything ALEX or a carrier wrote (result note, carrier event text, file names) is shown as
 * plain text.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { Bot, Download, RotateCw, Send, X } from "lucide-react";
import { taskDetailAction, type TaskPanelData } from "@/app/actions/board";
import { cancelTaskAction, markTaskDoneAction, pushTaskAction } from "@/app/actions/ops-tasks";
import type { ActionResult } from "@/components/action-form";
import { formatInZone } from "@/domain/time";
import { btn, cx, input, label } from "@/components/ui";
import { notifyText, TASK_STAGE_TEXT } from "./task-rules";

interface Ctx {
  open: (taskId: string) => void;
}
const PanelCtx = createContext<Ctx | null>(null);

const when = (v: string | null) => (v ? formatInZone(new Date(v), "Asia/Dubai", { withDate: true }) : "—");
const CARRIER = { smsa: "SMSA", geohaul: "GeoHaul" } as const;
const TONE = {
  neutral: "bg-chip text-ink-3",
  green: "bg-[#e6f6ec] text-[#17663a]",
  amber: "bg-[#fdf3dc] text-[#8a5300]",
  red: "bg-[#fdecec] text-[#a1231f]",
  blue: "bg-[#eef1fd] text-[#2a41ad]",
};

/** Wraps the board; renders the one detail dialog. */
export function TaskPanelProvider({ children }: { children: React.ReactNode }) {
  const [taskId, setTaskId] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((id: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTaskId(id);
  }, []);
  const value = useMemo(() => ({ open }), [open]);
  return (
    <PanelCtx.Provider value={value}>
      {children}
      {taskId && (
        <TaskDialog
          key={taskId}
          taskId={taskId}
          onClose={() => {
            setTaskId(null);
            // Focus goes back to the card that opened the panel.
            requestAnimationFrame(() => opener.current?.focus());
          }}
        />
      )}
    </PanelCtx.Provider>
  );
}

/**
 * The card's main button (stretched over the card, so the whole card opens the panel). Other
 * links and buttons on the card sit above it.
 */
export function OpenTaskButton({ taskId, code, title }: { taskId: string; code: string; title: string }) {
  const c = useContext(PanelCtx);
  return (
    <button
      type="button"
      onClick={() => c?.open(taskId)}
      className="min-w-0 text-left font-semibold text-ink after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-accent"
      aria-label={`Open task ${code}: ${title}`}
    >
      <span className="line-clamp-2 break-words">{title}</span>
    </button>
  );
}

/** "Retry sending" on a card whose delivery to ALEX failed (openclaw.send only). */
export function RetrySendButton({ taskId, code }: { taskId: string; code: string }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<ActionResult>(null);
  return (
    <span className="relative z-10 inline-flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        className={btn.small}
        disabled={pending}
        aria-busy={pending}
        onClick={() =>
          start(async () => {
            const fd = new FormData();
            fd.set("taskId", taskId);
            setMsg(await pushTaskAction(null, fd));
          })
        }
        aria-label={`Retry sending ${code} to ALEX`}
      >
        <RotateCw className="size-3.5" aria-hidden="true" strokeWidth={1.9} />
        {pending ? "Sending…" : "Retry sending"}
      </button>
      {msg?.message && (
        <span role="status" className={cx("text-[11px]", msg.ok ? "text-emerald-800" : "text-red-800")}>
          {msg.message}
        </span>
      )}
    </span>
  );
}

function TaskDialog({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<TaskPanelData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, start] = useTransition();

  const load = useCallback(() => {
    start(async () => {
      try {
        const r = await taskDetailAction(taskId);
        if (r.ok) {
          setData(r.task);
          setError(null);
        } else setError(r.message);
      } catch {
        setError("Could not load the task. Check your connection and try again.");
      }
    });
  }, [taskId]);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    load();
  }, [load]);

  const close = () => {
    ref.current?.close();
    onClose();
  };

  const t = data;
  const n = t ? notifyText(t.stage, t.notifyStatus) : null;

  return (
    <dialog
      ref={ref}
      aria-labelledby="task-title"
      aria-describedby="task-sub"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      className="m-auto w-[min(640px,calc(100vw-1.5rem))] max-w-none rounded-2xl border border-line bg-surface p-0 text-ink shadow-2xl backdrop:bg-black/30"
    >
      <div className="flex max-h-[min(88dvh,820px)] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-line-2 px-5 py-4">
          <div className="flex min-w-0 items-start gap-2.5">
            <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-dark">
              <Bot className="size-[18px]" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <h2 id="task-title" className="break-words text-[17px] font-semibold leading-tight text-ink">
                {t ? (
                  <>
                    <span className="font-mono">{t.code}</span> · {t.title}
                  </>
                ) : (
                  "Task card"
                )}
              </h2>
              <p id="task-sub" className="mt-0.5 text-xs text-muted">
                {t ? `${t.kindLabel} · ${t.storeId.toUpperCase()} · ${TASK_STAGE_TEXT[t.stage]}${t.columnLabel ? ` · Board: ${t.columnLabel}` : ""}` : "Work the team gave to ALEX."}
              </p>
            </div>
          </div>
          <button type="button" onClick={close} className={btn.icon} aria-label="Close">
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="quiet-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4 text-sm">
          {error && (
            <p role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f]">
              {error}
            </p>
          )}
          {!t && !error && (
            <p role="status" className="text-muted">
              Loading the task…
            </p>
          )}
          {t && n && (
            <>
              <section aria-label="Status" className="flex flex-wrap items-center gap-2">
                <span className={cx("rounded-full px-2 text-xs font-medium leading-5", TONE[n.tone])}>{n.text}</span>
                {t.awb && (
                  <span className="rounded-full bg-chip px-2 font-mono text-xs leading-5 text-ink-3">
                    AWB {t.awb}
                    {t.carrierAccountId ? ` · ${t.carrierAccountId}` : ""}
                  </span>
                )}
                {t.carrierHint && <span className="rounded-full bg-chip px-2 text-xs leading-5 text-ink-3">Carrier asked: {CARRIER[t.carrierHint]}</span>}
                {loading && (
                  <span role="status" className="text-xs text-muted">
                    Updating…
                  </span>
                )}
              </section>
              {t.notifyStatus === "failed" && t.notifyError && (
                <p className="rounded-lg border border-red-200 bg-[#fdecec] px-3 py-2 text-xs text-[#a1231f]">Not delivered to ALEX: {t.notifyError}</p>
              )}

              {t.resultNote && (
                <section aria-labelledby="task-note">
                  <h3 id="task-note" className="mb-1 text-[13px] font-semibold text-ink">
                    Note from ALEX
                  </h3>
                  {/* ALEX's text is data: plain text only. */}
                  <p className="whitespace-pre-wrap break-words rounded-lg border border-accent-line bg-accent-soft/40 px-3 py-2 text-ink-3">{t.resultNote}</p>
                </section>
              )}

              <section aria-labelledby="task-what">
                <h3 id="task-what" className="mb-1 text-[13px] font-semibold text-ink">
                  What ALEX should do
                </h3>
                {t.instruction ? <p className="whitespace-pre-wrap break-words text-ink-3">{t.instruction}</p> : <p className="text-muted">No instruction – only the SKUs below.</p>}
                {t.lines.length > 0 && (
                  <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="SKUs">
                    {t.lines.map((l) => (
                      <li key={l.sku} className="rounded-md bg-chip px-2 py-0.5 font-mono text-xs text-ink-3">
                        {l.sku} × {l.qty}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section aria-labelledby="task-recipient">
                <h3 id="task-recipient" className="mb-1 text-[13px] font-semibold text-ink">
                  Recipient
                </h3>
                {t.recipient ? (
                  <dl className="grid grid-cols-[6rem_1fr] gap-x-3 gap-y-1 rounded-lg border border-line px-3 py-2">
                    <dt className="text-muted">Name</dt>
                    <dd className="break-words">{t.recipient.name}</dd>
                    <dt className="text-muted">Phone</dt>
                    <dd className="break-words font-mono text-[13px]">{t.recipient.phone}</dd>
                    <dt className="text-muted">Address</dt>
                    <dd className="break-words">{t.recipient.address}</dd>
                    <dt className="text-muted">City</dt>
                    <dd className="break-words">{t.recipient.city}</dd>
                    <dt className="text-muted">Country</dt>
                    <dd className="break-words">{t.recipient.country}</dd>
                  </dl>
                ) : (
                  <p className="text-muted">{t.recipientError ?? (t.recipientPurged ? "Removed 30 days after the task closed or was delivered (privacy rule)." : "No recipient on this task.")}</p>
                )}
                <p className="mt-1 text-[11px] text-subtle">ALEX reads these details through its own secure login. They are never put in the message to ALEX.</p>
              </section>

              <section aria-labelledby="task-files">
                <h3 id="task-files" className="mb-1 text-[13px] font-semibold text-ink">
                  Files from ALEX ({t.documents.length})
                </h3>
                {t.documents.length ? (
                  <ul className="divide-y divide-line-2 rounded-lg border border-line">
                    {t.documents.map((d) => (
                      <li key={d.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2">
                        <a href={d.url} className="inline-flex min-w-0 items-center gap-1.5 font-medium text-link hover:underline" download>
                          <Download className="size-4 shrink-0" aria-hidden="true" strokeWidth={1.75} />
                          <span className="truncate">{d.filename}</span>
                        </a>
                        <span className="text-xs text-muted">
                          {d.kindLabel} · {d.size} · {when(d.createdAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted">No files yet. ALEX uploads the AWB label here.</p>
                )}
              </section>

              {t.parcel && (
                <section aria-labelledby="task-parcel">
                  <h3 id="task-parcel" className="mb-1 text-[13px] font-semibold text-ink">
                    Tracking
                  </h3>
                  <p className="text-ink-3">
                    <span className="font-mono">{t.parcel.awb}</span>
                    {t.parcel.latestEvent ? ` – ${t.parcel.latestEvent}` : ""}
                    {t.parcel.latestEventAt ? ` (${when(t.parcel.latestEventAt)})` : ""}
                  </p>
                </section>
              )}
              {!t.parcel && t.awb && t.stage === "awb_created" && (
                <section aria-labelledby="task-parcel">
                  <h3 id="task-parcel" className="mb-1 text-[13px] font-semibold text-ink">
                    Tracking
                  </h3>
                  <p className="text-ink-3">
                    <span className="font-mono">{t.awb}</span> is not tracked here, so this card does not move on its own. Mark it done once the parcel is delivered.
                  </p>
                </section>
              )}

              <section aria-labelledby="task-timeline">
                <h3 id="task-timeline" className="mb-1 text-[13px] font-semibold text-ink">
                  Timeline
                </h3>
                <ol className="space-y-1 border-l border-line pl-3">
                  {t.timeline.map((e, i) => (
                    <li key={`${e.at}-${i}`} className="text-ink-3">
                      <time dateTime={e.at} className="tabular mr-2 text-xs text-muted">
                        {when(e.at)}
                      </time>
                      <span className="break-words">{e.text}</span>
                    </li>
                  ))}
                </ol>
              </section>

              <TaskButtonsRow task={t} onChanged={load} />
            </>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line-2 px-5 py-3">
          <button type="button" onClick={close} className={btn.secondary}>
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function TaskButtonsRow({ task: t, onChanged }: { task: TaskPanelData; onChanged: () => void }) {
  const [result, setResult] = useState<ActionResult>(null);
  const [pending, start] = useTransition();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");
  const b = t.buttons;
  if (!b.push && !b.cancel && !b.done) return result?.message ? <Result r={result} /> : null;

  const runAction = (fn: (p: ActionResult, fd: FormData) => Promise<ActionResult>, extra: Record<string, string> = {}) =>
    start(async () => {
      const fd = new FormData();
      fd.set("taskId", t.id);
      for (const [k, v] of Object.entries(extra)) fd.set(k, v);
      try {
        const r = await fn(null, fd);
        setResult(r);
        if (r?.ok) {
          setCancelOpen(false);
          setReason("");
          onChanged();
        }
      } catch {
        setResult({ ok: false, message: "Could not reach the server. Try again." });
      }
    });

  return (
    <section aria-label="Actions" className="space-y-2 border-t border-line-2 pt-4">
      <div className="flex flex-wrap items-center gap-2">
        {b.push && (
          <button type="button" className={btn.primary} disabled={pending} aria-busy={pending} onClick={() => runAction(pushTaskAction)}>
            <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
            {b.push}
          </button>
        )}
        {b.done && (
          <button
            type="button"
            className={btn.secondary}
            disabled={pending}
            onClick={() => {
              if (window.confirm(`Mark ${t.code} as done? It leaves the board.`)) runAction(markTaskDoneAction);
            }}
          >
            Mark done
          </button>
        )}
        {b.cancel && !cancelOpen && (
          <button type="button" className={btn.danger} disabled={pending} onClick={() => setCancelOpen(true)}>
            Cancel task
          </button>
        )}
      </div>
      {b.cancel && cancelOpen && (
        <form
          className="space-y-1.5 rounded-lg border border-red-200 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!reason.trim()) return;
            runAction(cancelTaskAction, { reason });
          }}
        >
          <label htmlFor="task-cancel-reason" className={label}>
            Why cancel {t.code}? (required, no customer details)
          </label>
          <input id="task-cancel-reason" className={input} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} required autoFocus />
          <p className="text-[11px] text-subtle">Cancelling does not cancel an AWB at the carrier. Ask ALEX if one was already created.</p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={btn.danger} disabled={pending || !reason.trim()} aria-busy={pending}>
              {pending ? "Working…" : `Cancel ${t.code}`}
            </button>
            <button type="button" className={btn.ghost} onClick={() => setCancelOpen(false)}>
              Keep it
            </button>
          </div>
        </form>
      )}
      {result?.message && <Result r={result} />}
    </section>
  );
}

function Result({ r }: { r: NonNullable<ActionResult> }) {
  return (
    <p role="status" aria-live="polite" className={cx("text-xs", r.ok ? "text-emerald-800" : "text-red-800")}>
      {r.message}
    </p>
  );
}
