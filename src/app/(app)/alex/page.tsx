import Link from "next/link";
import { BookOpen } from "lucide-react";
import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { currentStore } from "@/lib/view";
import { alexStatus } from "@/alex/alex";
import { modelLabel } from "@/alex/config";
import { alexChatAction, alexDecideAction } from "@/app/actions";
import { AlexChat } from "@/components/alex-chat";
import { Empty, btn } from "@/components/ui";

export const metadata = { title: "Alex" };

export default async function NewChatPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user } = await requireActor();
  if (!can(user.role, "alex.use")) return <Empty>Your role cannot use Alex.</Empty>;
  const store = await currentStore(sp.store);
  const status = alexStatus();
  return (
    <>
      <div className="mb-2 flex justify-end">
        <Link href="/alex/briefs" className={btn.ghost}>
          <BookOpen className="size-4" strokeWidth={1.75} aria-hidden="true" /> Briefs, memory &amp; usage
        </Link>
      </div>
      <AlexChat chat={alexChatAction} decide={alexDecideAction} conversationId={null} initialTurns={[]} store={store} ai={{ enabled: status.aiEnabled, label: modelLabel(status.model) }} userName={user.name} />
    </>
  );
}
