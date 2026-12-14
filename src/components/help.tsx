"use client";
import { useEffect, useRef } from "react";
import { Info } from "lucide-react";
import { GLOSSARY, type GlossaryKey } from "@/lib/glossary";

/**
 * Small (i) button with a plain-English explanation. A <details> pair, so it works without
 * JS; the hook only closes it on an outside click or Escape.
 */
export function Help({ k, align = "left" }: { k: GlossaryKey; align?: "left" | "right" }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const g = GLOSSARY[k];
  useEffect(() => {
    const onDown = (e: MouseEvent | TouchEvent) => {
      const el = ref.current;
      if (el?.open && e.target instanceof Node && !el.contains(e.target)) el.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && ref.current?.open) ref.current.open = false;
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  return (
    <details ref={ref} className="relative inline-block align-middle normal-case">
      <summary
        aria-label={`What is ${g.term}?`}
        title={g.text}
        className="inline-flex size-5 cursor-pointer list-none items-center justify-center rounded-full text-subtle hover:bg-hover hover:text-ink [&::-webkit-details-marker]:hidden"
      >
        <Info className="size-3.5" strokeWidth={2} aria-hidden="true" />
      </summary>
      <div
        role="note"
        className={`absolute top-6 z-40 w-[260px] max-w-[calc(100vw-2rem)] rounded-lg border border-line bg-surface p-3 text-left text-xs font-normal leading-relaxed text-ink-3 shadow-lg ${align === "right" ? "right-0" : "left-0"}`}
      >
        <span className="mb-1 block font-semibold text-ink">{g.term}</span>
        {g.text}
      </div>
    </details>
  );
}
