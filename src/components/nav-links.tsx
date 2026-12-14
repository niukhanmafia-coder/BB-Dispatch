"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  Boxes,
  CalendarCheck,
  ChevronRight,
  Clock3,
  FileText,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  RefreshCcw,
  Send,
  Settings,
  ShieldAlert,
  Siren,
  Truck,
  type LucideIcon,
} from "lucide-react";

/** Icons are resolved here because the server shell cannot pass components to the client. */
export const NAV_ICONS: Record<string, LucideIcon> = {
  overview: LayoutDashboard,
  queue: ListChecks,
  washers: RefreshCcw,
  preorders: Clock3,
  review: ShieldAlert,
  batches: FileText,
  sources: Truck,
  weekly: CalendarCheck,
  alex: MessageSquare,
  admin: Settings,
  orders: Boxes,
  needs: Siren,
  team: BarChart3,
  openclaw: Send,
};

export interface NavItem {
  href: string;
  label: string;
  icon: keyof typeof NAV_ICONS;
  badge?: { n: number; tone: "violet" | "red" | "neutral"; label: string; title?: string };
  /** Extra path prefixes that also mark this item active (e.g. Orders for /orders/123). */
  also?: string[];
}

export function isActive(href: string, path: string, also: string[] = []) {
  if (also.some((a) => path === a || path.startsWith(`${a}/`))) return true;
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}

export function NavLinks({ items, onNavigate }: { items: NavItem[]; onNavigate?: () => void }) {
  const path = usePathname();
  return (
    <nav aria-label="Sections" className="flex flex-col gap-0.5">
      {items.map((n) => {
        const active = isActive(n.href, path, n.also);
        const Icon = NAV_ICONS[n.icon];
        return (
          <Link
            key={n.href}
            href={n.href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={`flex items-center gap-3 rounded-lg px-3 py-[7px] text-[15px] transition-colors ${active ? "bg-hover font-medium text-ink" : "text-ink-3 hover:bg-hover/70 hover:text-ink"}`}
          >
            <Icon aria-hidden="true" className="size-[18px] shrink-0" strokeWidth={1.7} />
            <span className="min-w-0 flex-1 truncate">{n.label}</span>
            {!!n.badge?.n && (
              <span title={n.badge.title} className={`tabular inline-flex min-w-[22px] items-center justify-center rounded-full px-1.5 text-[11.5px] font-semibold leading-[22px] ${n.badge.tone === "red" ? "bg-[#fdecec] text-[#a1231f]" : n.badge.tone === "neutral" ? "bg-chip text-muted" : "bg-accent-soft text-accent-dark"}`}>
                {n.badge.n}
                <span className="sr-only"> {n.badge.label}</span>
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * Sidebar: the plain-language main pages, then everything else in a collapsible
 * "Advanced tools" group that is open only while you are on one of its pages.
 */
export function NavGroups({ main, advanced }: { main: NavItem[]; advanced: NavItem[] }) {
  const path = usePathname();
  const inAdvanced = advanced.some((n) => isActive(n.href, path, n.also));
  return (
    <div className="flex flex-col gap-2">
      <NavLinks items={main} />
      <details open={inAdvanced} className="group">
        <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg px-3 py-[7px] text-[13px] font-medium text-muted hover:bg-hover/70 hover:text-ink [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-90" strokeWidth={1.9} />
          <span className="flex-1">Advanced tools</span>
        </summary>
        <div className="mt-0.5 border-l border-line pl-2 ml-[19px]">
          <NavLinks items={advanced} />
        </div>
      </details>
    </div>
  );
}
