"use client";
import { useActionState } from "react";
import { loginAction } from "@/app/actions";
import { btn, cx, input, label } from "@/components/ui";

export function LoginForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState(loginAction, null);
  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="next" value={next} />
      <div>
        <label htmlFor="email" className={label}>Work email</label>
        <input id="email" name="email" type="email" autoComplete="username" required className={cx(input, "mt-1.5")} />
      </div>
      <div>
        <label htmlFor="password" className={label}>Password</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required className={cx(input, "mt-1.5")} />
      </div>
      {state && !state.ok && (
        <p role="alert" className="rounded-lg bg-[#fdecec] px-3 py-2 text-sm text-[#a1231f]">
          {state.message}
        </p>
      )}
      <button type="submit" disabled={pending} className={cx(btn.primary, "w-full py-2.5")}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
