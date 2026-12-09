"use client";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Menu, X } from "lucide-react";

/** Phone/tablet drawer holding the same sidebar content. Closes on navigation and Escape. */
export function MobileMenu({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const path = usePathname();
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open]);

  return (
    <>
      <button ref={btnRef} type="button" onClick={() => setOpen(true)} aria-expanded={open} aria-controls="mobile-drawer" className="inline-flex size-9 items-center justify-center rounded-lg text-ink hover:bg-hover">
        <Menu className="size-5" aria-hidden="true" />
        <span className="sr-only">Open menu</span>
      </button>
      {open && (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu">
          <button type="button" aria-label="Close menu" className="absolute inset-0 bg-black/20" onClick={() => setOpen(false)} />
          <div id="mobile-drawer" className="quiet-scroll absolute inset-y-0 left-0 flex w-[86%] max-w-[320px] flex-col overflow-y-auto bg-canvas p-3 shadow-xl">
            <div className="mb-2 flex justify-end">
              <button type="button" onClick={() => setOpen(false)} className="inline-flex size-9 items-center justify-center rounded-lg hover:bg-hover">
                <X className="size-5" aria-hidden="true" />
                <span className="sr-only">Close menu</span>
              </button>
            </div>
            {children}
          </div>
        </div>
      )}
    </>
  );
}
