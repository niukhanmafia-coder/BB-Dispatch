"use client";
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="rounded-xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
      <h1 className="text-lg font-semibold">Something went wrong loading this page</h1>
      <p className="mt-1 text-sm text-slate">
        No data was changed. Try again; if it keeps failing, give the Logistics Lead this reference: <code className="rounded bg-slate-100 px-1">{error.digest ?? "n/a"}</code>
      </p>
      <button type="button" onClick={reset} className="mt-3 rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white">Try again</button>
    </div>
  );
}
