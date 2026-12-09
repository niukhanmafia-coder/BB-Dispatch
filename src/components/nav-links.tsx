"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  BarChart3,
  Boxes,
  Clock3,
  FileText,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  RefreshCcw,
  Settings,
  ShieldAlert,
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
  weekly: BarChart3,
  alex: MessageSquare,
  admin: Settings,
  orders: Boxes,
};

export interface NavItem {
  href: string;
  label: string;
  icon: keyof typeof NAV_ICONS;
  badge?: { n: number; tone: "violet" | "red"; label: string };
}

export function isActive(href: string, path: string) {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}

export function NavLinks({ items, onNavigate }: { items: NavItem[]; onNavigate?: () => void }) {
  const path = usePathname();
  return (
    <nav aria-label="Sections" className="flex flex-col gap-0.5">
      {items.map((n) => {
        const active = isActive(n.href, path);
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
              <span className={`tabular inline-flex min-w-[22px] items-center justify-center rounded-full px-1.5 text-[11.5px] font-semibold leading-[22px] ${n.badge.tone === "red" ? "bg-[#fdecec] text-[#a1231f]" : "bg-accent-soft text-accent-dark"}`}>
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
