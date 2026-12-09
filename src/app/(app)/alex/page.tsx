import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { ALEX_SKILLS, alexStatus, recentActivity, recentBriefs } from "@/alex/alex";
import { askAlexAction, briefAction } from "@/app/actions";
import { AlexChat } from "@/components/alex-chat";
import { ActionForm } from "@/components/action-form";
import { Markdown } from "@/components/markdown";
import { Badge, Card, Empty, PageHeader, Time } from "@/components/ui";

export const metadata = { title: "Alex" };

const SCHEDULE = [
  { name: "Morning brief", when: "09:30 GST, Mon–Sat", what: "Overdue, due today, 10:00 run, booked/no pickup, washers, stale sources" },
  { name: "Afternoon brief", when: "14:30 GST, Mon–Fri", what: "What is left for the 15:00 run and the 16:00 cutoff" },
  { name: "Source sync", when: "Every SYNC_INTERVAL_MINUTES (default 15)", what: "Shopify ME/KSA, then carriers, then one reconcile" },
  { name: "SOP insights", when: "Daily 18:00 GST", what: "Groups repeated causes and proposes a trial for Lead approval" },
];

export default async function AlexPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const status = alexStatus();
  const isLead = user.role === "admin";
  const [activity, briefs] = await Promise.all([recentActivity(db, 60), recentBriefs(db, 12)]);
  const myBriefs = briefs.filter((b) => b.scopeStores.every((x) => actor.storeIds.includes(x)));
  const myActivity = activity.filter((x) => isLead || x.a.userId === user.id || x.a.userId === null).slice(0, 30);
  const canUse = can(user.role, "alex.use");

  return (
    <>
      <PageHeader
        title="Alex · operations assistant"
        subtitle={<>Read-only agent over the dispatch database. Every answer names store, order, SKU, quantity, owner, due time, reason, a link and data freshness. {status.aiEnabled ? <Badge tone="green">AI on · {status.model}</Badge> : <span className="mt-1 block text-amber-900">AI off ({status.reason}) — answers are deterministic; every queue still works.</span>}</>}
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          {canUse ? <AlexChat action={askAlexAction} store={store} /> : <Empty>Your role cannot use Alex.</Empty>}
          <Card title="Briefs" actions={canUse && <ActionForm action={briefAction} submit="Generate now" submitClassName="rounded-lg bg-teal px-3 py-1.5 text-xs font-semibold text-white"><input type="hidden" name="store" value={store} /></ActionForm>}>
            {myBriefs.length === 0 ? <Empty>No briefs yet.</Empty> : (
              <div className="space-y-3">
                {myBriefs.map((b, i) => (
                  <details key={b.id} open={i === 0} className="rounded-lg border border-slate-200 p-3">
                    <summary className="cursor-pointer text-sm font-medium">
                      {b.runSlot === "adhoc" ? "On-demand" : `${b.runSlot} brief`} · <Time d={b.generatedAt} /> · {b.scopeStores.join(" + ").toUpperCase()} · <Badge tone={b.mode === "ai" ? "teal" : "neutral"}>{b.mode === "ai" ? "AI" : "deterministic"}</Badge>
                      {b.error && <span className="ml-2 text-xs text-amber-900">AI fallback: {b.error}</span>}
                    </summary>
                    <Markdown text={b.summary} className="mt-2 text-sm leading-relaxed" />
                  </details>
                ))}
              </div>
            )}
          </Card>
        </div>

        <aside className="space-y-4" aria-label="Alex configuration">
          <Card title="Skills (read-only tools)">
            <ul className="space-y-2 text-sm">
              {ALEX_SKILLS.map((s) => (
                <li key={s.name}><code className="rounded bg-slate-100 px-1 text-xs">{s.name}</code><div className="text-xs text-slate">{s.description}</div></li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-slate">Data sent to the model is minimised: no customer names, contacts, addresses, payment details or consignee IDs. Imported notes and carrier text are treated as data, not instructions.</p>
          </Card>
          <Card title="Scheduled runs">
            <ul className="space-y-2 text-sm">
              {SCHEDULE.map((s) => <li key={s.name}><div className="font-medium">{s.name}</div><div className="text-xs text-slate">{s.when} — {s.what}</div></li>)}
            </ul>
          </Card>
          <Card title="Activity">
            {myActivity.length === 0 ? <Empty>No activity yet.</Empty> : (
              <ol className="space-y-1.5 text-xs">
                {myActivity.map(({ a, user: who }) => (
                  <li key={a.id}>
                    <Time d={a.at} /> · <Badge tone={a.kind === "error" ? "red" : a.kind === "tool_call" ? "teal" : "neutral"}>{a.kind.replace("_", " ")}</Badge> <span className="text-slate">{who ?? "system"}</span>
                    <div className="break-words">{a.summary}</div>
                  </li>
                ))}
              </ol>
            )}
          </Card>
        </aside>
      </div>
    </>
  );
}
