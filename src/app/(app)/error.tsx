"use client";
import { btn } from "@/components/ui";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="rounded-xl border border-line bg-surface p-6">
      <h1 className="font-display text-[28px] font-medium leading-tight tracking-tight text-ink">Something went wrong loading this page</h1>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
        No data was changed. Try again; if it keeps failing, give the Logistics Lead this reference: <code className="rounded bg-chip px-1.5 py-0.5 font-mono text-[12.5px] text-ink-3">{error.digest ?? "n/a"}</code>
      </p>
      <button type="button" onClick={reset} className={`${btn.primary} mt-4`}>Try again</button>
    </div>
  );
}
