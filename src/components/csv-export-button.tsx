"use client";
import { useState, useTransition } from "react";
import { ordersCsvAction } from "@/app/actions";

/**
 * Orders CSV download through a server action (embedded demo database only; see
 * ordersCsvAction). Looks like the plain export links it replaces.
 */
export function CsvExportButton({ store, bucket, className, children }: { store: string; bucket: string; className?: string; children: React.ReactNode }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const download = () =>
    start(async () => {
      setError(null);
      const r = await ordersCsvAction({ store, bucket });
      if (!r.ok) return setError(r.message);
      const url = URL.createObjectURL(new Blob([r.csv], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  return (
    <>
      <button type="button" onClick={download} disabled={pending} aria-busy={pending} className={`${className ?? ""} text-left disabled:opacity-60`}>
        {children}
      </button>
      {error && <span role="alert" className="ml-2 text-xs text-red-700">{error}</span>}
    </>
  );
}
