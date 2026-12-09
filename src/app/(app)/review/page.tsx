import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { currentStore } from "@/lib/view";
import { pendingEvidence, reviewCaseRows } from "@/services/queries";
import * as act from "@/app/actions";
import { CASE_TYPE_LABEL } from "@/lib/labels";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, PageHeader, SeverityBadge, StoreTag, Time, btn, cx } from "@/components/ui";

export const metadata = { title: "Review" };


export default async function ReviewPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const status = sp.status === "closed" ? "closed" : "open";
  const [rows, evidence] = await Promise.all([
    reviewCaseRows(db, actor, { store, status, type: sp.type || undefined, role: sp.role || undefined }),
    can(user.role, "evidence.review") ? pendingEvidence(db, actor) : Promise.resolve([]),
  ]);
  const now = new Date();
  const types = [...new Set(rows.map((r) => r.c.type))];
  const link = (over: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ status, type: sp.type, role: sp.role, ...over })) if (v) p.set(k, v);
    return `/review?${p}`;
  };

  return (
    <>
      <PageHeader title="Review cases" subtitle="Conflicts, missing evidence and carrier exceptions. Every case has an owner role, a due time and a next action; cases auto-close when verified evidence resolves them." />

      {evidence.length > 0 && (
        <Card title={`Evidence awaiting Lead review (${evidence.length})`} className="mb-4">
          <ul className="divide-y divide-slate-100">
            {evidence.map(({ e, by, orderNumber }) => (
              <li key={e.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
                <div className="min-w-0">
                  <span className="font-medium">{e.kind.replace(/_/g, " ")}</span> {orderNumber && <>· {orderNumber}</>} — {e.summary}
                  <div className="text-xs text-slate">by {by ?? "system"} · <Time d={e.submittedAt} />{e.externalUrl && <> · <a className="text-teal underline" href={e.externalUrl} target="_blank" rel="noreferrer noopener">link</a></>}</div>
                </div>
                {e.submittedBy === user.id ? (
                  <span className="text-xs text-slate">You submitted this — another Lead must review it</span>
                ) : (
                  <ActionForm action={act.reviewEvidenceAction} submit="Save decision" submitClassName={btn.small} className="flex flex-wrap items-center gap-2">
                    <input type="hidden" name="evidenceId" value={e.id} />
                    <select name="decision" className="rounded-md border border-slate-300 px-2 py-1 text-xs" aria-label="Decision"><option value="accepted">Accept</option><option value="rejected">Reject</option></select>
                    <input name="note" placeholder="Note" className="w-40 rounded-md border border-slate-300 px-2 py-1 text-xs" aria-label="Note" />
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {(["open", "closed"] as const).map((st) => (
          <Link key={st} href={link({ status: st })} aria-current={status === st ? "page" : undefined} className={cx("rounded-full px-3 py-1 text-xs font-medium ring-1", status === st ? "bg-ink text-white ring-ink" : "bg-white ring-slate-300")}>{st === "open" ? "Open" : "Closed"}</Link>
        ))}
        <span className="mx-2 text-slate-300" aria-hidden>|</span>
        {(["", "warehouse", "dispatch", "customer_service", "admin"] as const).map((r) => (
          <Link key={r || "any"} href={link({ role: r || undefined })} aria-current={(sp.role ?? "") === r ? "page" : undefined} className={cx("rounded-full px-3 py-1 text-xs font-medium ring-1", (sp.role ?? "") === r ? "bg-teal text-white ring-teal" : "bg-white ring-slate-300")}>{r ? ROLE_LABEL[r] : "Any owner"}</Link>
        ))}
      </div>
      {types.length > 1 && (
        <div className="mb-3 flex flex-wrap gap-1.5">
          <Link href={link({ type: undefined })} className={cx("rounded-md px-2 py-0.5 text-xs ring-1", !sp.type ? "bg-mist ring-mist" : "ring-slate-200")}>All types</Link>
          {types.map((t) => <Link key={t} href={link({ type: t })} className={cx("rounded-md px-2 py-0.5 text-xs ring-1", sp.type === t ? "bg-mist ring-mist" : "ring-slate-200")}>{CASE_TYPE_LABEL[t] ?? t}</Link>)}
        </div>
      )}

      <Card>
        {rows.length === 0 ? <Empty>No {status} cases.</Empty> : (
          <ul className="divide-y divide-slate-100">
            {rows.map(({ c, orderNumber, awb, ownerName }) => {
              const overdue = c.dueAt && c.dueAt < now && status === "open";
              return (
                <li key={c.id} className="grid gap-1 py-2.5 text-sm md:grid-cols-[1fr_auto] md:gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <SeverityBadge severity={c.severity} />
                      <Badge>{CASE_TYPE_LABEL[c.type] ?? c.type}</Badge>
                      {c.storeId && <StoreTag storeId={c.storeId} />}
                      <Link href={`/review/${c.id}`} className="font-medium text-teal hover:underline">#{c.caseNumber} {c.title}</Link>
                    </div>
                    <div className="mt-0.5 text-xs text-slate">
                      {orderNumber && <>Order {orderNumber} · </>}{awb && <>AWB {awb} · </>}opened <Time d={c.openedAt} />{c.nextAction && <> · next: {c.nextAction}</>}
                      {c.resolution && <> · {c.autoResolved ? "auto-resolved" : "resolved"}: {c.resolution}</>}
                    </div>
                  </div>
                  <div className="text-xs md:text-right">
                    <div className={overdue ? "font-semibold text-red-700" : "text-slate"}>{c.dueAt ? <>due <Time d={c.dueAt} /></> : "no due time"}{overdue && " · overdue"}</div>
                    <div>{ownerName ?? (c.ownerRole ? ROLE_LABEL[c.ownerRole] : "Unassigned")}</div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <p className="mt-2 text-xs text-slate">Need to correct a mapping? See <Link href="/sources#mappings" className="text-teal underline">carrier status mappings</Link>.</p>
    </>
  );
}
