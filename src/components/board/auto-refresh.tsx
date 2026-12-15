"use client";
/**
 * Keeps the board live: re-reads the page's data every 30 seconds while the tab is visible
 * (router.refresh keeps scroll position, open dialogs and typed text). Paused while the tab
 * is hidden; when it comes back after the interval, it refreshes at once.
 */
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

export const REFRESH_SECONDS = 30;

export function AutoRefresh({ updatedAt, seconds = REFRESH_SECONDS }: { updatedAt: string; seconds?: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastAt = Date.now();
    const refresh = () => {
      lastAt = Date.now();
      start(() => router.refresh());
    };
    const tick = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const run = () => {
      stop();
      timer = setInterval(tick, seconds * 1000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setPaused(false);
        if (Date.now() - lastAt >= seconds * 1000) refresh();
        run();
      } else {
        setPaused(true);
        stop();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [router, seconds]);

  return (
    <p className="inline-flex items-center gap-1.5 text-xs text-muted">
      <span aria-hidden="true" className={paused ? "size-2 rounded-full bg-zinc-400" : "size-2 rounded-full bg-emerald-600 motion-safe:animate-pulse"} />
      <span>
        {paused ? "Paused while this tab is hidden" : pending ? "Updating…" : `Live · updates every ${seconds} s`} · last update {updatedAt}
      </span>
    </p>
  );
}
