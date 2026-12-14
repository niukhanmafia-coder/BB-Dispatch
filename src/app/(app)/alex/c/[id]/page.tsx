import Link from "next/link";
import { notFound } from "next/navigation";
import { BookOpen } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { alexStatus, getConversation } from "@/alex/alex";
import { modelLabel } from "@/alex/config";
import { alexChatAction, alexDecideAction, deleteConversationAction } from "@/app/actions";
import { AlexChat } from "@/components/alex-chat";
import { ActionForm } from "@/components/action-form";
import { Forbidden, btn } from "@/components/ui";
import { toTurns } from "../../turns";

export const metadata = { title: "Alex" };
// Server actions from this page (Alex chat, confirming an Alex action such as "Retry source
// sync" — a time-budgeted sync of ~35 s — or generating a brief) run in this page's function.
export const maxDuration = 60;

export default async function ConversationPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  const { user, actor } = await requireActor();
  if (!can(user.role, "alex.use")) return <Forbidden what="use Alex" />;
  const data = await getConversation(getDb(), actor, id);
  if (!data) notFound();
  const store = await currentStore(sp.store);
  const status = alexStatus();
  return (
    <>
      <div className="mx-auto mb-4 flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
        <h1 className="min-w-0 truncate text-[15px] font-semibold text-ink">{data.conversation.title}</h1>
        <div className="flex items-center gap-1">
          <Link href="/alex/briefs" className={btn.ghost}>
            <BookOpen className="size-4" strokeWidth={1.75} aria-hidden="true" /> Briefs &amp; memory
          </Link>
          <ActionForm action={deleteConversationAction} submit="Delete chat" submitClassName={btn.ghost} confirm="Delete this chat? Saved memory notes are kept.">
            <input type="hidden" name="id" value={id} />
          </ActionForm>
        </div>
      </div>
      <AlexChat chat={alexChatAction} decide={alexDecideAction} conversationId={id} initialTurns={toTurns(data.messages, data.actions)} store={store} ai={{ enabled: status.aiEnabled, label: modelLabel(status.model) }} userName={user.name} />
    </>
  );
}
