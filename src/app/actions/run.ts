/**
 * Shared helper for the per-feature server action files in this folder (each one "use server").
 * Same behaviour as run() in src/app/actions.ts: revalidate the given paths on success, and map
 * errors to a plain message (never a stack trace; unexpected errors are logged with errorText()).
 * Not a "use server" module itself: import it from a "use server" file.
 */
import { revalidatePath } from "next/cache";
import { ForbiddenError } from "@/auth/rbac";
import { ValidationError } from "@/services/actor";
import { DB_BUSY_MESSAGE, errorText, isDbBusy } from "@/lib/errors";
import { log } from "@/lib/log";
import type { ActionResult } from "@/components/action-form";

export const str = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

export async function run(fn: () => Promise<string | void>, paths: string[] = ["/"]): Promise<ActionResult> {
  try {
    const msg = await fn();
    for (const p of paths) revalidatePath(p, "layout");
    return { ok: true, message: msg || "Saved" };
  } catch (e) {
    if (e instanceof ValidationError) return { ok: false, message: e.message };
    if (e instanceof ForbiddenError) return { ok: false, message: "You do not have permission for this action." };
    if (e && typeof e === "object" && "digest" in e) throw e; // redirect()
    log.error("action failed", { error: errorText(e) });
    if (isDbBusy(e)) return { ok: false, message: DB_BUSY_MESSAGE };
    return { ok: false, message: "Something went wrong. The error was logged." };
  }
}
