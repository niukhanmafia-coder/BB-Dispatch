import { and, inArray, or, sql } from "drizzle-orm";
import { requireUser } from "@/auth/session";
import { toActor } from "@/auth/actor";
import { getDb } from "@/db/client";
import * as s from "@/db/schema";
import { Shell } from "@/components/shell";
import { isDemoMode } from "@/lib/demo";
import { currentStore } from "@/lib/view";
import { queueCount, sourcesStatus } from "@/services/queries";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const db = getDb();
  const store = await currentStore();
  const actor = toActor(user);
  const [sources, overdue, [review]] = await Promise.all([
    sourcesStatus(db),
    queueCount(db, actor, { store, bucket: "overdue" }),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(s.reviewCases)
      .where(and(inArray(s.reviewCases.status, ["open", "in_progress"]), or(inArray(s.reviewCases.storeId, user.storeIds), sql`${s.reviewCases.storeId} is null`))),
  ]);
  return (
    <Shell user={user} store={store} demo={isDemoMode()} sources={sources.filter((x) => x.kind !== "warehouse")} counts={{ review: review.n, overdue: overdue.lines }}>
      {children}
    </Shell>
  );
}
