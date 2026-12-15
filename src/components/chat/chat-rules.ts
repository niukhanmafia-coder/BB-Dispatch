/**
 * Pure rules for "Chat with ALEX" (docs/PIVOT.md): message text → plain-text segments, the
 * delivery line under the team's messages, the composer keys, and the hook notice. Shared by the
 * browser (chat-view.tsx) and the tests.
 *
 * ALEX's text is DATA, never markup: it is shown as plain text. The only links made from it are
 * order pages of this app ("/orders/{uuid}", bare or on this app's own origin); the link target
 * is always rebuilt as a relative path, never taken from the text.
 */

/** Same cap as the service (CHAT_MESSAGE_MAX); kept here so the browser bundle stays server-free. */
export const CHAT_TEXT_MAX = 4000;
/** How often an open conversation asks for new messages while the tab is visible. */
export const CHAT_POLL_MS = 3000;

export type NotifyStatus = "not_configured" | "demo" | "sending" | "sent" | "failed";
export type HookMode = "configured" | "not_configured" | "demo" | "invalid";

/** A message as the browser gets it (JSON: times are ISO strings). */
export interface ChatMessageJson {
  id: string;
  role: "user" | "alex";
  body: string;
  author: string;
  createdAt: string;
  notifyStatus: NotifyStatus | null;
  notifyError: string | null;
}

export type Segment = { type: "text"; text: string } | { type: "order"; text: string; href: string };

const ORDER_RE = /(https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)?\/orders\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?![0-9a-z-])/gi;
/** A bare "/orders/…" only counts at the start or after a space or opening punctuation (not "evil.example/orders/…"). */
const BARE_BEFORE = /[\s([{<"'`,;:]/;

const originOf = (v: string): string | null => {
  try {
    return new URL(v).origin.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Splits a message into plain text and links to this app's order pages. `origins` are the
 * app's own origins (e.g. the configured app URL and the page's origin); a full URL on any other
 * origin stays plain text.
 */
export function messageSegments(text: string, origins: readonly string[] = []): Segment[] {
  const own = new Set(origins.map((o) => originOf(o)).filter((o): o is string => !!o));
  const out: Segment[] = [];
  let at = 0;
  const push = (t: string) => {
    if (!t) return;
    const prev = out[out.length - 1];
    if (prev?.type === "text") prev.text += t;
    else out.push({ type: "text", text: t });
  };
  for (const m of text.matchAll(ORDER_RE)) {
    const start = m.index ?? 0;
    const host = m[1];
    const ok = host ? own.has(originOf(host) ?? "") : start === 0 || BARE_BEFORE.test(text[start - 1]);
    if (!ok) continue;
    push(text.slice(at, start));
    out.push({ type: "order", text: m[0], href: `/orders/${m[2].toLowerCase()}` });
    at = start + m[0].length;
  }
  push(text.slice(at));
  return out;
}

export interface DeliveryLine {
  text: string;
  tone: "muted" | "green" | "amber" | "red";
  canRetry: boolean;
}

/** What happened to one of the team's messages, in plain words. */
export function deliveryLine(status: NotifyStatus | null, error?: string | null): DeliveryLine {
  switch (status) {
    case "sent":
      return { text: "Sent to ALEX", tone: "green", canRetry: false };
    case "sending":
      return { text: "Sending…", tone: "muted", canRetry: false };
    case "not_configured":
      return { text: "Saved – ALEX will pick it up when it checks in", tone: "muted", canRetry: false };
    case "demo":
      return { text: "Saved – demo, not sent to ALEX", tone: "muted", canRetry: false };
    case "failed":
      return { text: `Not delivered${error ? `: ${error.slice(0, 120)}` : ""}`, tone: "red", canRetry: true };
    default:
      return { text: "Saved", tone: "muted", canRetry: false };
  }
}

/** Composer keys: Enter sends, Shift+Enter is a new line; nothing while an IME is composing. */
export function composerKey(e: { key: string; shiftKey: boolean; isComposing?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): "send" | "newline" | null {
  if (e.key !== "Enter" || e.isComposing) return null;
  if (e.shiftKey || e.altKey) return "newline";
  return "send";
}

/** Can this text be sent? (Trimmed, not empty, within the cap.) */
export function sendableText(text: string): { ok: boolean; reason: string | null } {
  const t = text.trim();
  if (!t) return { ok: false, reason: "Write a message first" };
  if (t.length > CHAT_TEXT_MAX) return { ok: false, reason: `A message can be at most ${CHAT_TEXT_MAX} characters` };
  return { ok: true, reason: null };
}

/** Notice above the conversation when the hook does not deliver right away (null = connected). */
export function hookNotice(mode: HookMode): string | null {
  switch (mode) {
    case "configured":
      return null;
    case "demo":
      return "Demo: messages are saved here but not sent to ALEX.";
    case "not_configured":
      return "ALEX is not connected to the app yet. Your messages are saved, and ALEX will pick these up when it checks in.";
    case "invalid":
      return "The ALEX connection settings need fixing (ask an admin). Your messages are saved, and ALEX will pick these up when it checks in.";
  }
}

/** True when `next` has an ALEX message that `prev` did not have (used to refresh the thread list). */
export function hasNewAlexMessage(prev: readonly ChatMessageJson[], next: readonly ChatMessageJson[]): boolean {
  const seen = new Set(prev.map((m) => m.id));
  return next.some((m) => m.role === "alex" && !seen.has(m.id));
}
