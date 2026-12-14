import { requireActor } from "@/auth/actor";
import { can } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { ALEX_SKILLS, alexStatus, recentActivity, recentBriefs } from "@/alex/alex";
import { aiConfig, budgetStatus, modelLabel } from "@/alex/config";
import { ACTIONS } from "@/alex/actions";
import { listNotes, memoryStatus, tencentHealth } from "@/alex/memory";
import { briefAction, forgetNoteAction } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Markdown } from "@/components/markdown";
import { Badge, Card, Empty, Forbidden, PageHeader, Time, btn } from "@/components/ui";

export const metadata = { title: "Alex · briefs & memory" };
// Server actions from this page (Alex chat, confirming an Alex action such as "Retry source
// sync" — a time-budgeted sync of ~35 s — or generating a brief) run in this page's function.
export const maxDuration = 60;

const SCHEDULE = [
  { name: "Morning brief", when: "09:30 GST, Mon–Sat", what: "Overdue, due today, 10:00 run, booked/no pickup, washers, stale sources" },
  { name: "Afternoon brief", when: "14:30 GST, Mon–Fri", what: "What is left for the 15:00 run and the 16:00 cutoff" },
  { name: "Source sync", when: "Every SYNC_INTERVAL_MINUTES (default 15) or the cron tick", what: "Shopify ME/KSA, then carriers, then one reconcile" },
  { name: "SOP insights", when: "Daily 18:00 GST", what: "Groups repeated causes and proposes a trial for Admin / Owner approval" },
];

const usd = (n: number) => `$${n.toFixed(2)}`;

export default async function AlexBriefsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  if (!can(user.role, "alex.use")) return <Forbidden what="use Alex" />;
  const store = await currentStore(sp.store);
  const db = getDb();
  const status = alexStatus();
  const cfg = aiConfig();
  const isLead = user.role === "admin";
  const canUse = can(user.role, "alex.use");
  const mem = memoryStatus();
  const [activity, briefs, budget, notes, tencent] = await Promise.all([recentActivity(db, actor, 60), recentBriefs(db, actor, 12), budgetStatus(db, user.id), listNotes(db, actor, 50), mem.tencent.configured ? tencentHealth() : Promise.resolve(null)]);
  const myBriefs = briefs.filter((b) => b.scopeStores.every((x) => actor.storeIds.includes(x)));
  const myActivity = activity.filter((x) => isLead || x.a.userId === user.id || x.a.userId === null).slice(0, 30);
  const pct = budget.monthlyUsd > 0 ? Math.min(100, (budget.monthUsd / budget.monthlyUsd) * 100) : 100;

  return (
    <>
      <PageHeader
        title="Briefs, memory & usage"
        subtitle={<>Alex answers from live dispatch data and proposes changes you confirm. {status.aiEnabled ? <Badge tone="green">AI on · {modelLabel(status.model)}</Badge> : <span className="text-amber-900">AI off ({status.reason}) — answers are rule-based; every queue still works.</span>}</>}
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          <Card title="AI budget (Claude Sonnet only)">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="tabular font-display text-[36px] font-medium leading-none">{usd(budget.monthUsd)}</div>
                <div className="mt-1 text-xs text-muted">spent this month of {usd(budget.monthlyUsd)}</div>
              </div>
              <dl className="tabular grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                <dt className="text-muted">Today (all users)</dt>
                <dd>{usd(budget.dayUsd)} / {usd(budget.dailyUsd)}</dd>
                <dt className="text-muted">Today (you)</dt>
                <dd>{usd(budget.userDayUsd)} / {usd(budget.userDailyUsd)}</dd>
                <dt className="text-muted">Model</dt>
                <dd className="font-mono text-xs leading-5">{cfg.model}</dd>
              </dl>
            </div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-chip" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label="Monthly AI budget used">
              <div className={`h-full rounded-full ${pct >= 90 ? "bg-red-600" : pct >= 70 ? "bg-amber-500" : "bg-ink"}`} style={{ width: `${pct}%` }} />
            </div>
            {budget.blocked && <p className="mt-3 text-sm text-amber-900">{budget.blocked}. Alex answers rule-based until it resets.</p>}
            <p className="mt-3 text-xs text-muted">Every model call is costed at Sonnet prices and logged. Limits: ALEX_MONTHLY_BUDGET_USD, ALEX_DAILY_BUDGET_USD, ALEX_USER_DAILY_BUDGET_USD. Also set a spend limit in the Anthropic Console.</p>
          </Card>

          <Card title="Briefs" actions={canUse && <ActionForm action={briefAction} submit="Generate now" submitClassName={btn.primary}><input type="hidden" name="store" value={store} /></ActionForm>}>
            {myBriefs.length === 0 ? <Empty>No briefs yet.</Empty> : (
              <div className="space-y-3">
                {myBriefs.map((b, i) => (
                  <details key={b.id} open={i === 0} className="rounded-lg border border-line p-3">
                    <summary className="cursor-pointer text-sm font-medium">
                      {b.runSlot === "adhoc" ? "On-demand" : `${b.runSlot} brief`} · <Time d={b.generatedAt} /> · {b.scopeStores.join(" + ").toUpperCase()} · <Badge tone={b.mode === "ai" ? "violet" : "neutral"}>{b.mode === "ai" ? "AI" : "rule-based"}</Badge>
                      {b.error && <span className="ml-2 text-xs text-amber-900">AI fallback: {b.error}</span>}
                    </summary>
                    <Markdown text={b.summary} className="mt-2 text-sm leading-relaxed [&_a]:text-link" />
                  </details>
                ))}
              </div>
            )}
          </Card>

          <Card title="Memory">
            <ul className="mb-4 space-y-1.5 text-sm">
              <li className="flex flex-wrap items-center gap-2"><Badge tone="green">On</Badge> Built-in memory — every chat is kept; Alex searches earlier chats and saved notes before answering.</li>
              <li className="flex flex-wrap items-center gap-2">
                {mem.tencent.configured ? <Badge tone={tencent?.ok ? "green" : "red"}>{tencent?.ok ? "Connected" : "Error"}</Badge> : <Badge tone="neutral">Not connected</Badge>}
                TencentDB Agent Memory{mem.tencent.configured ? ` (${mem.tencent.host})` : ""} — long-term layered memory (facts, scenarios, persona).
                {mem.tencent.configured && tencent && !tencent.ok && <span className="text-xs text-[#a1231f]">{tencent.detail}</span>}
              </li>
            </ul>
            {notes.length === 0 ? <Empty>No saved notes yet. Tell Alex “remember that…” to save one.</Empty> : (
              <ul className="divide-y divide-line-2 rounded-lg border border-line">
                {notes.map((n) => (
                  <li key={n.id} className="flex items-start justify-between gap-3 px-3 py-2.5 text-sm">
                    <div className="min-w-0">
                      <div className="break-words">{n.content}</div>
                      <div className="mt-0.5 text-xs text-muted"><Time d={n.createdAt} /> · {n.scope === "team" ? "team note" : "your note"}</div>
                    </div>
                    {(n.userId === user.id || isLead) && (
                      <ActionForm action={forgetNoteAction} submit="Forget" submitClassName={btn.small} confirm="Forget this note?">
                        <input type="hidden" name="id" value={n.id} />
                      </ActionForm>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <aside className="space-y-4" aria-label="Alex configuration">
          <Card title="What Alex can read">
            <ul className="space-y-2 text-sm">
              {ALEX_SKILLS.map((s) => (
                <li key={s.name}><code className="rounded bg-chip px-1 font-mono text-xs">{s.name}</code><div className="text-xs text-muted">{s.description}</div></li>
              ))}
            </ul>
          </Card>
          <Card title="What Alex can propose">
            <ul className="space-y-1.5 text-sm">
              {ACTIONS.map((a) => (
                <li key={a.kind} className="flex items-center justify-between gap-2">
                  <span>{a.title}</span>
                  {can(user.role, a.permission) ? <Badge tone="green">you can confirm</Badge> : <Badge tone="neutral">not your role</Badge>}
                </li>
              ))}
            </ul>
            <p className="mt-3 text-xs text-muted">Every proposal waits for your Confirm, runs with your permissions and is audited as “via Alex”. Alex never books or cancels AWBs, fulfills Shopify orders, changes inventory, refunds or messages anyone. Data sent to the model is minimised: no customer names, contacts, addresses, payment details or consignee IDs.</p>
          </Card>
          <Card title="Scheduled runs">
            <ul className="space-y-2 text-sm">
              {SCHEDULE.map((s) => <li key={s.name}><div className="font-medium">{s.name}</div><div className="text-xs text-muted">{s.when} — {s.what}</div></li>)}
            </ul>
          </Card>
          <Card title="Activity">
            {myActivity.length === 0 ? <Empty>No activity yet.</Empty> : (
              <ol className="space-y-1.5 text-xs">
                {myActivity.map(({ a, user: who }) => (
                  <li key={a.id}>
                    <Time d={a.at} /> · <Badge tone={a.kind === "error" ? "red" : a.kind === "action" ? "violet" : a.kind === "tool_call" ? "blue" : "neutral"}>{a.kind.replace("_", " ")}</Badge> <span className="text-muted">{who ?? "system"}</span>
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
