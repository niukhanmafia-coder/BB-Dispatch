"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Clock3, FileSpreadsheet, Funnel, MessageSquare, PackageSearch, Settings, SquareKanban, type LucideIcon } from "lucide-react";
import type { NavIcon, NavItem } from "@/lib/nav";

export type { NavItem };

/** Icons are resolved here because the server shell cannot pass components to the client. */
export const NAV_ICONS: Record<NavIcon, LucideIcon> = {
  board: SquareKanban,
  funnel: Funnel,
  preorders: Clock3,
  awbCheck: PackageSearch,
  chat: MessageSquare,
  pod: FileSpreadsheet,
  settings: Settings,
};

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
            className={`flex items-center gap-3 rounded-lg px-3 py-[7px] text-[15px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${active ? "bg-hover font-medium text-ink" : "text-ink-3 hover:bg-hover/70 hover:text-ink"}`}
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
