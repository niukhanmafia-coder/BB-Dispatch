import Image from "next/image";
import { storeScopeText } from "@/lib/store-scope";
import Link from "next/link";
import { Suspense } from "react";
import { LogOut, Plus, Settings, SquarePen } from "lucide-react";
import type { CurrentUser } from "@/auth/session";
import { can, ROLE_LABEL } from "@/auth/rbac";
import { logoutAction, setStoreAction } from "@/app/actions";
import { Avatar, cx } from "./ui";
import { NavGroups, type NavItem } from "./nav-links";
import { ChatList, type ChatListItem } from "./chat-list";
import { TabBar } from "./tab-bar";
import { MobileMenu } from "./mobile-menu";

export interface ShellStatus {
  sourcesOk: number;
  sourcesTotal: number;
  problems: string[];
  lastSync: string | null;
  ai: string;
  version: string;
}

/**
 * Two panes: the sidebar (sections + the user's Alex chats) and the main workspace
 * (open-page tabs, the page, and a status bar). Server component; interactive bits are
 * small client islands.
 */
export function Shell({
  user,
  store,
  demo,
  embeddedDb = false,
  counts,
  chats,
  status,
  children,
}: {
  user: CurrentUser;
  store: string;
  demo: boolean;
  /** Demo running on the embedded in-memory database (resets on server restart). */
  embeddedDb?: boolean;
  counts: { review: number; overdue: number; needsAction: number };
  chats: ChatListItem[] | null;
  status: ShellStatus;
  children: React.ReactNode;
}) {
  const main: NavItem[] = [
    { href: "/", label: "Orders", icon: "orders", also: ["/orders"] },
    { href: "/needs-action", label: "Needs action", icon: "needs", badge: { n: counts.needsAction, tone: "red", label: "orders need action" } },
    ...(can(user.role, "kpi.team") ? [{ href: "/team", label: "Team performance", icon: "team" } as NavItem] : []),
    ...(can(user.role, "openclaw.view") ? [{ href: "/openclaw", label: "Requests to ALEX", icon: "openclaw" } as NavItem] : []),
    ...(can(user.role, "alex.use") ? [{ href: "/alex", label: "Ask Alex (assistant)", icon: "alex" } as NavItem] : []),
  ];
  const advanced: NavItem[] = [
    { href: "/overview", label: "Dispatch overview", icon: "overview" },
    { href: "/queue", label: "Line-by-line queue", icon: "queue", badge: { n: counts.overdue, tone: "neutral", label: "overdue item lines", title: `${counts.overdue} overdue item lines (lines, not orders)` } },
    { href: "/washers", label: "Washer recovery", icon: "washers" },
    { href: "/preorders", label: "Preorders", icon: "preorders" },
    { href: "/review", label: "Review cases", icon: "review", badge: { n: counts.review, tone: "neutral", label: "open review cases", title: `${counts.review} open review cases for the Operations Specialist or Admin / Owner` } },
    ...(can(user.role, "docs.download") ? [{ href: "/batches", label: "Runs & documents", icon: "batches" } as NavItem] : []),
    { href: "/sources", label: "Carriers & data sources", icon: "sources" },
    { href: "/weekly", label: "Weekly on-time review", icon: "weekly" },
  ];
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

  const chatsCard = chats && (
    <section aria-labelledby="chats-h" className="flex min-h-0 flex-col rounded-2xl border border-line bg-surface p-2">
      <div className="flex items-center justify-between px-2 pb-1 pt-1.5">
        <Link id="chats-h" href="/alex" className="font-display text-[22px] font-medium tracking-tight text-ink hover:underline">
          Ask Alex chats
        </Link>
        <Link href="/alex" className="inline-flex size-8 items-center justify-center rounded-lg text-ink-3 hover:bg-hover" title="New chat">
          <SquarePen className="size-4" aria-hidden="true" />
          <span className="sr-only">New chat with Ask Alex</span>
        </Link>
      </div>
      <Link href="/alex" className="mx-1 mb-2 flex items-center gap-2 rounded-lg border border-line bg-pane px-3 py-2 text-[14px] text-ink hover:bg-hover/60">
        <Plus className="size-4" aria-hidden="true" />
        <span className="flex-1">New Ask Alex chat</span>
      </Link>
      <div className="flex items-center justify-between px-3 pb-1 text-[13px] text-muted">
        <span>Recent</span>
        <span className="tabular">{chats.length}</span>
      </div>
      <div className="quiet-scroll min-h-0 flex-1 overflow-y-auto">
        <ChatList items={chats} />
      </div>
    </section>
  );

  const footer = (
    <div className="flex flex-col gap-0.5 pt-2">
      {can(user.role, "admin.users") && (
        <Link href="/admin" className="flex items-center gap-3 rounded-lg px-3 py-[7px] text-[15px] text-ink-3 hover:bg-hover/70 hover:text-ink">
          <Settings className="size-[18px]" strokeWidth={1.7} aria-hidden="true" />
          Settings
        </Link>
      )}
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
        <NavGroups main={main} advanced={advanced} />
        {chatsCard && <div className="mt-4 flex max-h-[420px] min-h-[180px] flex-1 flex-col">{chatsCard}</div>}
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
      <aside aria-label="Main navigation" className="no-print hidden w-[288px] shrink-0 flex-col px-3 pb-10 pt-4 lg:sticky lg:top-0 lg:flex lg:h-dvh">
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
        {chats !== null && (
          <Link href="/alex" className="inline-flex size-9 items-center justify-center rounded-lg hover:bg-hover" title="New chat">
            <SquarePen className="size-5" aria-hidden="true" />
            <span className="sr-only">New chat with Alex</span>
          </Link>
        )}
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
          <div className="no-print sticky top-0 z-20 hidden bg-pane/95 backdrop-blur lg:block">
            <Suspense fallback={<div className="h-12 border-b border-line" />}>
              <TabBar hidden={[...(can(user.role, "alex.use") ? [] : ["/alex"]), ...(can(user.role, "openclaw.view") ? [] : ["/openclaw"])]} />
            </Suspense>
          </div>
          <main id="main" className="mx-auto w-full max-w-[1240px] flex-1 px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
            {children}
          </main>
        </div>
      </div>

      <StatusBar status={status} store={store} storeIds={user.storeIds} demo={demo} canChat={can(user.role, "alex.use")} />
    </div>
  );
}

function StatusBar({ status, store, storeIds, demo, canChat }: { status: ShellStatus; store: string; storeIds: string[]; demo: boolean; canChat: boolean }) {
  const chip = "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-0.5";
  const scope = storeScopeText(store, storeIds);
  const ok = status.problems.length === 0;
  return (
    <footer aria-label="Status" className="no-print quiet-scroll flex items-center justify-end gap-2 overflow-x-auto border-t border-line bg-canvas px-3 py-1.5 font-mono text-[11.5px] text-ink-3 lg:fixed lg:inset-x-0 lg:bottom-0 lg:z-30 lg:border-0 lg:bg-canvas/95 lg:py-1 lg:backdrop-blur">
      {demo && <span className={cx(chip, "border-[#f1d58c] bg-[#fdf3dc] text-[#6b4100]")}>● demo data</span>}
      <span className={chip} title="Store view">
        ▢ {scope}
      </span>
      <Link href="/sources" className={cx(chip, !ok && "border-[#f1d58c] bg-[#fdf3dc] text-[#6b4100]", "hover:border-zinc-300")} title={ok ? "All sources up to date" : status.problems.join(", ")}>
        {ok ? `Data sources OK (${status.sourcesOk} of ${status.sourcesTotal})` : `⚠ ${status.problems.length} data source${status.problems.length > 1 ? "s need" : " needs"} attention`}
        {status.lastSync && <span className="text-subtle">· last update {status.lastSync}</span>}
      </Link>
      {canChat && (
        <span className={chip} title="How the Ask Alex chat assistant answers (not ALEX the order processor)">
          {status.ai === "rule-based" ? "Ask Alex: basic mode (no AI)" : `Ask Alex: ${status.ai}`}
        </span>
      )}
    </footer>
  );
}
