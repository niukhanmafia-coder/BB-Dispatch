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
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, reason: string, delayMs: number) => void;
  /** Default "follow". The Shopify tracking writer uses "manual": a 3xx then fails the call. */
  redirect?: RequestRedirect;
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
    timeoutMs = 20000,
    maxRetries = 4,
    baseDelayMs = 500,
    maxDelayMs = 20000,
    fetchImpl = fetch as FetchLike,
    sleep = defaultSleep,
    onRetry,
    redirect,
  } = opts;

  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        ...(redirect ? { redirect } : {}),
      });
    } catch (e) {
      clearTimeout(timer);
      const reason = e instanceof Error ? (e.name === "AbortError" ? "timeout" : e.message) : "network error";
      if (attempt < maxRetries) {
        const d = backoffDelay(attempt, baseDelayMs, maxDelayMs);
        onRetry?.(attempt + 1, reason, d);
        await sleep(d);
        attempt++;
        continue;
      }
      throw new SourceHttpError(`Request failed after ${attempt + 1} attempt(s): ${reason}`, null, true);
    }
    clearTimeout(timer);

    if (res.status === 429 || res.status >= 500) {
      if (attempt < maxRetries) {
        const d = backoffDelay(attempt, baseDelayMs, maxDelayMs, res.headers.get("retry-after"));
        onRetry?.(attempt + 1, `HTTP ${res.status}`, d);
        await sleep(d);
        attempt++;
        continue;
      }
      const text = await safeText(res);
      throw new SourceHttpError(`HTTP ${res.status} after ${attempt + 1} attempt(s)`, res.status, true, text);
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
