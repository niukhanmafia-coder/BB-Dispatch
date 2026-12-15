"use client";
/**
 * "Chat with ALEX" (docs/PIVOT.md): the user's conversations on the left, the open conversation
 * on the right, a composer at the bottom. Sending saves the message and calls ALEX's hook
 * (sendChatMessageAction); ALEX's replies arrive through the agent API and show up here within
 * a few seconds: the open conversation polls GET /api/chat/{threadId} every 3 s while the tab
 * is visible.
 *
 * ALEX's text is DATA: shown as plain text with its line breaks. The only links are this app's
 * own order pages (chat-rules.ts messageSegments). Nothing is rendered as HTML or markdown.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, useTransition } from "react";
import { ArrowLeft, Plus, RotateCw, Send } from "lucide-react";
import { retryChatMessageAction, sendChatMessageAction } from "@/app/actions/openclaw-chat";
import { formatInZone } from "@/domain/time";
import { btn, cx, input } from "@/components/ui";
import { CHAT_POLL_MS, CHAT_TEXT_MAX, composerKey, deliveryLine, hasNewAlexMessage, messageSegments, sendableText, type ChatMessageJson } from "./chat-rules";

export interface ChatThreadView {
  id: string;
  code: string;
  title: string;
  updatedText: string;
  updatedIso: string;
  lastPreview: string | null;
  lastRole: "user" | "alex" | null;
  waitingForAlex: boolean;
}

export interface ChatActiveView {
  thread: { id: string; code: string; title: string };
  messages: ChatMessageJson[];
  waitingForAlex: boolean;
}

export function ChatView({ threads, active, notice, origins, missing }: { threads: ChatThreadView[]; active: ChatActiveView | null; notice: string | null; origins: string[]; missing?: boolean }) {
  return (
    <div className="grid min-h-[60vh] gap-4 md:grid-cols-[minmax(240px,300px)_1fr]">
      <ThreadList threads={threads} activeId={active?.thread.id ?? null} hiddenOnMobile={!!active} />
      <section className="flex min-w-0 flex-col rounded-xl border border-line bg-surface" aria-label={active ? `Conversation ${active.thread.code}` : "New conversation"}>
        {notice && (
          <p className="m-3 mb-0 rounded-lg border border-[#f1d58c] bg-[#fdf3dc] px-3 py-2 text-sm text-[#6b4100]" role="note">
            {notice}
          </p>
        )}
        {missing && (
          <p role="alert" className="m-3 mb-0 rounded-lg border border-red-200 bg-[#fdecec] px-3 py-2 text-sm text-[#a1231f]">
            That conversation was not found. It may belong to someone else. Start a new one below.
          </p>
        )}
        {active ? <Conversation key={active.thread.id} initial={active} origins={origins} /> : <NewConversation />}
      </section>
    </div>
  );
}

function ThreadList({ threads, activeId, hiddenOnMobile }: { threads: ChatThreadView[]; activeId: string | null; hiddenOnMobile: boolean }) {
  return (
    <nav aria-label="Your conversations with ALEX" className={cx("min-w-0 rounded-xl border border-line bg-surface", hiddenOnMobile && "hidden md:block")}>
      <div className="flex items-center justify-between gap-2 border-b border-line-2 px-4 py-3">
        <h2 className="text-[15px] font-semibold text-ink">Conversations</h2>
        <Link href="/chat" className={btn.small} aria-current={activeId === null ? "page" : undefined}>
          <Plus className="size-3.5" aria-hidden="true" />
          New chat
        </Link>
      </div>
      {threads.length === 0 ? (
        <p className="p-4 text-sm text-muted">No conversations yet. Write to ALEX on the right to start one.</p>
      ) : (
        <ul className="quiet-scroll max-h-[70vh] overflow-y-auto p-2">
          {threads.map((t) => {
            const current = t.id === activeId;
            return (
              <li key={t.id}>
                <Link
                  href={`/chat?t=${t.id}`}
                  aria-current={current ? "page" : undefined}
                  className={cx("block rounded-lg px-3 py-2 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent", current && "selected-wash bg-accent-soft")}
                >
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-medium text-ink">{t.title}</span>
                    <time dateTime={t.updatedIso} className="tabular shrink-0 text-[11px] text-muted">
                      {t.updatedText}
                    </time>
                  </span>
                  <span className="mt-0.5 flex items-center gap-2 text-xs text-muted">
                    <span className="font-mono">{t.code}</span>
                    {t.waitingForAlex && (
                      <span className="inline-flex items-center gap-1 text-[#8a5300]">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
                        Waiting for ALEX
                      </span>
                    )}
                  </span>
                  {t.lastPreview && (
                    <span className="mt-0.5 line-clamp-2 text-xs text-ink-3">
                      {t.lastRole === "alex" ? "ALEX: " : "You: "}
                      {t.lastPreview}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}

function NewConversation() {
  const router = useRouter();
  return (
    <>
      <div className="flex-1 p-5">
        <h2 className="font-display text-2xl font-medium text-ink">Ask ALEX</h2>
        <p className="mt-1 max-w-prose text-sm text-muted">
          Write to ALEX about orders, AWBs or task cards. ALEX answers here, usually within a few minutes. Your conversations are only visible to you.
        </p>
      </div>
      <Composer
        threadId={null}
        onSent={(threadId) => {
          router.push(`/chat?t=${threadId}`);
        }}
      />
    </>
  );
}

/** Polls the open conversation while the tab is visible; returns the latest messages. */
function usePolledMessages(initial: ChatActiveView) {
  const router = useRouter();
  const [messages, setMessages] = useState(initial.messages);
  const [waiting, setWaiting] = useState(initial.waitingForAlex);
  const [problem, setProblem] = useState<string | null>(null);
  const latest = useRef(messages);
  const busy = useRef(false);
  const stopped = useRef(false);
  latest.current = messages;

  // A server render (after an action revalidated /chat) brings fresh data too.
  useEffect(() => {
    setMessages(initial.messages);
    setWaiting(initial.waitingForAlex);
  }, [initial]);

  const poll = useCallback(async () => {
    if (busy.current || stopped.current) return;
    busy.current = true;
    try {
      const res = await fetch(`/api/chat/${encodeURIComponent(initial.thread.id)}`, { cache: "no-store", headers: { accept: "application/json" } });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        stopped.current = true;
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setProblem(body?.error ?? "New messages cannot be loaded. Reload the page.");
        return;
      }
      if (!res.ok) {
        setProblem("New messages could not be loaded. Trying again…");
        return;
      }
      const data = (await res.json()) as { messages: ChatMessageJson[]; waitingForAlex: boolean };
      setProblem(null);
      if (hasNewAlexMessage(latest.current, data.messages)) router.refresh(); // updates the conversation list
      setMessages(data.messages);
      setWaiting(data.waitingForAlex);
    } catch {
      setProblem("New messages could not be loaded. Trying again…");
    } finally {
      busy.current = false;
    }
  }, [initial.thread.id, router]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      stop();
      if (document.visibilityState === "visible") {
        void poll();
        timer = setInterval(() => void poll(), CHAT_POLL_MS);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [poll]);

  return { messages, waiting, problem, poll };
}

function Conversation({ initial, origins }: { initial: ChatActiveView; origins: string[] }) {
  const { messages, waiting, problem, poll } = usePolledMessages(initial);
  const [allOrigins, setAllOrigins] = useState(origins);
  const [sendingText, setSendingText] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setAllOrigins([...origins, window.location.origin]);
  }, [origins]);

  // Keep the newest message in view when one arrives (no smooth scroll: respects reduced motion).
  const count = messages.length + (sendingText ? 1 : 0);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight; // only the message pane scrolls, never the page
  }, [count]);

  return (
    <>
      <header className="flex items-center gap-3 border-b border-line-2 px-4 py-3">
        <Link href="/chat" className={cx(btn.icon, "md:hidden")} aria-label="All conversations">
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Link>
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold text-ink">{initial.thread.title}</h2>
          <p className="font-mono text-xs text-muted">{initial.thread.code}</p>
        </div>
      </header>
      <div ref={scrollRef} className="quiet-scroll max-h-[65vh] min-h-[16rem] flex-1 overflow-y-auto px-4 py-4">
        <ol role="log" aria-live="polite" aria-label="Messages" className="space-y-3">
          {messages.map((m) => (
            <Bubble key={m.id} m={m} origins={allOrigins} onRetried={poll} />
          ))}
          {sendingText && (
            <li className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl rounded-br-md bg-ink/80 px-3.5 py-2 text-sm text-white">
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{sendingText}</p>
                <p className="mt-1 text-[11px] text-white/70">Sending…</p>
              </div>
            </li>
          )}
        </ol>
        {waiting && !sendingText && (
          <p className="mt-3 inline-flex items-center gap-2 text-xs text-muted">
            <span aria-hidden="true" className="size-2 rounded-full bg-amber-500 motion-safe:animate-pulse" />
            ALEX has not answered yet. Replies show up here by themselves.
          </p>
        )}
        {problem && (
          <p role="status" className="mt-3 text-xs text-red-800">
            {problem}
          </p>
        )}
      </div>
      <Composer
        threadId={initial.thread.id}
        onSending={setSendingText}
        onSent={() => {
          void poll();
        }}
      />
    </>
  );
}

function Bubble({ m, origins, onRetried }: { m: ChatMessageJson; origins: string[]; onRetried: () => void }) {
  const mine = m.role === "user";
  const at = new Date(m.createdAt);
  const d = mine ? deliveryLine(m.notifyStatus, m.notifyError) : null;
  return (
    <li className={cx("flex", mine ? "justify-end" : "justify-start")}>
      <div className={cx("max-w-[85%] rounded-2xl px-3.5 py-2 text-sm", mine ? "rounded-br-md bg-ink text-white" : "rounded-bl-md border border-line bg-pane text-ink")}>
        <p className={cx("mb-0.5 text-[11px] font-medium", mine ? "text-white/70" : "text-accent-dark")}>
          {m.author}
          <span className="sr-only">:</span>
        </p>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          {messageSegments(m.body, origins).map((s, i) =>
            s.type === "order" ? (
              <Link key={i} href={s.href} className={cx("underline underline-offset-2", mine ? "text-white" : "text-link")}>
                {s.text}
              </Link>
            ) : (
              <span key={i}>{s.text}</span>
            ),
          )}
        </p>
        <p className={cx("mt-1 flex flex-wrap items-center gap-x-2 text-[11px]", mine ? "text-white/70" : "text-muted")}>
          <time dateTime={m.createdAt} className="tabular">
            {Number.isNaN(at.getTime()) ? "" : formatInZone(at, "Asia/Dubai", { withWeekday: false })}
          </time>
          {d && <span className={d.tone === "red" ? "font-medium text-[#ffb4ae]" : d.tone === "green" ? "text-[#a7e3bd]" : undefined}>{d.text}</span>}
        </p>
        {d?.canRetry && <RetryButton messageId={m.id} onDone={onRetried} />}
      </div>
    </li>
  );
}

function RetryButton({ messageId, onDone }: { messageId: string; onDone: () => void }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-md border border-white/40 px-2 py-0.5 text-xs font-medium text-white hover:bg-white/10 disabled:opacity-50"
        disabled={pending}
        aria-busy={pending}
        onClick={() => {
          const fd = new FormData();
          fd.set("messageId", messageId);
          start(async () => {
            try {
              const r = await retryChatMessageAction(null, fd);
              setMsg(r?.message ?? null);
            } catch {
              setMsg("Could not reach the server. Try again.");
            }
            onDone();
          });
        }}
      >
        <RotateCw className="size-3" aria-hidden="true" />
        {pending ? "Retrying…" : "Retry"}
      </button>
      {msg && (
        <span role="status" className="text-[11px] text-white/80">
          {msg}
        </span>
      )}
    </div>
  );
}

function Composer({ threadId, onSent, onSending }: { threadId: string | null; onSent: (threadId: string) => void; onSending?: (text: string | null) => void }) {
  const id = useId();
  const [text, setText] = useState("");
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  const ref = useRef<HTMLTextAreaElement>(null);
  const check = sendableText(text);

  const send = () => {
    if (pending) return;
    const c = sendableText(text);
    if (!c.ok) {
      setResult({ ok: false, message: c.reason ?? "Write a message first" });
      return;
    }
    const body = text;
    const fd = new FormData();
    fd.set("threadId", threadId ?? "");
    fd.set("text", body);
    setResult(null);
    onSending?.(body.trim());
    start(async () => {
      try {
        const r = await sendChatMessageAction(null, fd);
        if (r?.ok && r.threadId) {
          setText("");
          // "Sent to ALEX." needs no note; anything else (saved, not delivered) is worth saying.
          setResult(r.message && r.message !== "Sent to ALEX." ? { ok: true, message: r.message } : null);
          onSent(r.threadId);
        } else {
          setResult({ ok: false, message: r?.message ?? "Could not send. Try again." });
        }
      } catch {
        setResult({ ok: false, message: "Could not reach the server. Your message was not sent." });
      } finally {
        onSending?.(null);
        ref.current?.focus();
      }
    });
  };

  return (
    <form
      className="border-t border-line-2 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <label htmlFor={`${id}-text`} className="sr-only">
        Message to ALEX
      </label>
      <textarea
        id={`${id}-text`}
        ref={ref}
        className={cx(input, "min-h-[4.5rem] resize-y")}
        rows={3}
        maxLength={CHAT_TEXT_MAX}
        placeholder="Write to ALEX…"
        value={text}
        aria-describedby={`${id}-hint`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          const k = composerKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, isComposing: e.nativeEvent.isComposing });
          if (k === "send") {
            e.preventDefault();
            send();
          }
        }}
      />
      {/* The thin spectrum line under the composer (decoration only). */}
      <div aria-hidden="true" className="composer-glow mx-2 mt-1 h-0.5 rounded-full opacity-80" />
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="submit" className={btn.primary} disabled={pending || !check.ok} aria-busy={pending}>
          <Send className="size-4" aria-hidden="true" />
          {pending ? "Sending…" : "Send"}
        </button>
        <p id={`${id}-hint`} className="text-xs text-muted">
          Enter sends · Shift+Enter for a new line · <span className="tabular">{text.length}/{CHAT_TEXT_MAX}</span>
        </p>
        <p role="status" aria-live="polite" className={cx("w-full text-xs", result?.ok ? "text-ink-3" : "text-red-800")}>
          {result?.message}
        </p>
      </div>
    </form>
  );
}
