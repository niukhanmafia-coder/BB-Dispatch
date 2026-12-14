/**
 * Configuration for the OpenClaw hand-off ("Send to ALEX"), read from env on the server.
 * The hook token is NOT read here: only notifyOpenClaw reads it, right before the POST.
 */
import { isDemoMode } from "@/lib/demo";

export type OpenClawMode = "configured" | "not_configured" | "demo" | "invalid";
export interface OpenClawConfig {
  mode: OpenClawMode;
  reason?: string;
  url?: URL;
  agentId?: string;
  deliver: boolean;
  timeoutSeconds: number;
}

const val = (k: string) => {
  const v = process.env[k]?.trim();
  return v ? v : undefined;
};
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function openclawConfig(): OpenClawConfig {
  const deliver = val("OPENCLAW_DELIVER") === "true";
  const t = Number(val("OPENCLAW_TIMEOUT_SECONDS") ?? 900);
  const timeoutSeconds = Number.isInteger(t) && t >= 30 && t <= 3600 ? t : 900;
  const base = { deliver, timeoutSeconds };
  // Demo data must never reach the real ALEX unless explicitly allowed.
  if (isDemoMode() && val("OPENCLAW_ALLOW_IN_DEMO") !== "true") return { ...base, mode: "demo", reason: "Demo mode – requests are saved, not sent" };
  const rawUrl = val("OPENCLAW_HOOK_URL");
  const hasToken = !!val("OPENCLAW_HOOK_TOKEN");
  if (!rawUrl && !hasToken) return { ...base, mode: "not_configured", reason: "ALEX is not connected yet – requests are saved and ALEX can collect them" };
  if (!rawUrl) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL is not set" };
  if (!hasToken) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_TOKEN is not set" };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL is not a valid URL" };
  }
  if (url.search || rawUrl.includes("?")) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL must not contain a query string" };
  if (url.username || url.password) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL must not contain a user name or password" };
  if (url.hash) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL must not contain a #fragment" };
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL must use https:// (http is allowed only for localhost)" };
  // A gateway base URL ("https://alex.example.ts.net") gets the hook path added; any other
  // path must already be the agent hook, so a wrong path is flagged before anything is sent.
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "") url.pathname = "/hooks/agent";
  else if (!path.endsWith("/hooks/agent")) return { ...base, mode: "invalid", reason: "OPENCLAW_HOOK_URL must be the gateway address or end in /hooks/agent" };
  else url.pathname = path;
  const agentId = val("OPENCLAW_AGENT_ID");
  if (agentId && !/^[A-Za-z0-9_.-]{1,64}$/.test(agentId)) return { ...base, mode: "invalid", reason: "OPENCLAW_AGENT_ID may only contain letters, digits, '.', '_' and '-'" };
  return { ...base, mode: "configured", url, agentId };
}

/** Public base URL for links in messages to ALEX (no trailing slash; "" = relative). */
export function appBaseUrl(): string {
  const v = val("APP_BASE_URL") ?? (val("VERCEL_PROJECT_PRODUCTION_URL") ? `https://${val("VERCEL_PROJECT_PRODUCTION_URL")}` : "");
  return v.replace(/\/+$/, "");
}
