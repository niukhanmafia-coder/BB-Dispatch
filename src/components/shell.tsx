import Image from "next/image";
import Link from "next/link";
import type { CurrentUser } from "@/auth/session";
import { can, ROLE_LABEL, type Permission } from "@/auth/rbac";
import { logoutAction, setStoreAction } from "@/app/actions";
import { cx, FreshPill } from "./ui";
import { NavLinks } from "./nav-links";

export interface NavItem {
  href: string;
  label: string;
  icon: string;
  perm?: Permission;
  badge?: number;
}

export function Shell({ user, store, demo, sources, counts, children }: { user: CurrentUser; store: string; demo: boolean; sources: { id: string; label: string; fresh: { label: string } }[]; counts: { review: number; overdue: number }; children: React.ReactNode }) {
  const items: NavItem[] = [
    { href: "/", label: "Overview", icon: "◉" },
    { href: "/queue", label: "Dispatch queue", icon: "☰", badge: counts.overdue },
    { href: "/washers", label: "Washer recovery", icon: "⟳" },
    { href: "/preorders", label: "Preorders", icon: "◷" },
    { href: "/review", label: "Review cases", icon: "!", badge: counts.review },
    { href: "/batches", label: "Runs & documents", icon: "▤", perm: "docs.download" },
    { href: "/sources", label: "Carrier health & sources", icon: "⇄" },
    { href: "/weekly", label: "Weekly review", icon: "▦" },
    { href: "/alex", label: "Alex console", icon: "✦", perm: "alex.use" },
    { href: "/admin", label: "Settings", icon: "⚙", perm: "admin.users" },
  ];
  const nav = items.filter((n) => !n.perm || can(user.role, n.perm));
  const stores = [{ v: "all", l: "All" }, ...user.storeIds.map((s) => ({ v: s, l: s.toUpperCase() }))];
  const problem = sources.filter((s) => !["Live", "Demo"].includes(s.fresh.label));

  const switcher = (
    <form action={setStoreAction} className="flex rounded-lg bg-ink-3 p-0.5" aria-label="Store view">
      {stores.map((s) => (
        <button key={s.v} name="store" value={s.v} aria-pressed={store === s.v} className={cx("rounded-md px-2.5 py-1 text-xs font-semibold", store === s.v ? "bg-teal text-white" : "text-mist hover:text-white")}>
          {s.l}
        </button>
      ))}
    </form>
  );

  return (
    <div className="min-h-screen lg:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2">
        Skip to content
      </a>
      {/* Desktop sidebar */}
      <aside className="no-print hidden w-64 shrink-0 flex-col bg-ink text-white lg:flex" aria-label="Main navigation">
        <div className="px-5 pb-4 pt-5">
          <Image src="/babybrezza-wordmark-white.png" alt="Baby Brezza" width={140} height={27} priority />
          <div className="mt-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-teal">Dispatch Control</div>
        </div>
        <div className="px-4 pb-3">{switcher}</div>
        <NavLinks items={nav} />
        <div className="mt-auto border-t border-ink-3 p-4 text-xs">
          <div className="font-medium text-white">{user.name}</div>
          <div className="text-mist">{ROLE_LABEL[user.role]} · {user.storeIds.map((s) => s.toUpperCase()).join(" + ")}</div>
          <form action={logoutAction} className="mt-2">
            <button className="text-mist underline hover:text-white">Sign out</button>
          </form>
        </div>
      </aside>

      <div className="min-w-0 flex-1">
        {demo && (
          <div role="note" className="no-print bg-sun px-4 py-1.5 text-center text-xs font-medium text-ink">
            DEMO MODE — synthetic data, simulated sources. No live credentials are bound and nothing is sent to Shopify, SMSA or GeoHaul.
          </div>
        )}
        {/* Mobile top bar */}
        <header className="no-print sticky top-0 z-30 bg-ink text-white lg:hidden">
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <Link href="/" className="flex items-center gap-2">
              <Image src="/babybrezza-wordmark-white.png" alt="Baby Brezza Dispatch Control" width={100} height={20} />
            </Link>
            {switcher}
            <details className="relative">
              <summary className="cursor-pointer list-none rounded-md px-2 py-1 text-sm ring-1 ring-ink-3" aria-label="Menu">
                Menu
              </summary>
              <div className="absolute right-0 mt-2 w-64 rounded-lg bg-ink-2 p-2 shadow-xl">
                <NavLinks items={nav} />
                <div className="border-t border-ink-3 px-3 py-2 text-xs text-mist">
                  {user.name} · {ROLE_LABEL[user.role]}
                  <form action={logoutAction}>
                    <button className="mt-1 underline">Sign out</button>
                  </form>
                </div>
              </div>
            </details>
          </div>
        </header>
        <div className="no-print flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2 text-xs lg:px-8">
          <span className="font-medium text-slate">Sources:</span>
          {sources.map((s) => (
            <Link key={s.id} href="/sources" className="inline-flex items-center gap-1 rounded hover:underline">
              <span className="text-slate">{s.label.replace("Shopify · Baby Brezza ", "Shopify ").replace(" account", "")}</span>
              <FreshPill label={s.fresh.label} />
            </Link>
          ))}
          {problem.length > 0 && <span className="text-amber-900">⚠ {problem.length} source(s) need attention — figures may be incomplete</span>}
          <form action="/search" role="search" className="ml-auto flex w-full sm:w-auto">
            <label htmlFor="global-q" className="sr-only">Find order or AWB</label>
            <input id="global-q" name="q" maxLength={60} placeholder="Order # or AWB" className="w-full rounded-md border border-slate-300 px-2 py-1 text-xs sm:w-44" />
          </form>
        </div>
        <main id="main" className="mx-auto max-w-[1400px] px-4 py-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
