/**
 * Error text that is safe to log or show. Database driver errors carry the failed SQL and its
 * parameter values ("Failed query: … params: …"): values can be session IDs, tokens or customer
 * data, so they are cut off, and the database's own reason (the error's cause) is given instead.
 */
export function errorText(e: unknown, max = 500): string {
  if (!(e instanceof Error)) return String(e).slice(0, max);
  return withoutParams(e.message).startsWith("Failed query:") ? `Database query failed: ${causeText(e)}`.slice(0, max) : withoutParams(e.message).slice(0, max);
}

function withoutParams(msg: string): string {
  const i = msg.search(/\nparams:/);
  return i >= 0 ? msg.slice(0, i) : msg;
}

function causeText(e: Error): string {
  const cause = (e as { cause?: unknown }).cause;
  const text = cause instanceof Error ? cause.message : cause ? String(cause) : "";
  // Some reasons quote the value itself ('invalid input syntax for type uuid: "…"'): masked.
  return text ? withoutParams(text).replace(/:\s*"[^"]*"/g, ': "…"') : "no reason given";
}

/** The database pooler is out of connections (Supabase session mode: pool size reached). */
export function isDbBusy(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 4; x = (x as { cause?: unknown }).cause, i++) {
    const m = x instanceof Error ? x.message : String(x);
    if (/EMAXCONNSESSION|max clients reached|too many (clients|connections)|remaining connection slots/i.test(m)) return true;
  }
  return false;
}

export const DB_BUSY_MESSAGE = "The database is busy right now (too many connections). Try again in a minute.";
