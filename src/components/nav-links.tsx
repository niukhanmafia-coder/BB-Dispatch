"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { NavItem } from "./shell";

export function NavLinks({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav className="flex flex-col gap-0.5 px-2">
      {items.map((n) => {
        const active = n.href === "/" ? path === "/" : path.startsWith(n.href);
        return (
          <Link
            key={n.href}
            href={n.href}
            aria-current={active ? "page" : undefined}
            className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm ${active ? "bg-ink-3 font-semibold text-white" : "text-mist hover:bg-ink-2 hover:text-white"}`}
          >
            <span aria-hidden="true" className={`w-4 text-center ${active ? "text-teal" : ""}`}>
              {n.icon}
            </span>
            <span className="flex-1">{n.label}</span>
            {!!n.badge && <span className="rounded-full bg-red-600 px-1.5 text-[11px] font-semibold text-white">{n.badge}</span>}
          </Link>
        );
      })}
    </nav>
  );
}
