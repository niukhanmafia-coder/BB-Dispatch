/**
 * Bounded-retry JSON HTTP client. Retries network errors, 429 and 5xx with exponential
 * backoff + jitter, honouring Retry-After. Never logs request headers (credentials).
 */
export class SourceHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryable: boolean,
    public readonly bodySnippet?: string,
  ) {
    super(message);
    this.name = "SourceHttpError";
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  /** Sent as application/x-www-form-urlencoded instead of a JSON body (OAuth token endpoint). */
  form?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, reason: string, delayMs: number) => void;
  /** Default "follow". The Shopify tracking writer uses "manual": a 3xx then fails the call. */
  redirect?: RequestRedirect;
  /**
   * Epoch ms by which the whole call (every attempt, every retry wait) must be over — the
   * run's time budget. Each attempt's timeout is cut to the time left, and no retry is
   * started that could not finish in time. Unset: only timeoutMs/maxRetries apply.
   */
  deadline?: number;
  /** Clock for the deadline (tests). */
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function backoffDelay(attempt: number, base: number, max: number, retryAfterHeader?: string | null): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs)) return Math.min(max, Math.max(0, secs * 1000));
    const date = Date.parse(retryAfterHeader);
    if (!Number.isNaN(date)) return Math.min(max, Math.max(0, date - Date.now()));
  }
  const exp = base * 2 ** attempt;
  return Math.min(max, exp / 2 + Math.random() * (exp / 2));
}

export async function httpJson<T = unknown>(opts: HttpOptions): Promise<{ data: T; status: number; retries: number; headers: Headers }> {
  const {
    url,
    method = "GET",
    headers = {},
    body,
    form,
    timeoutMs = 20000,
    maxRetries = 4,
    baseDelayMs = 500,
    maxDelayMs = 20000,
    fetchImpl = fetch as FetchLike,
    sleep = defaultSleep,
    onRetry,
    redirect,
    deadline,
    now = Date.now,
  } = opts;

  /** Whether one more attempt after `delay` ms still fits before the deadline. */
  const retryFits = (delay: number) => deadline == null || now() + delay + MIN_CALL_MS <= deadline;
  let attempt = 0;
  for (;;) {
    const left = deadline == null ? Infinity : deadline - now();
    if (left <= 0) throw new SyncBudgetError();
    const attemptTimeout = Math.min(timeoutMs, left);
    // The attempt's time ends at the run's deadline (not at the client's own timeout).
    const cutByDeadline = deadline != null && left <= timeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), attemptTimeout);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Accept: "application/json", ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: form ? new URLSearchParams(form).toString() : body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        ...(redirect ? { redirect } : {}),
      });
    } catch (e) {
      clearTimeout(timer);
      const timedOut = e instanceof Error && e.name === "AbortError";
      const reason = e instanceof Error ? (timedOut ? "timeout" : e.message) : "network error";
      // The attempt was cut short only because the run's time is up: not a source failure.
      if (timedOut && cutByDeadline) throw new SyncBudgetError("The source did not answer before this run's time was up");
      const d = backoffDelay(attempt, baseDelayMs, maxDelayMs);
      if (attempt < maxRetries && retryFits(d)) {
        onRetry?.(attempt + 1, reason, d);
        await sleep(d);
        attempt++;
        continue;
      }
      throw new SourceHttpError(`Request failed after ${attempt + 1} attempt(s): ${reason}${attempt < maxRetries ? " (no time left to retry in this run)" : ""}`, null, true);
    }
    clearTimeout(timer);

    if (res.status === 429 || res.status >= 500) {
      const d = backoffDelay(attempt, baseDelayMs, maxDelayMs, res.headers.get("retry-after"));
      if (attempt < maxRetries && retryFits(d)) {
        onRetry?.(attempt + 1, `HTTP ${res.status}`, d);
        await sleep(d);
        attempt++;
        continue;
      }
      const text = await safeText(res);
      throw new SourceHttpError(`HTTP ${res.status} after ${attempt + 1} attempt(s)${attempt < maxRetries ? " (no time left to retry in this run)" : ""}`, res.status, true, text);
    }
    if (!res.ok) {
      const text = await safeText(res);
      throw new SourceHttpError(`HTTP ${res.status}`, res.status, false, text);
    }
    const text = await res.text();
    try {
      return { data: (text ? JSON.parse(text) : null) as T, status: res.status, retries: attempt, headers: res.headers };
    } catch {
      throw new SourceHttpError("Response was not valid JSON", res.status, false, text.slice(0, 200));
    }
  }
}

async function safeText(res: Response) {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "";
  }
}

/**
 * Thrown when a sync run's time budget would be exceeded by the next call or wait. Not an
 * error in the source: the sync engine saves its progress and the next run continues.
 */
export class SyncBudgetError extends Error {
  constructor(message = "Time budget for this run is used up") {
    super(message);
    this.name = "SyncBudgetError";
  }
}

/** Least time worth starting one more source call with. */
export const MIN_CALL_MS = 4000;

/**
 * Request limits that fit what is left of a run's time budget (deadline = epoch ms), so one
 * slow or retried call cannot push a serverless function past its limit. The deadline is
 * passed through and enforced inside httpJson on every attempt and retry wait. No deadline:
 * the client defaults. Throws SyncBudgetError when too little time is left to start a call.
 */
export function budgetedHttpOptions(deadline?: number, now = Date.now()): Pick<HttpOptions, "timeoutMs" | "maxRetries" | "maxDelayMs" | "deadline"> {
  if (deadline == null) return {};
  const left = deadline - now;
  if (left < MIN_CALL_MS) throw new SyncBudgetError();
  return {
    timeoutMs: Math.min(20000, left),
    maxRetries: left >= 30000 ? 4 : left >= 12000 ? 2 : 0,
    maxDelayMs: Math.max(500, Math.min(20000, Math.floor(left / 6))),
    deadline,
  };
}
