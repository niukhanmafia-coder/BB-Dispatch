/**
 * Structured JSON logger with secret redaction. Never pass raw request headers or
 * customer data to it; redaction is a safety net, not a licence.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;
const SECRET_KEYS = /(token|secret|password|api[-_]?key|authorization|cookie|passkey|session)/i;
const PATTERNS: [RegExp, string][] = [
  [/shpat_[A-Za-z0-9]+/g, "shpat_[redacted]"],
  [/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-[redacted]"],
  [/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]"],
];

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  // Database errors end with the query's parameter values ("\nparams: …"): never written.
  if (typeof value === "string") return PATTERNS.reduce((s, [re, r]) => s.replace(re, r), value.replace(/\nparams:[^]*$/, "\nparams: [redacted]"));
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redact(value.message) };
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "[redacted]" : redact(v, depth + 1)]));
  }
  return value;
}

function threshold(): number {
  const l = (process.env.LOG_LEVEL as Level) ?? "info";
  return LEVELS[l] ?? LEVELS.info;
}

function write(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (LEVELS[level] < threshold()) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg: redact(msg), ...(fields ? (redact(fields) as object) : {}) });
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => write("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => write("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => write("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => write("error", m, f),
};
