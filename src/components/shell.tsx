import Image from "next/image";
import { storeScopeText } from "@/lib/store-scope";
import Link from "next/link";
import { LogOut } from "lucide-react";
import type { CurrentUser } from "@/auth/session";
import { canOpenSettings, navItems } from "@/lib/nav";
import { ROLE_LABEL } from "@/auth/rbac";
import { logoutAction, setStoreAction } from "@/app/actions";
import { Avatar, cx } from "./ui";
import { NavLinks } from "./nav-links";
import { MobileMenu } from "./mobile-menu";

export interface ShellStatus {
  sourcesOk: number;
  sourcesTotal: number;
  problems: string[];
  lastSync: string | null;
  version: string;
}

/**
 * Two panes: the sidebar (sections, store view, the signed-in user) and the main workspace
 * (the page and a status bar). Server component; the menu and active link are small client
 * islands. Each section is listed only for roles that may open it (src/lib/nav.ts).
 */
export function Shell({
  user,
  store,
  demo,
  embeddedDb = false,
  counts = {},
  status,
  children,
}: {
  user: CurrentUser;
  store: string;
  demo: boolean;
  /** Demo running on the embedded in-memory database (resets on server restart). */
  embeddedDb?: boolean;
  counts?: { awbCheck?: number };
  status: ShellStatus;
  children: React.ReactNode;
}) {
  const items = navItems(user.role, counts);
  const stores = [{ v: "all", l: "All" }, ...user.storeIds.map((s) => ({ v: s, l: s === "me" ? "ME (UAE)" : s === "ksa" ? "KSA (Saudi)" : s.toUpperCase() }))];
  const initials = user.name
    .replace(/\(.*\)/, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");

  const brand = (
    <Link href="/" className="flex min-w-0 items-center gap-2.5 rounded-lg">
      <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-[linear-gradient(135deg,#4f46e5,#7c74f2)] font-display text-[15px] font-semibold text-white">
        bb
      </span>
      <span className="min-w-0 leading-none">
        <span className="block font-display text-[22px] font-medium tracking-tight text-ink">Dispatch Control</span>
        <Image src="/babybrezza-wordmark.png" alt="Baby Brezza" width={72} height={14} className="mt-1 opacity-70" />
      </span>
    </Link>
  );

  const switcher = (
    <form action={setStoreAction} className="flex rounded-lg bg-chip p-0.5" aria-label="Store view">
      {stores.map((s) => (
        <button key={s.v} name="store" value={s.v} aria-pressed={store === s.v} className={cx("flex-1 whitespace-nowrap rounded-md px-1.5 py-1 text-xs font-semibold transition-colors", store === s.v ? "bg-surface text-ink shadow-sm" : "text-muted hover:text-ink")}>
          {s.l}
        </button>
      ))}
    </form>
  );

  const footer = (
    <div className="flex flex-col gap-0.5 pt-2">
      <div className="mt-1 flex items-center gap-2.5 rounded-lg px-2 py-2">
        <Avatar text={initials || "?"} size={32} tone="dark" />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[14px] font-medium text-ink">{user.name}</div>
          <div className="truncate text-xs text-muted">
            {ROLE_LABEL[user.role]} · {user.storeIds.map((s) => s.toUpperCase()).join(" + ")}
          </div>
        </div>
        <form action={logoutAction}>
          <button className="inline-flex size-8 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-ink" title="Sign out">
            <LogOut className="size-4" aria-hidden="true" />
            <span className="sr-only">Sign out</span>
          </button>
        </form>
      </div>
    </div>
  );

  const sidebarBody = (
    <>
      <div className="px-1 pb-3">{switcher}</div>
      <div className="quiet-scroll -mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto px-1">
        <NavLinks items={items} />
      </div>
      {footer}
    </>
  );

  return (
    <div className="min-h-screen lg:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow">
        Skip to content
      </a>

      {/* Pane 1 — sidebar (desktop) */}
      <aside aria-label="Main navigation" className="no-print hidden w-[260px] shrink-0 flex-col px-3 pb-10 pt-4 lg:sticky lg:top-0 lg:flex lg:h-dvh">
        <div className="px-2 pb-4">{brand}</div>
        {sidebarBody}
      </aside>

      {/* Mobile top bar */}
      <header className="no-print sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-line bg-canvas/95 px-3 py-2 backdrop-blur lg:hidden">
        <MobileMenu>
          <div className="px-2 pb-4">{brand}</div>
          {sidebarBody}
        </MobileMenu>
        <div className="min-w-0 flex-1">{brand}</div>
      </header>

      {/* Pane 2 — workspace */}
      <div className="min-w-0 flex-1 lg:py-2 lg:pb-9 lg:pr-2">
        <div className="flex min-h-[calc(100dvh-44px)] flex-col bg-pane lg:rounded-2xl lg:border lg:border-line">
          {demo && (
            <div role="note" className="no-print flex items-center justify-center gap-2 bg-[#fdf3dc] px-4 py-1.5 text-center text-xs text-[#6b4100] lg:rounded-t-2xl">
              <span className="rounded-full bg-[#f8d98f] px-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-wide">Demo</span>
              {embeddedDb
                ? "Synthetic data in an in-memory demo database that resets when the server restarts. Nothing is sent to Shopify, SMSA or GeoHaul."
                : "Synthetic data and simulated sources. No live credentials; nothing is sent to Shopify, SMSA or GeoHaul."}
            </div>
          )}
          <main id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
            {children}
          </main>
        </div>
      </div>

      <StatusBar status={status} store={store} storeIds={user.storeIds} demo={demo} linkSettings={canOpenSettings(user.role)} />
    </div>
  );
}

function StatusBar({ status, store, storeIds, demo, linkSettings }: { status: ShellStatus; store: string; storeIds: string[]; demo: boolean; linkSettings: boolean }) {
  const chip = "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-0.5";
  const scope = storeScopeText(store, storeIds);
  const ok = status.problems.length === 0;
  const sources = (
    <>
      {ok ? `Data sources OK (${status.sourcesOk} of ${status.sourcesTotal})` : `⚠ ${status.problems.length} data source${status.problems.length > 1 ? "s need" : " needs"} attention`}
      {status.lastSync && <span className="text-subtle">· last update {status.lastSync}</span>}
    </>
  );
  const sourcesCls = cx(chip, !ok && "border-[#f1d58c] bg-[#fdf3dc] text-[#6b4100]");
  const sourcesTitle = ok ? "All sources up to date" : status.problems.join(", ");
  return (
    <footer aria-label="Status" className="no-print quiet-scroll flex items-center justify-start gap-2 overflow-x-auto border-t border-line bg-canvas px-3 py-1.5 font-mono text-[11.5px] text-ink-3 lg:fixed lg:inset-x-0 lg:bottom-0 lg:z-30 lg:border-0 lg:bg-canvas/95 lg:justify-end lg:py-1 lg:backdrop-blur">
      {demo && <span className={cx(chip, "border-[#f1d58c] bg-[#fdf3dc] text-[#6b4100]")}>● demo data</span>}
      <span className={chip} title="Store view">
        ▢ {scope}
      </span>
      {linkSettings ? (
        <Link href="/settings#connections" className={cx(sourcesCls, "hover:border-zinc-300")} title={sourcesTitle}>
          {sources}
        </Link>
      ) : (
        <span className={sourcesCls} title={sourcesTitle}>
          {sources}
        </span>
      )}
      <span className={chip} title="App version">
        v{status.version}
      </span>
    </footer>
  );
}
