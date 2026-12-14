"use client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { NAV_ICONS } from "./nav-links";

interface Tab {
  path: string;
  href: string;
  title: string;
}

const KEY = "bbd.tabs.v1";
const MAX = 6;

function iconFor(path: string) {
  const seg = path.split("/")[1] || "orders";
  const key = ({ docs: "batches", search: "orders", "needs-action": "needs" } as Record<string, string>)[seg] ?? seg;
  return NAV_ICONS[key] ?? NAV_ICONS.overview;
}

function cleanTitle(t: string) {
  return t.replace(/\s*·\s*Dispatch Control$/, "").replace(/^Dispatch Control · Baby Brezza$/, "Orders").trim() || "Untitled";
}

/**
 * Recently opened pages as tabs (kept in this browser only), plus order/AWB search.
 * Purely a navigation aid: nothing here changes data. `hidden`: path prefixes this user's
 * role cannot use (e.g. /alex for Logistics) – never shown or recorded, even when another
 * user of the same browser opened them.
 */
export function TabBar({ hidden = [] }: { hidden?: string[] }) {
  const path = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const [tabs, setTabs] = useState<Tab[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const qs = params.toString();
  const hiddenKey = hidden.join("|");
  const isHidden = (p: string) => hidden.some((h) => p === h || p.startsWith(`${h}/`));

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? "[]");
      if (Array.isArray(saved)) setTabs(saved.filter((t) => t && typeof t.path === "string" && typeof t.href === "string").slice(0, MAX));
    } catch {
      /* ignore corrupt storage */
    }
  }, []);

  // Record the current page once its <title> has been updated by the navigation.
  useEffect(() => {
    if (path === "/login" || isHidden(path)) return;
    const href = qs ? `${path}?${qs}` : path;
    const t = setTimeout(() => {
      setTabs((prev) => {
        const title = cleanTitle(document.title);
        const existing = prev.findIndex((x) => x.path === path);
        const next = [...prev];
        if (existing >= 0) next[existing] = { path, href, title };
        else next.push({ path, href, title });
        while (next.length > MAX) next.splice(next.findIndex((x) => x.path !== path), 1);
        try {
          localStorage.setItem(KEY, JSON.stringify(next));
        } catch {
          /* storage full or disabled */
        }
        return next;
      });
    }, 60);
    return () => clearTimeout(t);
  }, [path, qs, hiddenKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = (t: Tab) => {
    const idx = tabs.findIndex((x) => x.path === t.path);
    const next = tabs.filter((x) => x.path !== t.path);
    setTabs(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      /* ignore */
    }
    if (t.path === path) router.push(next[Math.max(0, idx - 1)]?.href ?? "/");
  };

  return (
    <div className="flex h-12 items-center gap-2 border-b border-line px-3">
      <nav aria-label="Open pages" className="quiet-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {tabs.filter((t) => !isHidden(t.path)).map((t) => {
          const active = t.path === path;
          const Icon = iconFor(t.path);
          return (
            <div key={t.path} className={`group flex max-w-[220px] shrink-0 items-center rounded-lg ${active ? "bg-chip" : "hover:bg-hover/60"}`}>
              <Link href={t.href} aria-current={active ? "page" : undefined} className={`flex min-w-0 items-center gap-2 py-1.5 pl-3 pr-1 text-[14px] ${active ? "font-medium text-ink" : "text-muted"}`}>
                <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.7} />
                <span className="truncate">{t.title}</span>
              </Link>
              <button type="button" onClick={() => close(t)} aria-label={`Close ${t.title}`} className={`mr-1 rounded p-0.5 text-subtle hover:bg-hover hover:text-ink ${active ? "" : "opacity-0 group-hover:opacity-100 focus:opacity-100"}`}>
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </nav>
      <form action="/search" role="search" className="relative hidden shrink-0 sm:block">
        <label htmlFor="global-q" className="sr-only">
          Find order or AWB
        </label>
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-subtle" />
        <input ref={searchRef} id="global-q" name="q" maxLength={60} placeholder="Order # or AWB" className="w-52 rounded-lg border border-line bg-surface py-1.5 pl-8 pr-14 text-[13px] placeholder:text-subtle focus:border-zinc-400 focus:outline-none" />
        <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line px-1 font-mono text-[10px] text-subtle">Ctrl K</kbd>
      </form>
    </div>
  );
}
