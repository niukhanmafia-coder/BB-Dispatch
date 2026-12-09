"use client";
import { useActionState, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { Markdown } from "./markdown";

type Result = { ok: boolean; answer?: string; error?: string; question?: string } | null;
type Turn = { q: string; a?: string; error?: string };

const SUGGESTIONS = [
  "What is overdue right now and who owns it?",
  "Which washers are still owed and what is blocking them?",
  "Show booked parcels with no pickup scan",
  "Owed units by SKU",
  "Status of order #1003",
];

function Send() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-busy={pending} className="rounded-lg bg-teal px-4 py-2 text-sm font-semibold text-white hover:bg-teal-dark disabled:opacity-50">
      {pending ? "Thinking…" : "Ask"}
    </button>
  );
}

export function AlexChat({ action, store }: { action: (prev: Result, fd: FormData) => Promise<Result>; store: string }) {
  const [state, formAction] = useActionState(action, null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!state) return;
    setTurns((t) => {
      const copy = [...t];
      const idx = copy.findLastIndex((x) => x.a === undefined && x.error === undefined);
      if (idx >= 0) copy[idx] = { ...copy[idx], a: state.answer, error: state.ok ? undefined : state.error };
      return copy;
    });
  }, [state]);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [turns]);

  return (
    <div className="flex min-h-[420px] flex-col rounded-xl bg-ink text-white shadow-sm">
      <div className="flex-1 space-y-4 overflow-y-auto p-4" aria-live="polite" aria-label="Conversation with Alex">
        {turns.length === 0 && (
          <div className="text-sm text-mist">
            <p>Ask about the queue, an order or AWB, washers, carriers or this week’s KPIs. Alex only reads data — it cannot book, fulfill, refund or message anyone.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" onClick={() => setDraft(s)} className="rounded-full bg-white/10 px-3 py-1 text-xs hover:bg-white/20">{s}</button>
              ))}
            </div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className="space-y-2">
            <div className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-sm bg-teal px-3 py-2 text-sm">{t.q}</div>
            <div className="max-w-[95%] rounded-2xl rounded-bl-sm bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10">
              {t.a ? <Markdown text={t.a} className="leading-relaxed [&_a]:text-cyan-300" /> : t.error ? <span className="text-red-300">{t.error}</span> : <span className="animate-pulse text-mist">Checking the data…</span>}
            </div>
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <form
        ref={formRef}
        action={formAction}
        onSubmit={() => {
          if (!draft.trim()) return;
          setTurns((t) => [...t, { q: draft.trim() }]);
          setTimeout(() => setDraft(""), 0);
        }}
        className="flex gap-2 border-t border-white/10 p-3"
      >
        <input type="hidden" name="store" value={store} />
        <label htmlFor="alex-q" className="sr-only">Question for Alex</label>
        <input
          id="alex-q"
          name="question"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={1000}
          autoComplete="off"
          placeholder="Ask Alex…"
          className="min-w-0 flex-1 rounded-lg border border-white/20 bg-white/5 px-3 py-2 text-sm text-white placeholder:text-slate-400 focus:border-teal"
        />
        <Send />
      </form>
    </div>
  );
}
