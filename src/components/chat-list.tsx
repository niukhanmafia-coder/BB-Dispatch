"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

export interface ChatListItem {
  id: string;
  title: string;
  age: string;
}

/** The sidebar's list of the user's Alex conversations (newest first). */
export function ChatList({ items, onNavigate }: { items: ChatListItem[]; onNavigate?: () => void }) {
  const path = usePathname();
  if (items.length === 0) return <p className="px-3 py-2 text-[13px] leading-relaxed text-muted">No chats yet. Ask Alex what is overdue, about an order, or what is blocking washers.</p>;
  return (
    <ul className="flex flex-col">
      {items.map((c) => {
        const active = path === `/alex/c/${c.id}`;
        return (
          <li key={c.id}>
            <Link
              href={`/alex/c/${c.id}`}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={`group flex items-center gap-2 rounded-lg px-3 py-2 text-[14px] transition-colors ${active ? "bg-hover text-ink" : "text-ink-3 hover:bg-pane hover:text-ink"}`}
            >
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${active ? "bg-ink" : "bg-transparent"}`} />
              <span className="min-w-0 flex-1 truncate">{c.title}</span>
              <span className="tabular shrink-0 text-xs text-subtle">{c.age}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
