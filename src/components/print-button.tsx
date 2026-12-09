"use client";
export function PrintButton() {
  return (
    <button type="button" onClick={() => window.print()} className="no-print inline-flex items-center rounded-lg bg-teal px-3 py-2 text-sm font-medium text-white hover:bg-teal-dark">
      Print / save as PDF
    </button>
  );
}
