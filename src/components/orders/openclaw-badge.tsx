import { Bot } from "lucide-react";
import type { OpenClawItemView } from "@/services/board";
import { TONE, cx, type Tone } from "@/components/ui";
import { relativeWhen } from "@/domain/time";

const DAY = 86_400_000;
const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What happened with this order's latest "Send to ALEX" item (spec §C.7). Text is escaped data. */
export function openclawBadgeText(i: OpenClawItemView, now: Date = new Date()): { text: string; tone: Tone; title?: string } {
  // "today 12:10", "yesterday 12:10" or "Fri 11 Dec, 12:10" — never a bare time that looks like today.
  const hm = (d: Date | null) => (d ? relativeWhen(d, now) : "");
  switch (i.status) {
    case "pending":
      if (i.notifyStatus === "demo") return { text: "Saved for ALEX (demo – not sent)", tone: "blue" };
      if (i.notifyStatus === "failed") return { text: "Not delivered to ALEX – retry", tone: "red" };
      if (i.notifyStatus === "sending") return { text: `Sending to ALEX ${hm(i.createdAt)}`, tone: "amber" };
      return { text: `Saved for ALEX ${hm(i.createdAt)} · waiting for ALEX to collect`, tone: "neutral" };
    case "sent":
      return { text: `Sent to ALEX ${hm(i.createdAt)}`, tone: "violet" };
    case "acknowledged": {
      const since = i.acknowledgedAt ?? i.createdAt;
      if (now.getTime() - since.getTime() > DAY) return { text: `ALEX started this ${hm(since)} – no result yet, check with ALEX`, tone: "amber" };
      return { text: `ALEX is working on it (since ${hm(since)})`, tone: "violet" };
    }
    case "processed":
      return i.resultSource === "tracking"
        ? { text: `AWB ${i.resultAwb ?? ""} created`.replace("  ", " "), tone: "green" }
        : { text: `Processed by ALEX ${hm(i.resultAt)}${i.resultAwb ? ` · AWB ${i.resultAwb}` : ""}`, tone: "green" };
    case "failed": {
      const note = i.resultNote ?? "no reason given";
      return { text: `ALEX couldn't process: ${clip(note)}`, tone: "red", title: note };
    }
    case "cancelled":
      return { text: "ALEX request cancelled", tone: "neutral", title: i.resultNote ?? undefined };
    case "expired":
      return { text: "No answer from ALEX in 24 h – send again", tone: "neutral" };
  }
}

export function OpenClawBadge({ item, now }: { item: OpenClawItemView; now?: Date }) {
  const b = openclawBadgeText(item, now);
  return (
    <span title={b.title ?? b.text} className={cx("inline-flex max-w-full items-start gap-1 rounded-lg px-2 py-0.5 text-xs font-medium leading-5", TONE[b.tone])}>
      <Bot aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" strokeWidth={2} />
      <span className="min-w-0 break-words">{b.text}</span>
    </span>
  );
}
