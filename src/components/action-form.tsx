"use client";
import { useActionState } from "react";
import { useFormStatus } from "react-dom";

export type ActionResult = { ok: boolean; message?: string } | null;

function Submit({ children, className }: { children: React.ReactNode; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className={className} aria-busy={pending}>
      {pending ? "Working…" : children}
    </button>
  );
}

/** Progressive form for a server action with an inline, announced result. */
export function ActionForm({
  action,
  children,
  submit,
  submitClassName = "inline-flex items-center justify-center gap-1.5 rounded-lg bg-ink px-3.5 py-2 text-sm font-medium text-white hover:bg-ink-3 disabled:opacity-50",
  className,
  confirm,
}: {
  action: (prev: ActionResult, fd: FormData) => Promise<ActionResult>;
  children?: React.ReactNode;
  submit: React.ReactNode;
  submitClassName?: string;
  className?: string;
  confirm?: string;
}) {
  const [state, formAction] = useActionState(action, null);
  return (
    <form
      action={formAction}
      className={className}
      onSubmit={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      {children}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Submit className={submitClassName}>{submit}</Submit>
        <p role="status" aria-live="polite" className={state?.ok ? "text-xs text-emerald-800" : "text-xs text-red-800"}>
          {state?.message}
        </p>
      </div>
    </form>
  );
}
