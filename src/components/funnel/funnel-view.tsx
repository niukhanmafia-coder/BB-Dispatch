"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { btn, cx } from "@/components/ui";
import { STAGE_HEX } from "@/components/board/stage-style";
import { boardHref, FLOW_STAGES, stageSentence, stuckToneOf, type FunnelStageInput } from "@/domain/funnel";
import { FunnelFlat } from "./funnel-flat";
import { Funnel3D } from "./funnel-3d";

/*
 * Chooses between the 3D funnel and the flat one. The server (and a browser without scripts)
 * renders the flat funnel; after mount the 3D funnel replaces it only when WebGL works and the
 * device does not ask for reduced motion. The person can switch to the flat view at any time.
 * In 3D the numbers stay available to screen readers as a text list.
 */

type Why = "checking" | "ok" | "reduced_motion" | "no_webgl" | "failed";

function webglWorks(): boolean {
  try {
    const c = document.createElement("canvas");
    const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

const NOTE: Partial<Record<Why, string>> = {
  reduced_motion: "Flat view: this device asks for reduced motion.",
  no_webgl: "Flat view: 3D is not available in this browser.",
  failed: "Flat view: the 3D funnel could not start in this browser.",
};

export function FunnelView({ stages }: { stages: FunnelStageInput[] }) {
  const [why, setWhy] = useState<Why>("checking");
  const [flat, setFlat] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const gl = webglWorks();
    const decide = () => setWhy((prev) => (prev === "failed" ? prev : mq.matches ? "reduced_motion" : gl ? "ok" : "no_webgl"));
    decide();
    mq.addEventListener("change", decide);
    return () => mq.removeEventListener("change", decide);
  }, []);

  const show3d = why === "ok" && !flat;
  const ordered = [...FLOW_STAGES, "exception" as const].map((st) => stages.find((s) => s.stage === st)).filter((s): s is FunnelStageInput => !!s);

  return (
    <div>
      <div className="mb-3 flex min-h-8 flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">{NOTE[why] ?? (show3d ? "Wide at the top (New), narrow at the bottom (Delivered). Exception sits beside the funnel." : "Top: New. Bottom: Delivered. Exception is listed apart.")}</p>
        {why === "ok" && (
          <button type="button" className={btn.small} aria-pressed={flat} onClick={() => setFlat((v) => !v)}>
            {flat ? "Show 3D view" : "Show flat view"}
          </button>
        )}
      </div>
      {show3d ? (
        <>
          <Funnel3D stages={stages} onUnavailable={() => setWhy("failed")} />
          <FunnelLegend stages={ordered} />
        </>
      ) : (
        <FunnelFlat stages={stages} />
      )}
    </div>
  );
}

/** The ring colours with their numbers, top to bottom; each opens that column of the board. */
function FunnelLegend({ stages }: { stages: FunnelStageInput[] }) {
  return (
    <ol aria-label="Funnel numbers, top to bottom" className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2">
      {stages.map((s) => {
        const amber = stuckToneOf(s.stage) === "amber";
        return (
          <li key={s.stage} className="min-w-0">
            <Link
              href={boardHref(s.stage, s.stuck)}
              className="flex h-full min-w-0 flex-col rounded-lg border border-line bg-surface px-2.5 py-2 hover:border-zinc-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-ink-3">
                <span aria-hidden="true" className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: STAGE_HEX[s.stage] }} />
                <span className="truncate">{s.label}</span>
              </span>
              <span className="mt-1 flex items-baseline justify-between gap-2">
                <span className="tabular font-display text-xl font-medium leading-none text-ink">{s.total}</span>
                {s.stage !== "delivered" &&
                  (s.stuck > 0 ? (
                    <span className={cx("tabular rounded-full px-1.5 text-[11px] font-bold leading-4", amber ? "bg-amber-400 text-amber-950" : "bg-red-600 text-white")}>{s.stuck} stuck</span>
                  ) : (
                    <span className="tabular text-[11px] font-medium text-[#17663a]">0 stuck</span>
                  ))}
              </span>
              <span className="sr-only">{stageSentence(s)} Open on the board.</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
