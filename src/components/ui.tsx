import Link from "next/link";
import type { ObligationStatus } from "@/db/schema";
import { STATUS_LABEL } from "@/domain/status";
import { formatInZone } from "@/domain/time";

/*
 * Shared UI primitives. Visual rules live in docs/DESIGN.md — use these instead of
 * hand-rolled classes so every screen reads as one system.
 */

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

export type Tone = "neutral" | "teal" | "blue" | "red" | "amber" | "green" | "violet" | "dark";
export const TONE: Record<Tone, string> = {
  neutral: "bg-chip text-ink-3",
  teal: "bg-[#e2f4f1] text-[#0f625a]",
  blue: "bg-[#eef1fd] text-[#2a41ad]",
  red: "bg-[#fdecec] text-[#a1231f]",
  amber: "bg-[#fdf3dc] text-[#8a5300]",
  green: "bg-[#e6f6ec] text-[#17663a]",
  violet: "bg-accent-soft text-accent-dark",
  dark: "bg-ink text-white",
};

export function Badge({ tone = "neutral", children, title }: { tone?: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium leading-5", TONE[tone])}>
      {children}
    </span>
  );
}

/** Small count bubble (nav items, group headers). */
export function Count({ n, tone = "violet", label }: { n: number; tone?: "violet" | "red" | "neutral"; label?: string }) {
  const t = { violet: "bg-accent-soft text-accent-dark", red: "bg-[#fdecec] text-[#a1231f]", neutral: "bg-chip text-ink-3" }[tone];
  return (
    <span className={cx("tabular inline-flex min-w-[22px] items-center justify-center rounded-full px-1.5 text-[11.5px] font-semibold leading-[22px]", t)}>
      {n}
      {label && <span className="sr-only"> {label}</span>}
    </span>
  );
}

const STATUS_TONE: Record<ObligationStatus, Tone> = {
  ready: "blue",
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
      <span aria-hidden="true" className="text-[10px]">
        {STATUS_ICON[status]}
      </span>
      {STATUS_LABEL[status]}
    </Badge>
  );
}

export function SeverityBadge({ severity }: { severity: string }) {
  return <Badge tone={severity === "high" ? "red" : severity === "medium" ? "amber" : "neutral"}>{severity === "high" ? "High" : severity === "medium" ? "Medium" : "Low"}</Badge>;
}

export function Card({ title, actions, children, className, id, flush }: { title?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string; id?: string; flush?: boolean }) {
  return (
    <section id={id} className={cx("min-w-0 scroll-mt-20 rounded-xl border border-line bg-surface", className)} aria-label={typeof title === "string" ? title : undefined}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line-2 px-5 py-3.5">
          {title && <h2 className="text-[15px] font-semibold text-ink">{title}</h2>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={flush ? "" : "p-5"}>{children}</div>
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="font-display text-[32px] font-medium leading-[1.05] tracking-tight text-ink sm:text-[36px]">{title}</h1>
        {subtitle && <div className="mt-2 max-w-3xl text-[15px] leading-relaxed text-muted">{subtitle}</div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

const DOT = { neutral: "bg-zinc-400", red: "bg-red-600", amber: "bg-amber-500", teal: "bg-[#3451d1]", green: "bg-emerald-600", violet: "bg-accent" };

export function StatTile({ label, value, sub, href, tone = "neutral", hint }: { label: string; value: number | string; sub?: string; href?: string; tone?: "neutral" | "red" | "amber" | "teal" | "green" | "violet"; hint?: string }) {
  const body = (
    <div className="h-full rounded-xl border border-line bg-surface p-4 transition-colors hover:border-zinc-300">
      <div className="flex items-center gap-2 text-[13px] font-medium text-muted">
        <span aria-hidden="true" className={cx("size-2 rounded-full", DOT[tone])} />
        {label}
      </div>
      <div className="tabular mt-2 font-display text-[40px] font-medium leading-none text-ink">{value}</div>
      {sub && <div className="tabular mt-2 text-xs text-muted">{sub}</div>}
      {hint && <div className="mt-1 text-xs text-muted">{hint}</div>}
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
  return <p className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-muted">{children}</p>;
}

export function Time({ d, withDate = true }: { d: Date | null | undefined; withDate?: boolean }) {
  if (!d) return <span className="text-subtle">—</span>;
  return (
    <time dateTime={d.toISOString()} className="tabular whitespace-nowrap">
      {formatInZone(d, "Asia/Dubai", { withDate })}
    </time>
  );
}

/** Compact age like the chat list: "now", "12m", "3h", "5d", "6w". */
export function age(d: Date, now = new Date()) {
  const m = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const days = Math.round(h / 24);
  if (days < 14) return `${days}d`;
  return `${Math.round(days / 7)}w`;
}

/** Store chip. `long` adds the country ("ME · UAE" / "KSA · Saudi") for the plain-language pages. */
export function StoreTag({ storeId, long = false }: { storeId: string; long?: boolean }) {
  const text = long ? (storeId === "me" ? "ME · UAE" : storeId === "ksa" ? "KSA · Saudi" : storeId.toUpperCase()) : storeId.toUpperCase();
  return (
    <Badge tone={storeId === "me" ? "blue" : "dark"} title={long ? undefined : storeId === "me" ? "ME store (UAE)" : storeId === "ksa" ? "KSA store (Saudi Arabia)" : undefined}>
      {text}
    </Badge>
  );
}

export function FreshPill({ label, title }: { label: string; title?: string }) {
  const tone: Tone = label === "Live" ? "green" : label === "Demo" ? "blue" : label === "Stale" || label === "Coverage incomplete" ? "amber" : label === "Error" ? "red" : "neutral";
  return (
    <Badge tone={tone} title={title}>
      {label}
    </Badge>
  );
}

export function DueBadge({ dueBy, now }: { dueBy: Date | null; now: Date }) {
  if (!dueBy) return <span className="text-xs text-muted">No deadline</span>;
  const overdue = dueBy < now;
  return (
    <span className={cx("inline-flex flex-col", overdue && "text-[#a1231f]")}>
      {overdue && <span className="text-xs font-semibold">Overdue</span>}
      <Time d={dueBy} />
    </span>
  );
}

export function KV({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
      {items.map(([k, v]) => (
        <div key={k} className="flex min-w-0 justify-between gap-3 border-b border-line-2 py-1 sm:block sm:border-0 sm:py-0">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words text-right font-medium text-ink sm:mt-0.5 sm:text-left">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="rounded border border-line bg-surface px-1.5 font-mono text-[10.5px] font-medium uppercase leading-5 text-muted">{children}</kbd>;
}

/** Round initials avatar with a soft gradient (stores, users, conversations). */
export function Avatar({ text, size = 36, tone = "violet" }: { text: string; size?: number; tone?: "violet" | "blue" | "dark" }) {
  const bg = {
    violet: "bg-[radial-gradient(circle_at_30%_25%,#e0dcff,#8b83f0_70%,#4f46e5)] text-white",
    blue: "bg-[radial-gradient(circle_at_30%_25%,#dbe4ff,#6d86ec_70%,#2f46b8)] text-white",
    dark: "bg-[radial-gradient(circle_at_30%_25%,#71717a,#27272a_70%)] text-white",
  }[tone];
  return (
    <span aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.34) }} className={cx("inline-flex shrink-0 items-center justify-center rounded-full font-semibold tracking-tight", bg)}>
      {text}
    </span>
  );
}

/** Table styling shared by every list (wrap the <table> in tbl.wrap for small screens). */
export const tbl = {
  wrap: "relative overflow-x-auto rounded-xl border border-line bg-surface",
  table: "w-full text-sm",
  th: "whitespace-nowrap border-b border-line px-4 py-2.5 text-left text-xs font-medium text-muted",
  td: "border-t border-line-2 px-4 py-3 align-top",
};

export const btn = {
  primary: "inline-flex items-center justify-center gap-1.5 rounded-lg bg-ink px-3.5 py-2 text-sm font-medium text-white hover:bg-ink-3 disabled:opacity-50",
  secondary: "inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-sm font-medium text-ink hover:bg-pane disabled:opacity-50",
  danger: "inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-surface px-3.5 py-2 text-sm font-medium text-[#a1231f] hover:bg-red-50",
  small: "inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-pane",
  ghost: "inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-ink-3 hover:bg-hover",
  icon: "inline-flex size-8 items-center justify-center rounded-lg text-ink-3 hover:bg-hover",
};
export const input = "block w-full min-w-0 rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-subtle focus:border-zinc-400 focus:outline-none focus:ring-2 focus:ring-accent/15";
export const label = "block text-xs font-medium text-muted";
export const link = "font-medium text-link hover:underline";

export function Forbidden({ what }: { what: string }) {
  return (
    <div role="alert" className="rounded-xl border border-line bg-surface p-6 text-sm">
      <h1 className="font-display text-2xl font-medium">Not permitted</h1>
      <p className="mt-1 text-muted">Your role cannot {what}. Ask the Logistics Lead if you need access.</p>
    </div>
  );
}
