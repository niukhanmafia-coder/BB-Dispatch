import { ArrowRight, ExternalLink } from "lucide-react";
import type { BoardRow } from "@/services/board";
import type { TrackingLink } from "@/lib/tracking-links";
import { cx } from "@/components/ui";

/**
 * The plain "what to do next" sentence for an order (role first, then the action).
 * New orders depend on who is looking: people who may send get "Send it to ALEX", others are
 * told who to ask.
 */
export function whatToDo(r: Pick<BoardRow, "stage" | "withAlex" | "nextStep" | "storeId">, canSend: boolean): string | null {
  if (r.stage === "new" && !r.withAlex) {
    const portal = r.storeId === "ksa" ? "GeoHaul or SMSA portal" : "SMSA portal";
    return canSend ? `Send it to ALEX, or create the AWB in the ${portal}.` : `Ask the Operations Manager to send it to ALEX, or create the AWB in the ${portal}.`;
  }
  return r.nextStep;
}

/** "Next step – Customer service: call the customer…" (the role in bold). */
export function WhatToDo({ r, canSend, className }: { r: Pick<BoardRow, "stage" | "withAlex" | "nextStep" | "storeId">; canSend: boolean; className?: string }) {
  const text = whatToDo(r, canSend);
  if (!text) return null;
  const m = /^([A-Z][A-Za-z ]{2,30}):\s(.+)$/.exec(text);
  return (
    <p className={cx("flex items-start gap-1 text-xs leading-snug text-ink-3", className)}>
      <ArrowRight aria-hidden="true" className="mt-[2px] size-3.5 shrink-0 text-accent" strokeWidth={2.2} />
      <span className="min-w-0">
        <span className="sr-only">What to do: </span>
        {m ? (
          <>
            <strong className="font-semibold text-ink">{m[1]}:</strong> {m[2]}
          </>
        ) : (
          text
        )}
      </span>
    </p>
  );
}

/** "Track on GeoHaul ↗" — opens the carrier's public page in a new tab (people only; never fetched by the app). */
export function TrackLink({ link, awb, variant = "link", className }: { link: TrackingLink; awb: string; variant?: "link" | "button" | "wide"; className?: string }) {
  const cls =
    variant === "link"
      ? "inline-flex items-center gap-0.5 whitespace-nowrap font-medium text-link hover:underline"
      : cx(
          "inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md border border-line bg-surface font-medium text-ink hover:bg-pane",
          variant === "wide" ? "px-3.5 py-2 text-sm" : "px-2.5 py-1 text-xs",
        );
  return (
    <a href={link.url} target="_blank" rel="noopener noreferrer" className={cx(cls, className)} aria-label={`Track AWB ${awb} on ${link.carrier} (opens in a new tab)`}>
      {link.label}
      <ExternalLink aria-hidden="true" className="size-3" strokeWidth={2} />
    </a>
  );
}
