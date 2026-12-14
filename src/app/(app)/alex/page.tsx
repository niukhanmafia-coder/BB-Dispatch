import Link from "next/link";
import { BookOpen } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { currentStore } from "@/lib/view";
import { alexStatus } from "@/alex/alex";
import { modelLabel } from "@/alex/config";
import { alexChatAction, alexDecideAction } from "@/app/actions";
import { AlexChat } from "@/components/alex-chat";
import { Forbidden, btn } from "@/components/ui";

export const metadata = { title: "Ask Alex" };
// Server actions from this page (Alex chat, confirming an Alex action such as "Retry source
// sync" — a time-budgeted sync of ~35 s — or generating a brief) run in this page's function.
export const maxDuration = 60;

export default async function NewChatPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user } = await requireActor();
  if (!can(user.role, "alex.use")) return <Forbidden what="use Alex" />;
  const store = await currentStore(sp.store);
  const status = alexStatus();
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">
          <strong className="font-medium text-ink-3">Ask Alex</strong> is the chat assistant in this app. To have orders processed and AWBs created, use{" "}
          <Link href="/" className="font-medium text-link hover:underline">
            Send to ALEX (OpenClaw)
          </Link>{" "}
          on the Orders page (Operations Specialist and Admin / Owner).
        </p>
        <Link href="/alex/briefs" className={btn.ghost}>
          <BookOpen className="size-4" strokeWidth={1.75} aria-hidden="true" /> Briefs, memory &amp; usage
        </Link>
      </div>
      <AlexChat chat={alexChatAction} decide={alexDecideAction} conversationId={null} initialTurns={[]} store={store} ai={{ enabled: status.aiEnabled, label: modelLabel(status.model) }} userName={user.name} />
    </>
  );
}
