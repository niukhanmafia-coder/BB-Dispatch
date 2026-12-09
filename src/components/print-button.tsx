"use client";
import { Printer } from "lucide-react";

export function PrintButton() {
  return (
    <button type="button" onClick={() => window.print()} className="no-print inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-ink px-3.5 py-2 text-sm font-medium text-white hover:bg-ink-3">
      <Printer className="size-4" strokeWidth={1.75} aria-hidden="true" />
      Print / save as PDF
    </button>
  );
}
