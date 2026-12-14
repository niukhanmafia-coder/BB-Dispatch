import Link from "next/link";
import { Bot } from "lucide-react";
import type { OpenClawMode } from "@/services/openclaw-config";
import type { OpenClawNotifyStatus, OpenClawItemStatus } from "@/db/schema";
import { Badge, TONE, cx, type Tone } from "@/components/ui";
import { Help } from "@/components/help";

const PILL: Record<OpenClawMode, { text: string; tone: Tone }> = {
  configured: { text: "ALEX (OpenClaw): connected", tone: "green" },
  not_configured: { text: "ALEX: not connected yet – requests are saved and ALEX can collect them", tone: "neutral" },
  demo: { text: "ALEX: demo – requests are saved, not sent", tone: "blue" },
  invalid: { text: "ALEX: connection settings need fixing – requests are saved", tone: "red" },
};

/** Header pill saying whether "Send to ALEX" actually reaches ALEX. Only mode/reason reach the UI, never the URL. */
export function AlexPill({ mode, reason }: { mode: OpenClawMode; reason?: string }) {
  const p = PILL[mode];
  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <span title={reason ?? p.text} className={cx("inline-flex max-w-full items-start gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium leading-5", TONE[p.tone])}>
        <Bot aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" strokeWidth={2} />
        <span className="min-w-0">{p.text}</span>
      </span>
      <Help k="openclaw" align="right" />
    </span>
  );
}

const NOTIFY: Record<OpenClawNotifyStatus, { text: string; tone: Tone }> = {
  sent: { text: "Sent to ALEX", tone: "green" },
  not_configured: { text: "Not connected – saved", tone: "neutral" },
  demo: { text: "Demo – not sent", tone: "blue" },
  failed: { text: "Not delivered to ALEX – retry", tone: "red" },
  sending: { text: "Sending…", tone: "amber" },
};

export function NotifyBadge({ status }: { status: OpenClawNotifyStatus }) {
  const n = NOTIFY[status];
  return <Badge tone={n.tone}>{n.text}</Badge>;
}

const ITEM_WORDS: Record<OpenClawItemStatus, { text: string; tone: Tone }> = {
  pending: { text: "Waiting for ALEX", tone: "neutral" },
  sent: { text: "Sent to ALEX", tone: "violet" },
  acknowledged: { text: "ALEX is working on it", tone: "violet" },
  processed: { text: "Processed", tone: "green" },
  failed: { text: "ALEX couldn't process", tone: "red" },
  cancelled: { text: "ALEX request cancelled", tone: "neutral" },
  expired: { text: "No answer in 24 h", tone: "neutral" },
};
export function ItemStatusBadge({ status }: { status: OpenClawItemStatus }) {
  const w = ITEM_WORDS[status];
  return <Badge tone={w.tone}>{w.text}</Badge>;
}

export function progressText(items: { status: OpenClawItemStatus }[]) {
  const done = items.filter((i) => i.status === "processed").length;
  const failed = items.filter((i) => i.status === "failed").length;
  return `${done} of ${items.length} processed${failed ? ` · ${failed} failed` : ""}`;
}

export function AllRequestsLink() {
  return (
    <Link href="/openclaw" className="text-sm font-medium text-link hover:underline">
      All requests →
    </Link>
  );
}
