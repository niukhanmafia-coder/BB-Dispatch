/**
 * Alex's model and spending guard.
 *
 * Only Claude Sonnet models may be used: ALEX_MODEL must start with "claude-sonnet-";
 * anything else is ignored and the default (claude-sonnet-5-5) is used instead.
 * Every call's tokens and cost are written to alex_usage. Once the monthly, daily or
 * per-user daily budget is spent, Alex stops calling the API and answers from the
 * rule-based layer until the window resets. Set a spend limit in the Anthropic Console
 * too: that is the only cap that also covers keys used outside this app.
 */
import { and, eq, gte, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import * as s from "@/db/schema";
import { log } from "@/lib/log";
import { isEmbeddedDemoDb } from "@/lib/demo";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
const SONNET = /^claude-sonnet-[a-z0-9-]+$/;

/** USD per million tokens. Sonnet 5.5: $2 input, $10 output, $0.10 cache read; 5-minute cache writes at 1.25x input. */
export const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
const FALLBACK_PRICE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }; // conservative for other Sonnet ids

export type Effort = "low" | "medium" | "high";

function num(name: string, dflt: number) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

export function resolveModel(requested = process.env.ALEX_MODEL) {
  const m = (requested ?? "").trim();
  if (!m) return DEFAULT_MODEL;
  if (SONNET.test(m)) return m;
  log.warn("ALEX_MODEL is not a Claude Sonnet model; using the default", { requested: m.slice(0, 60), model: DEFAULT_MODEL });
  return DEFAULT_MODEL;
}

export function aiConfig() {
  const key = process.env.ANTHROPIC_API_KEY;
  // Off with the embedded demo database: its spend records (and so the budget caps) live in
  // a per-instance in-memory copy that resets on every cold start, so no cap would hold.
  const enabled = process.env.ALEX_ENABLED !== "false" && !!key && !isEmbeddedDemoDb();
  const effort = (["low", "medium", "high"] as const).find((e) => e === process.env.ALEX_EFFORT) ?? "medium";
  return {
    enabled,
    key,
    model: resolveModel(),
    effort: effort as Effort,
    maxTokens: Math.min(num("ALEX_MAX_TOKENS", 4000), 16000),
    maxIterations: Math.min(Math.max(num("ALEX_MAX_TOOL_ROUNDS", 6), 1), 12),
    budget: {
      monthlyUsd: num("ALEX_MONTHLY_BUDGET_USD", 80),
      dailyUsd: num("ALEX_DAILY_BUDGET_USD", 8),
      userDailyUsd: num("ALEX_USER_DAILY_BUDGET_USD", 3),
    },
  };
}

export interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costOf(model: string, u: Usage) {
  const p = PRICES[model] ?? FALLBACK_PRICE;
  return ((u.input_tokens ?? 0) * p.input + (u.output_tokens ?? 0) * p.output + (u.cache_read_input_tokens ?? 0) * p.cacheRead + (u.cache_creation_input_tokens ?? 0) * p.cacheWrite) / 1_000_000;
}

export async function recordUsage(db: DB, row: { userId: string | null; conversationId?: string | null; kind: "chat" | "brief"; model: string; usage: Usage[] }) {
  const sum = row.usage.reduce<Required<{ [K in keyof Usage]: number }>>(
    (a, u) => ({
      input_tokens: a.input_tokens + (u.input_tokens ?? 0),
      output_tokens: a.output_tokens + (u.output_tokens ?? 0),
      cache_read_input_tokens: a.cache_read_input_tokens + (u.cache_read_input_tokens ?? 0),
      cache_creation_input_tokens: a.cache_creation_input_tokens + (u.cache_creation_input_tokens ?? 0),
    }),
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  );
  const cost = costOf(row.model, sum);
  await db.insert(s.alexUsage).values({
    userId: row.userId,
    conversationId: row.conversationId ?? null,
    kind: row.kind,
    model: row.model,
    inputTokens: sum.input_tokens,
    outputTokens: sum.output_tokens,
    cacheReadTokens: sum.cache_read_input_tokens,
    cacheWriteTokens: sum.cache_creation_input_tokens,
    costUsd: cost,
  });
  return cost;
}

const startOfUtcMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

async function spentSince(db: DB, since: Date, userId?: string | null) {
  const where = userId ? and(gte(s.alexUsage.at, since), eq(s.alexUsage.userId, userId)) : gte(s.alexUsage.at, since);
  const [r] = await db.select({ v: sql<number>`coalesce(sum(${s.alexUsage.costUsd}), 0)::float8` }).from(s.alexUsage).where(where);
  return Number(r?.v ?? 0);
}

export async function budgetStatus(db: DB, userId: string | null, now = new Date()) {
  const b = aiConfig().budget;
  const [month, day, mine] = await Promise.all([spentSince(db, startOfUtcMonth(now)), spentSince(db, startOfUtcDay(now)), userId ? spentSince(db, startOfUtcDay(now), userId) : Promise.resolve(0)]);
  let blocked: string | null = null;
  if (month >= b.monthlyUsd) blocked = `Monthly AI budget reached ($${month.toFixed(2)} of $${b.monthlyUsd})`;
  else if (day >= b.dailyUsd) blocked = `Today's AI budget reached ($${day.toFixed(2)} of $${b.dailyUsd})`;
  else if (userId && mine >= b.userDailyUsd) blocked = `Your daily AI budget reached ($${mine.toFixed(2)} of $${b.userDailyUsd})`;
  return { monthUsd: month, dayUsd: day, userDayUsd: mine, ...b, blocked };
}

/** "claude-sonnet-5-5" -> "Sonnet 5.5" for chips and the status bar. */
export function modelLabel(id: string | null | undefined) {
  if (!id) return "Rule-based";
  const m = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}
