import Link from "next/link";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { requestNow } from "@/services/board";
import { currentStore } from "@/lib/view";
import { pendingEvidence, reviewCaseRows } from "@/services/queries";
import * as act from "@/app/actions";
import { CASE_TYPE_LABEL } from "@/lib/labels";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, Empty, PageHeader, SeverityBadge, StoreTag, Time, btn, cx, input, link as linkCls } from "@/components/ui";

export const metadata = { title: "Review" };

/* Segmented filter control (same look as the shell's store switcher). */
const seg = "flex flex-wrap rounded-lg bg-chip p-0.5";
const segItem = (on: boolean) => cx("rounded-md px-2.5 py-1 text-xs font-semibold transition-colors", on ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink");
const chip = (on: boolean) => cx("rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors", on ? "border-accent-line bg-accent-soft text-accent-dark" : "border-line bg-surface text-ink-3 hover:bg-pane");


export default async function ReviewPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const { user, actor } = await requireActor();
  const store = await currentStore(sp.store);
  const db = getDb();
  const status = sp.status === "closed" ? "closed" : "open";
  const now = requestNow();
  const [rows, evidence] = await Promise.all([
    reviewCaseRows(db, actor, { store, status, type: sp.type || undefined, role: sp.role || undefined }, now),
    can(user.role, "evidence.review") ? pendingEvidence(db, actor, now) : Promise.resolve([]),
  ]);
  const types = [...new Set(rows.map((r) => r.c.type))];
  const link = (over: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ status, type: sp.type, role: sp.role, ...over })) if (v) p.set(k, v);
    return `/review?${p}`;
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Review cases" subtitle="Conflicts, missing evidence and carrier exceptions. Every case has an owner role, a due time and a next action; cases auto-close when verified evidence resolves them." />

      {evidence.length > 0 && (
        <Card title={`Evidence awaiting review (${evidence.length})`} flush>
          <ul className="divide-y divide-line-2">
            {evidence.map(({ e, by, orderNumber }) => (
              <li key={e.id} className="flex flex-wrap items-start justify-between gap-3 px-5 py-3 text-sm">
                <div className="min-w-0">
                  <span className="font-medium text-ink">{e.kind.replace(/_/g, " ")}</span> {orderNumber && <>· <span className="font-mono text-[13px]">{orderNumber}</span></>} — {e.summary}
                  <div className="mt-0.5 text-xs text-muted">by {by ?? "system"} · <Time d={e.submittedAt} />{e.externalUrl && <> · <a className={linkCls} href={e.externalUrl} target="_blank" rel="noreferrer noopener">link</a></>}</div>
                </div>
                {e.submittedBy === user.id ? (
                  <span className="text-xs text-muted">You submitted this — someone else must review it</span>
                ) : (
                  <ActionForm action={act.reviewEvidenceAction} submit="Save decision" submitClassName={btn.small} className="flex flex-wrap items-center gap-2">
                    <input type="hidden" name="evidenceId" value={e.id} />
                    <select name="decision" className={cx(input, "w-auto py-1 text-xs")} aria-label="Decision"><option value="accepted">Accept</option><option value="rejected">Reject</option></select>
                    <input name="note" placeholder="Note" className={cx(input, "w-40 py-1 text-xs")} aria-label="Note" />
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <nav aria-label="Case status" className={seg}>
            {(["open", "closed"] as const).map((st) => (
              <Link key={st} href={link({ status: st })} aria-current={status === st ? "page" : undefined} className={segItem(status === st)}>{st === "open" ? "Open" : "Closed"}</Link>
            ))}
          </nav>
          <nav aria-label="Owner role" className={seg}>
            {(["", "warehouse", "dispatch", "customer_service", "ops_manager", "admin"] as const).map((r) => (
              <Link key={r || "any"} href={link({ role: r || undefined })} aria-current={(sp.role ?? "") === r ? "page" : undefined} className={segItem((sp.role ?? "") === r)}>{r ? ROLE_LABEL[r] : "Any owner"}</Link>
            ))}
          </nav>
        </div>
        {types.length > 1 && (
          <div className="flex flex-wrap gap-1.5">
            <Link href={link({ type: undefined })} className={chip(!sp.type)}>All types</Link>
            {types.map((t) => <Link key={t} href={link({ type: t })} className={chip(sp.type === t)}>{CASE_TYPE_LABEL[t] ?? t}</Link>)}
          </div>
        )}

        <Card flush>
          {rows.length === 0 ? <div className="p-5"><Empty>No {status} cases.</Empty></div> : (
            <ul className="divide-y divide-line-2">
              {rows.map(({ c, orderNumber, awb, ownerName }) => {
                const overdue = c.dueAt && c.dueAt < now && status === "open";
                return (
                  <li key={c.id} className="grid gap-1.5 px-5 py-3 text-sm hover:bg-pane md:grid-cols-[1fr_auto] md:gap-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <SeverityBadge severity={c.severity} />
                        <Badge>{CASE_TYPE_LABEL[c.type] ?? c.type}</Badge>
                        {c.storeId && <StoreTag storeId={c.storeId} />}
                        <Link href={`/review/${c.id}`} className={cx(linkCls, "min-w-0 break-words")}><span className="font-mono text-[13px]">#{c.caseNumber}</span> {c.title}</Link>
                      </div>
                      <div className="mt-1 break-words text-xs text-muted">
                        {orderNumber && <>Order <span className="font-mono">{orderNumber}</span> · </>}{awb && <>AWB <span className="font-mono">{awb}</span> · </>}opened <Time d={c.openedAt} />{c.nextAction && <> · next: {c.nextAction}</>}
                        {c.resolution && <> · {c.autoResolved ? "auto-resolved" : "resolved"}: {c.resolution}</>}
                      </div>
                    </div>
                    <div className="text-xs md:text-right">
                      <div className={overdue ? "font-semibold text-[#a1231f]" : "text-muted"}>{c.dueAt ? <>due <Time d={c.dueAt} /></> : "no due time"}{overdue && " · overdue"}</div>
                      <div className="text-ink-3">{ownerName ?? (c.ownerRole ? ROLE_LABEL[c.ownerRole] : "Unassigned")}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        <p className="text-xs text-muted">Need to correct a mapping? See <Link href="/sources#mappings" className={linkCls}>carrier status mappings</Link>.</p>
      </div>
    </div>
  );
}
