import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { Forbidden, PageHeader, age } from "@/components/ui";
import { ChatView, type ChatActiveView, type ChatThreadView } from "@/components/chat/chat-view";
import { hookNotice } from "@/components/chat/chat-rules";
import { ValidationError } from "@/services/actor";
import { appBaseUrl, openclawConfig } from "@/services/openclaw";
import { listMessages, listThreads } from "@/services/openclaw-chat";

export const metadata = { title: "Chat with ALEX" };

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function ownOrigin(): string[] {
  try {
    return [new URL(appBaseUrl()).origin];
  } catch {
    return [];
  }
}

/**
 * Chat with ALEX (docs/PIVOT.md): each person's own conversations with ALEX (OpenClaw).
 * openclaw.send: Admin and Operations Specialist. ALEX's replies are DATA and are shown as
 * plain text (components/chat/chat-view.tsx).
 */
export default async function ChatPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { user, actor } = await requireActor();
  if (!can(user.role, "openclaw.send")) return <Forbidden what="chat with ALEX" />;
  const sp = await searchParams;
  const t = typeof sp.t === "string" && UUID.test(sp.t) ? sp.t.toLowerCase() : null;
  const db = getDb();
  const now = new Date();

  const threads = await listThreads(db, actor, { limit: 50 });
  let active: ChatActiveView | null = null;
  let missing = typeof sp.t === "string" && sp.t !== "" && !t;
  if (t) {
    try {
      const r = await listMessages(db, actor, { threadId: t });
      active = {
        thread: r.thread,
        waitingForAlex: r.waitingForAlex,
        messages: r.messages.map((m) => ({ id: m.id, role: m.role, body: m.body, author: m.author, createdAt: m.createdAt.toISOString(), notifyStatus: m.notifyStatus, notifyError: m.notifyError })),
      };
    } catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      missing = true;
    }
  }

  const threadViews: ChatThreadView[] = threads.map((x) => ({
    id: x.id,
    code: x.code,
    title: x.title,
    updatedText: age(x.updatedAt, now),
    updatedIso: x.updatedAt.toISOString(),
    lastPreview: x.lastPreview,
    lastRole: x.lastRole,
    waitingForAlex: x.waitingForAlex,
  }));

  return (
    <>
      <PageHeader
        title="Chat with ALEX"
        subtitle={<>Ask ALEX, the team&apos;s operations agent, about orders, AWBs and task cards. Only you see your conversations. Times are Gulf time (GST).</>}
      />
      <ChatView threads={threadViews} active={active} notice={hookNotice(openclawConfig().mode)} origins={ownOrigin()} missing={missing} />
    </>
  );
}
