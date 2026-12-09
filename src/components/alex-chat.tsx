"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowUp, Check, ChevronRight, Loader2, Plus, ShieldCheck, Wrench, X } from "lucide-react";
import type { AlexChatResult } from "@/app/actions";
import { Markdown } from "./markdown";
import { cx } from "./ui";

export interface ChatAction {
  id: string;
  kind: string;
  summary: string;
  status: string;
  result: string | null;
}
export interface ChatTurn {
  key: string;
  role: "user" | "assistant";
  content: string;
  mode?: "ai" | "deterministic" | "error" | null;
  modelLabel?: string | null;
  tools?: { name: string; ms: number }[];
  durationMs?: number | null;
  notice?: string | null;
  actions?: ChatAction[];
  pending?: boolean;
}

type ChatFn = (input: { question: string; conversationId?: string | null; store?: string }) => Promise<AlexChatResult>;
type DecideFn = (input: { actionId: string; decision: "confirm" | "cancel" }) => Promise<{ ok: boolean; status?: string; message: string }>;

const SUGGESTIONS = [
  "What is overdue right now and who owns it?",
  "What should leave in the next run?",
  "Which washers are still owed and what is blocking them?",
  "Show booked parcels with no pickup scan",
  "What is waiting for my decision?",
  "Owed units by SKU",
];

const ACTION_TITLE: Record<string, string> = {
  assign_items: "Assign owner",
  assign_case: "Assign case",
  resolve_case: "Resolve case",
  place_hold: "Place hold",
  confirm_hold: "Confirm hold",
  release_hold: "Release hold",
  update_preorder_eta: "Update preorder ETA",
  release_preorder: "Release preorder",
  decide_restock: "Restock decision",
  review_evidence: "Evidence review",
  decide_sop_experiment: "SOP trial decision",
  retry_source_sync: "Retry source sync",
};

function secs(ms: number) {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

function ActionCard({ action, decide }: { action: ChatAction; decide: DecideFn }) {
  const [state, setState] = useState(action);
  const [busy, start] = useTransition();
  const router = useRouter();
  const act = (decision: "confirm" | "cancel") =>
    start(async () => {
      const r = await decide({ actionId: state.id, decision });
      setState((s) => ({ ...s, status: r.status ?? (r.ok ? s.status : s.status), result: r.message }));
      if (r.ok) router.refresh();
    });
  const done = state.status !== "pending";
  return (
    <div className={cx("rounded-xl border bg-surface p-4", state.status === "pending" ? "border-accent-line selected-wash" : "border-line")} role="group" aria-label={`Proposed change: ${ACTION_TITLE[state.kind] ?? state.kind}`}>
      <div className="flex items-center gap-2 text-xs font-medium text-muted">
        <ShieldCheck className="size-4 text-accent" strokeWidth={1.75} aria-hidden="true" />
        Proposed change · {ACTION_TITLE[state.kind] ?? state.kind}
      </div>
      <p className="mt-1.5 text-[14.5px] leading-relaxed text-ink">{state.summary}</p>
      {done ? (
        <p className={cx("mt-2 text-sm font-medium", state.status === "done" ? "text-emerald-700" : state.status === "canceled" ? "text-muted" : "text-[#a1231f]")} role="status">
          {state.status === "done" ? "Done" : state.status === "canceled" ? "Canceled" : state.status === "expired" ? "Expired" : "Failed"}
          {state.result ? ` — ${state.result}` : ""}
        </p>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={() => act("confirm")} className="inline-flex items-center gap-1.5 rounded-lg bg-ink px-3 py-1.5 text-sm font-medium text-white hover:bg-ink-3 disabled:opacity-50">
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />} Confirm
          </button>
          <button type="button" disabled={busy} onClick={() => act("cancel")} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-pane disabled:opacity-50">
            <X className="size-4" aria-hidden="true" /> Cancel
          </button>
          {state.result && <span className="text-sm text-[#a1231f]">{state.result}</span>}
          <span className="text-xs text-muted">Runs with your permissions and is recorded in the audit log as via Alex.</span>
        </div>
      )}
    </div>
  );
}

function Thinking({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="flex items-center gap-2 text-sm text-muted" role="status">
      <Loader2 className="size-4 animate-spin" aria-hidden="true" /> Checking the data… {secs(now - since)}
    </div>
  );
}

function AssistantTurn({ t, decide }: { t: ChatTurn; decide: DecideFn }) {
  const tools = t.tools ?? [];
  return (
    <div className="space-y-3">
      {t.notice && <p className="rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-900">{t.notice}</p>}
      <Markdown text={t.content} className={cx("text-[15px] leading-relaxed text-ink [&_a]:text-link", t.mode === "error" && "text-[#a1231f]")} />
      {(t.actions ?? []).map((a) => (
        <ActionCard key={a.id} action={a} decide={decide} />
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
        {t.durationMs != null && <span className="tabular">Answered in {secs(t.durationMs)}</span>}
        <span>· {t.mode === "ai" ? (t.modelLabel ?? "AI") : t.mode === "error" ? "error" : "rule-based"}</span>
        {tools.length > 0 && (
          <details className="group">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 hover:text-ink">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
              <Wrench className="size-3.5" aria-hidden="true" /> {tools.length} tool call{tools.length === 1 ? "" : "s"}
            </summary>
            <ul className="mt-1.5 space-y-0.5 pl-5 font-mono text-[11.5px]">
              {tools.map((x, i) => (
                <li key={i}>
                  {x.name} <span className="text-subtle">{x.ms}ms</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}

export function AlexChat({
  chat,
  decide,
  conversationId,
  initialTurns,
  store,
  ai,
  userName,
}: {
  chat: ChatFn;
  decide: DecideFn;
  conversationId: string | null;
  initialTurns: ChatTurn[];
  store: string;
  ai: { enabled: boolean; label: string };
  userName: string;
}) {
  const router = useRouter();
  const [turns, setTurns] = useState<ChatTurn[]>(initialTurns);
  const [cid, setCid] = useState(conversationId);
  const [draft, setDraft] = useState("");
  const [busySince, setBusySince] = useState<number | null>(null);
  const [menu, setMenu] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turns, busySince]);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  async function send(text?: string) {
    const q = (text ?? draft).trim();
    if (!q || busySince) return;
    setMenu(false);
    setDraft("");
    const k = `${Date.now()}`;
    setTurns((t) => [...t, { key: `u${k}`, role: "user", content: q }]);
    setBusySince(Date.now());
    try {
      const r = await chat({ question: q, conversationId: cid, store });
      if (!r.ok) {
        setTurns((t) => [...t, { key: `a${k}`, role: "assistant", content: r.error, mode: "error" }]);
        return;
      }
      const x = r.reply;
      setTurns((t) => [...t, { key: `a${x.messageId}`, role: "assistant", content: x.content, mode: x.mode, modelLabel: ai.label, tools: x.tools, durationMs: x.durationMs, notice: x.notice, actions: x.actions }]);
      if (!cid) {
        setCid(x.conversationId);
        window.history.replaceState(null, "", `/alex/c/${x.conversationId}`);
      }
      router.refresh();
    } catch {
      setTurns((t) => [...t, { key: `a${k}`, role: "assistant", content: "Alex is unavailable right now. All queues work without AI.", mode: "error" }]);
    } finally {
      setBusySince(null);
      boxRef.current?.focus();
    }
  }

  const empty = turns.length === 0;
  return (
    <div className="mx-auto flex min-h-[calc(100dvh-12rem)] w-full max-w-3xl flex-col">
      <div className="flex-1 space-y-7 pb-6" aria-live="polite" aria-label="Conversation with Alex">
        {empty && (
          <div className="pt-[8vh] text-center">
            <h1 className="font-display text-[40px] font-medium leading-tight tracking-tight text-ink sm:text-[48px]">Hi {userName.split(" ")[0]}, what needs to move?</h1>
            <p className="mx-auto mt-3 max-w-xl text-[15px] leading-relaxed text-muted">
              Ask about the queue, an order or AWB, washers, carriers or this week’s KPIs. Alex can propose changes inside Dispatch — assign owners, holds, ETAs, case and restock decisions — and nothing happens until you confirm.
            </p>
            <div className="mx-auto mt-6 flex max-w-2xl flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" onClick={() => send(s)} className="rounded-full border border-line bg-surface px-3.5 py-1.5 text-[13px] text-ink-3 hover:border-zinc-300 hover:text-ink">
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t) =>
          t.role === "user" ? (
            <div key={t.key} className="flex justify-end">
              <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-chip px-4 py-2.5 text-[15px] leading-relaxed text-ink">{t.content}</div>
            </div>
          ) : (
            <AssistantTurn key={t.key} t={t} decide={decide} />
          ),
        )}
        {busySince && <Thinking since={busySince} />}
        <div ref={endRef} />
      </div>

      <div className="sticky bottom-0 -mx-1 bg-gradient-to-t from-canvas via-canvas to-transparent px-1 pb-3 pt-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
          className="relative rounded-2xl border border-line bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.04),0_8px_24px_-12px_rgba(0,0,0,0.12)]"
        >
          <label htmlFor="alex-q" className="sr-only">
            Message Alex
          </label>
          <textarea
            id="alex-q"
            ref={boxRef}
            value={draft}
            rows={1}
            maxLength={2000}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            placeholder="Ask Alex anything about dispatch…"
            className="block max-h-[220px] w-full resize-none bg-transparent px-4 pb-2 pt-3.5 text-[15px] leading-relaxed text-ink placeholder:text-subtle focus:outline-none"
          />
          <div className="flex items-center gap-2 px-2.5 pb-2.5">
            <div className="relative">
              <button type="button" onClick={() => setMenu((m) => !m)} aria-expanded={menu} aria-label="Suggestions" className="inline-flex size-8 items-center justify-center rounded-full border border-line text-ink-3 hover:bg-hover">
                <Plus className="size-4" aria-hidden="true" />
              </button>
              {menu && (
                <ul className="absolute bottom-10 left-0 z-20 w-72 rounded-xl border border-line bg-surface p-1 shadow-lg">
                  {SUGGESTIONS.map((s) => (
                    <li key={s}>
                      <button
                        type="button"
                        onClick={() => {
                          setDraft(s);
                          setMenu(false);
                          boxRef.current?.focus();
                        }}
                        className="w-full rounded-lg px-3 py-2 text-left text-[13px] text-ink-3 hover:bg-pane hover:text-ink"
                      >
                        {s}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-chip px-2.5 py-1 font-mono text-[11px] font-medium text-ink-3" title={ai.enabled ? "Claude Sonnet, budget-capped" : "AI is off — answers come straight from the queues"}>
              <span aria-hidden="true" className={cx("size-1.5 rounded-full", ai.enabled ? "bg-emerald-500" : "bg-zinc-400")} />
              {ai.label}
            </span>
            <span className="ml-auto hidden text-xs text-subtle sm:inline">Enter to send · Shift+Enter for a new line</span>
            <button type="submit" disabled={!draft.trim() || !!busySince} aria-label="Send" className="inline-flex size-9 items-center justify-center rounded-full bg-ink text-white hover:bg-ink-3 disabled:opacity-30 max-sm:ml-auto">
              {busySince ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-4" strokeWidth={2.25} aria-hidden="true" />}
            </button>
          </div>
          <div aria-hidden="true" className="composer-glow mx-4 h-[2px] rounded-full opacity-70" />
        </form>
        <p className="mt-2 text-center text-[11.5px] text-subtle">Alex reads live data and proposes changes; you confirm every change. It never books AWBs, fulfills orders, refunds or messages anyone.</p>
      </div>
    </div>
  );
}
