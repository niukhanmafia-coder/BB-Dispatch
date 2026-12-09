import Link from "next/link";
import { btn } from "@/components/ui";

export default function NotFound() {
  return (
    <main className="flex min-h-[70vh] items-center justify-center px-4 py-10">
      <div className="w-full max-w-md rounded-xl border border-line bg-surface p-8 text-center">
        <p className="font-mono text-xs font-medium uppercase tracking-wide text-subtle">404</p>
        <h1 className="mt-1 font-display text-[32px] font-medium leading-tight tracking-tight text-ink">Not found</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">That order, case or page does not exist, or it belongs to a store you cannot see.</p>
        <Link href="/" className={`${btn.secondary} mt-5`}>Back to overview</Link>
      </div>
    </main>
  );
}
