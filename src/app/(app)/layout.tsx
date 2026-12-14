import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { requireUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import * as s from "@/db/schema";
import { Shell } from "@/components/shell";
import { age } from "@/components/ui";
import { alexStatus } from "@/alex/alex";
import { modelLabel } from "@/alex/config";
import { formatInZone } from "@/domain/time";
import { isDemoMode, isEmbeddedDemoDb } from "@/lib/demo";
import { appVersion } from "@/lib/version";
import { currentStore } from "@/lib/view";
import { caseInWindow, queueCount, sourcesStatus } from "@/services/queries";
import { needsActionCount, requestNow } from "@/services/board";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const db = getDb();
  const store = await currentStore();
  const actor = toActor(user);
  const canChat = can(user.role, "alex.use");
  const reqNow = requestNow();
  const [sources, overdue, [review], convs, needsAction] = await Promise.all([
    sourcesStatus(db),
    queueCount(db, actor, { store, bucket: "overdue" }, reqNow),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.reviewCases)
      .where(and(inArray(s.reviewCases.status, ["open", "in_progress"]), or(inArray(s.reviewCases.storeId, user.storeIds), sql`${s.reviewCases.storeId} is null`), caseInWindow(reqNow))),
    canChat
      ? db
          .select({ id: s.alexConversations.id, title: s.alexConversations.title, at: s.alexConversations.lastMessageAt })
          .from(s.alexConversations)
          .where(eq(s.alexConversations.userId, user.id))
          .orderBy(desc(s.alexConversations.lastMessageAt))
          .limit(30)
      : Promise.resolve(null),
    needsActionCount(db, actor, store, reqNow),
  ]);
  const external = sources.filter((x) => x.kind !== "warehouse");
  const problems = external.filter((x) => !["Live", "Demo"].includes(x.fresh.label)).map((x) => `${x.label}: ${x.fresh.label}`);
  const last = external.map((x) => x.lastSuccessAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
  const ai = alexStatus();
  const now = requestNow();
  return (
    <Shell
      user={user}
      store={store}
      demo={isDemoMode()}
      embeddedDb={isEmbeddedDemoDb()}
      counts={{ review: review.n, overdue: overdue.lines, needsAction }}
      chats={convs ? convs.map((c) => ({ id: c.id, title: c.title, age: age(c.at, now) })) : null}
      status={{
        sourcesOk: external.length - problems.length,
        sourcesTotal: external.length,
        problems,
        lastSync: last ? formatInZone(last, "Asia/Dubai", { withDate: false }) : null,
        ai: ai.aiEnabled ? modelLabel(ai.model) : "rule-based",
        version: appVersion(),
      }}
    >
      {children}
    </Shell>
  );
}
