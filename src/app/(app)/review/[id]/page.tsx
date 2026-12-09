import Link from "next/link";
import { notFound } from "next/navigation";
import { requireActor } from "@/auth/actor";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { getDb } from "@/db/client";
import { assignableUsers, caseDetail } from "@/services/queries";
import { CASE_TYPE_LABEL } from "@/lib/labels";
import { formatInZone } from "@/domain/time";
import * as act from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { Badge, Card, KV, PageHeader, SeverityBadge, StoreTag, Time, btn, input, label, link } from "@/components/ui";

export const metadata = { title: "Review case" };

const subhead = "mt-5 border-t border-line-2 pt-4 text-[13px] font-semibold text-ink";

type Candidate = { store: string; order: string; orderId: string };

export default async function CasePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const { user, actor } = await requireActor();
  const db = getDb();
  const d = await caseDetail(db, actor, id);
  if (!d) notFound();
  const c = d.c;
  const details = c.details as Record<string, unknown>;
  const candidates = (Array.isArray(details.candidates) ? details.candidates : []) as Candidate[];
  const users = await assignableUsers(db, c.storeId ? [c.storeId] : []);
  const open = c.status === "open" || c.status === "in_progress";
  const matchable = ["orphan_parcel", "ambiguous_reference", "awb_order_conflict"].includes(c.type) && c.parcelId && can(user.role, "parcel.match");
  const scalar = Object.entries(details).filter(([k, v]) => k !== "candidates" && (typeof v !== "object" || v === null));

  return (
    <div className="space-y-6">
      <PageHeader
        title={`Case #${c.caseNumber}`}
        subtitle={<span className="flex flex-wrap items-center gap-2"><SeverityBadge severity={c.severity} /><Badge>{CASE_TYPE_LABEL[c.type] ?? c.type}</Badge>{c.storeId && <StoreTag storeId={c.storeId} />}<Badge tone={open ? "amber" : "green"}>{c.status.replace("_", " ")}</Badge></span>}
        actions={<Link href="/review" className={btn.secondary}>← Review</Link>}
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title={c.title} className="lg:col-span-2">
          <KV
            items={[
              ["Order", c.orderId ? <Link key="o" href={`/orders/${c.orderId}`} className={`${link} font-mono`}>{d.orderNumber}</Link> : "—"],
              ["AWB", d.awb ? <span key="awb" className="font-mono">{d.awb}</span> : "—"],
              ["Opened", <Time key="op" d={c.openedAt} />],
              ["Last seen by reconcile", <Time key="ls" d={c.lastSeenAt} />],
              ["Due", <Time key="du" d={c.dueAt} />],
              ["Owner", d.ownerName ?? (c.ownerRole ? `${ROLE_LABEL[c.ownerRole]} (role)` : "Unassigned")],
              ["Next action", c.nextAction ?? "—"],
              ...(c.resolution ? ([["Resolution", `${c.autoResolved ? "Auto: " : ""}${c.resolution}`]] as [string, React.ReactNode][]) : []),
            ]}
          />
          {scalar.length > 0 && (
            <>
              <h3 className={subhead}>Details</h3>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
                {scalar.map(([k, v]) => (
                  <div key={k} className="contents"><dt className="text-muted">{k.replace(/([A-Z])/g, " $1").toLowerCase()}</dt><dd className="min-w-0 break-words text-ink">{String(v ?? "—")}</dd></div>
                ))}
              </dl>
            </>
          )}
          {candidates.length > 0 && (
            <>
              <h3 className={subhead}>Candidate orders</h3>
              <ul className="mt-2 space-y-1.5 text-sm">
                {candidates.map((x) => <li key={x.orderId} className="flex items-center gap-2"><StoreTag storeId={x.store} /> <Link href={`/orders/${x.orderId}`} className={`${link} font-mono text-[13px]`}>{x.order}</Link></li>)}
              </ul>
            </>
          )}
        </Card>

        <div className="min-w-0 space-y-4">
          {open && matchable && (
            <Card title="Match this parcel">
              <ActionForm action={act.manualMatchAction} submit="Save match" submitClassName={btn.primary} className="space-y-3">
                <input type="hidden" name="parcelId" value={c.parcelId!} />
                <div className="space-y-1">
                  <label className={label} htmlFor="mm-order">Order</label>
                  <select id="mm-order" name="orderId" className={input}>
                    {candidates.map((x) => <option key={x.orderId} value={x.orderId}>{x.store.toUpperCase()} {x.order}</option>)}
                    <option value="">None — mark reference only (not a Brezza dispatch)</option>
                  </select>
                </div>
                <label className="flex items-center gap-2 text-xs text-ink-3"><input type="checkbox" name="referenceOnly" value="1" className="accent-accent" /> Reference only (exclude from counts)</label>
                <div className="space-y-1"><label className={label} htmlFor="mm-reason">Reason</label><input id="mm-reason" name="reason" required className={input} placeholder="Checked packing list and airway bill" /></div>
                {candidates.length === 0 && <p className="text-xs text-muted">No exact-identifier candidates. Search the order from the top bar, then open it to record packing against this AWB, or mark the parcel reference only.</p>}
              </ActionForm>
            </Card>
          )}
          {open && can(user.role, "case.assign") && (
            <Card title="Assign">
              <ActionForm action={act.assignCaseAction} submit="Save" submitClassName={btn.primary} className="space-y-2">
                <input type="hidden" name="caseId" value={c.id} />
                <select name="ownerUserId" defaultValue={c.ownerUserId ?? ""} className={input} aria-label="Owner">
                  <option value="">Unassigned (role queue)</option>
                  {users.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABEL[u.role]}</option>)}
                </select>
                <input name="nextAction" defaultValue={c.nextAction ?? ""} placeholder="Next action" className={input} aria-label="Next action" />
              </ActionForm>
            </Card>
          )}
          {open && can(user.role, "case.resolve") && (
            <Card title="Close case">
              <ActionForm action={act.resolveCaseAction} submit="Close case" submitClassName={btn.primary} className="space-y-2">
                <input type="hidden" name="caseId" value={c.id} />
                <textarea name="resolution" required rows={3} className={input} placeholder="What was checked and why this is resolved" aria-label="Resolution" />
                <label className="flex items-center gap-2 text-xs text-ink-3"><input type="checkbox" name="dismiss" value="1" className="accent-accent" /> Dismiss (not a real issue)</label>
                <p className="text-xs text-muted">If the underlying condition is still detected, reconcile will reopen it.</p>
              </ActionForm>
            </Card>
          )}
        </div>
      </div>

      <Card title="History">
        {d.history.length === 0 ? <p className="text-sm text-muted">No changes yet.</p> : (
          <ol className="divide-y divide-line-2 text-xs">
            {d.history.map((a) => (
              <li key={a.id} className="flex flex-wrap gap-x-2 gap-y-0.5 py-1.5 first:pt-0 last:pb-0"><span className="tabular font-mono text-[11.5px] text-subtle">{formatInZone(a.at)}</span><span className="font-medium text-ink">{a.actorLabel}</span><span className="text-ink-3">{a.action.replace(/_/g, " ")}</span>{a.reason && <span className="text-muted">“{a.reason}”</span>}</li>
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}
