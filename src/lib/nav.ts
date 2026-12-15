/**
 * The app's sections (docs/PIVOT.md "Navigation"), each shown only to roles with the
 * permission behind it. Pure: the shell renders the result; pages enforce the same
 * permissions on the server (a hidden link is never the only check).
 */
import { can, type Permission } from "@/auth/rbac";
import type { Role } from "@/db/schema";

export type NavIcon = "board" | "funnel" | "preorders" | "awbCheck" | "chat" | "pod" | "settings";

export interface NavItem {
  href: string;
  label: string;
  icon: NavIcon;
  badge?: { n: number; tone: "violet" | "red" | "neutral"; label: string; title?: string };
  /** Extra path prefixes that also mark this item active (e.g. Board for /orders/123). */
  also?: string[];
}

/** Any one of these opens Settings (each section inside checks its own permission). */
export const SETTINGS_PERMISSIONS: Permission[] = ["admin.users", "admin.tokens", "admin.mappings", "admin.credentials", "admin.components", "admin.calendars", "sync.retry", "stores.manage"];

export function canOpenSettings(role: Role): boolean {
  return SETTINGS_PERMISSIONS.some((p) => can(role, p));
}

export function navItems(role: Role, counts: { awbCheck?: number } = {}): NavItem[] {
  const items: (NavItem | false)[] = [
    can(role, "queue.view") && { href: "/", label: "Board", icon: "board", also: ["/orders"] },
    can(role, "queue.view") && { href: "/funnel", label: "Funnel", icon: "funnel" },
    (can(role, "preorder.release") || can(role, "queue.view")) && { href: "/preorders", label: "Pre-orders", icon: "preorders" },
    can(role, "awb.contents") && {
      href: "/awb-check",
      label: "KSA AWB check",
      icon: "awbCheck",
      badge: counts.awbCheck ? { n: counts.awbCheck, tone: "violet", label: "AWBs to confirm", title: `${counts.awbCheck} KSA AWB(s) whose contents are not confirmed yet` } : undefined,
    },
    // Chatting sends messages to ALEX: the same right as sending work to ALEX (docs/PIVOT.md).
    can(role, "openclaw.send") && { href: "/chat", label: "Chat with ALEX", icon: "chat" },
    can(role, "docs.download") && { href: "/pod", label: "POD export", icon: "pod" },
    canOpenSettings(role) && { href: "/settings", label: "Settings", icon: "settings" },
  ];
  return items.filter((x): x is NavItem => !!x);
}
