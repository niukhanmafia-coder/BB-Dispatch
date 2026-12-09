import Link from "next/link";
import type { ObligationStatus } from "@/db/schema";
import { STATUS_LABEL } from "@/domain/status";
import { formatInZone } from "@/domain/time";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

type Tone = "neutral" | "teal" | "red" | "amber" | "green" | "violet" | "dark";
const TONE: Record<Tone, string> = {
  neutral: "bg-slate-100 text-slate-700 ring-slate-300",
  teal: "bg-cyan-50 text-teal-dark ring-cyan-200",
  red: "bg-red-50 text-red-800 ring-red-200",
  amber: "bg-amber-50 text-amber-900 ring-amber-200",
  green: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  violet: "bg-violet-50 text-violet-800 ring-violet-200",
  dark: "bg-ink text-white ring-ink",
};

export function Badge({ tone = "neutral", children, title }: { tone?: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset", TONE[tone])}>
      {children}
    </span>
  );
}

const STATUS_TONE: Record<ObligationStatus, Tone> = {
  ready: "teal",
  booked_no_pickup: "amber",
  blocked: "neutral",
  on_hold: "violet",
  preorder: "violet",
  needs_review: "red",
  carrier_exception: "red",
  handed_over: "green",
  delivered: "green",
  canceled_refunded: "neutral",
};
const STATUS_ICON: Record<ObligationStatus, string> = {
  ready: "●",
  booked_no_pickup: "◐",
  blocked: "■",
  on_hold: "❚❚",
  preorder: "◷",
  needs_review: "!",
  carrier_exception: "!",
  handed_over: "✓",
  delivered: "✓✓",
  canceled_refunded: "–",
};
/** Status is always a text label (icon is decorative), never colour alone. */
export function StatusBadge({ status }: { status: ObligationStatus }) {
  return (
    <Badge tone={STATUS_TONE[status]}>
      <span aria-hidden="true">{STATUS_ICON[status]}</span>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

export function SeverityBadge({ severity }: { severity: string }) {
  return <Badge tone={severity === "high" ? "red" : severity === "medium" ? "amber" : "neutral"}>{severity === "high" ? "High" : severity === "medium" ? "Medium" : "Low"}</Badge>;
}

export function Card({ title, actions, children, className, id }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={cx("min-w-0 rounded-xl border border-slate-200 bg-white shadow-sm", className)} aria-label={typeof title === "string" ? title : undefined}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          {title && <h2 className="text-sm font-semibold text-ink">{title}</h2>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-slate">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function StatTile({ label, value, sub, href, tone = "neutral", hint }: { label: string; value: number | string; sub?: string; href?: string; tone?: "neutral" | "red" | "amber" | "teal" | "green" | "violet"; hint?: string }) {
  const bar = { neutral: "bg-slate-300", red: "bg-red-600", amber: "bg-amber-500", teal: "bg-teal", green: "bg-emerald-600", violet: "bg-violet-500" }[tone];
  const body = (
    <div className="relative h-full overflow-hidden rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-teal">
      <span aria-hidden="true" className={cx("absolute inset-y-0 left-0 w-1", bar)} />
      <div className="text-xs font-medium uppercase tracking-wide text-slate">{label}</div>
      <div className="tabular mt-1 text-3xl font-semibold text-ink">{value}</div>
      {sub && <div className="tabular mt-1 text-xs text-slate">{sub}</div>}
      {hint && <div className="mt-1 text-xs text-slate">{hint}</div>}
    </div>
  );
  return href ? (
    <Link href={href} className="block h-full rounded-xl" aria-label={`${label}: ${value}${sub ? `, ${sub}` : ""}. Open list`}>
      {body}
    </Link>
  ) : (
    body
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate">{children}</p>;
}

export function Time({ d, withDate = true }: { d: Date | null | undefined; withDate?: boolean }) {
  if (!d) return <span className="text-slate">—</span>;
  return (
    <time dateTime={d.toISOString()} className="tabular whitespace-nowrap">
      {formatInZone(d, "Asia/Dubai", { withDate })}
    </time>
  );
}

export function StoreTag({ storeId }: { storeId: string }) {
  return <Badge tone={storeId === "me" ? "teal" : "dark"}>{storeId.toUpperCase()}</Badge>;
}

export function FreshPill({ label, title }: { label: string; title?: string }) {
  const tone: Tone = label === "Live" ? "green" : label === "Demo" ? "teal" : label === "Stale" || label === "Coverage incomplete" ? "amber" : label === "Error" ? "red" : "neutral";
  return (
    <Badge tone={tone} title={title}>
      {label}
    </Badge>
  );
}

export function DueBadge({ dueBy, now }: { dueBy: Date | null; now: Date }) {
  if (!dueBy) return <span className="text-xs text-slate">No deadline</span>;
  const overdue = dueBy < now;
  return (
    <span className={cx("inline-flex flex-col", overdue && "text-red-800")}>
      {overdue && <span className="text-xs font-semibold">Overdue</span>}
      <Time d={dueBy} />
    </span>
  );
}

export function KV({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
      {items.map(([k, v]) => (
        <div key={k} className="flex min-w-0 justify-between gap-3 border-b border-slate-100 py-1 sm:block sm:border-0 sm:py-0">
          <dt className="text-slate">{k}</dt>
          <dd className="min-w-0 break-words text-right font-medium text-ink sm:text-left">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export const btn = {
  primary: "inline-flex items-center justify-center gap-1 rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:bg-teal-dark disabled:opacity-50",
  secondary: "inline-flex items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-ink hover:border-teal hover:text-teal-dark disabled:opacity-50",
  danger: "inline-flex items-center justify-center gap-1 rounded-lg border border-red-300 bg-white px-3 py-2 text-sm font-medium text-red-800 hover:bg-red-50",
  small: "inline-flex items-center justify-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-ink hover:border-teal",
};
export const input = "block w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-teal";
export const label = "block text-xs font-medium text-slate";

export function Forbidden({ what }: { what: string }) {
  return (
    <div role="alert" className="rounded-xl bg-white p-6 text-sm shadow-sm ring-1 ring-slate-200">
      <h1 className="text-lg font-semibold">Not permitted</h1>
      <p className="mt-1 text-slate">Your role cannot {what}. Ask the Logistics Lead if you need access.</p>
    </div>
  );
}
