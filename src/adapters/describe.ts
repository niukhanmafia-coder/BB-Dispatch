/**
 * Secret-free descriptions of a JSON reply from a source, for error messages and logs when a
 * reply is not in the expected format. Only the reply's structure is described: list sizes,
 * field names (simple names only) and a short `message`-style text if the source sent one.
 * Values (AWBs, names, addresses, keys) are never included.
 */

const SAFE_KEY = /^[A-Za-z0-9_]{1,40}$/;
const MESSAGE_KEY = /^(message|msg|error|errors|title|detail|description|errormessage|status|statusmessage)$/i;

function fieldsOf(v: unknown, max = 8): string[] {
  return v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v as object).filter((k) => SAFE_KEY.test(k)).slice(0, max) : [];
}

/** A JSON reply that is itself a JSON text (encoded twice), decoded once more; else the reply unchanged. */
export function decodeTwice(data: unknown): unknown {
  if (typeof data !== "string") return data;
  const t = data.trim();
  if (!t.startsWith("[") && !t.startsWith("{")) return data;
  try {
    return JSON.parse(t);
  } catch {
    return data;
  }
}

/** e.g. `JSON object with keys success, data; lists under data (12 items, fields Code, ScanDescEN); message: "…"` */
export function describeJson(data: unknown): string {
  if (data === null || data === undefined) return "an empty reply";
  if (Array.isArray(data)) {
    const f = fieldsOf(data[0]);
    return `JSON list of ${data.length} item(s)${f.length ? ` with fields ${f.join(", ")}` : ""}`;
  }
  if (typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => SAFE_KEY.test(k)).slice(0, 12);
    const parts = [`JSON object with keys ${keys.join(", ") || "(none)"}`];
    const lists = keys
      .filter((k) => Array.isArray(obj[k]))
      .map((k) => {
        const arr = obj[k] as unknown[];
        const f = fieldsOf(arr[0]);
        return `${k} (${arr.length} items${f.length ? `, fields ${f.join(", ")}` : ""})`;
      });
    if (lists.length) parts.push(`lists under ${lists.join("; ")}`);
    const nested = keys
      .filter((k) => obj[k] && typeof obj[k] === "object" && !Array.isArray(obj[k]))
      .map((k) => `${k} {${fieldsOf(obj[k]).join(", ")}}`);
    if (nested.length) parts.push(`objects ${nested.join("; ")}`);
    const msgKey = keys.find((k) => MESSAGE_KEY.test(k) && typeof obj[k] === "string");
    if (msgKey) parts.push(`${msgKey}: "${String(obj[msgKey]).replace(/\s+/g, " ").slice(0, 120)}"`);
    return parts.join("; ");
  }
  if (typeof data === "string") {
    const inner = decodeTwice(data);
    return inner !== data ? `a JSON text that itself holds ${describeJson(inner)}` : `a JSON text of ${data.length} characters`;
  }
  return `JSON ${typeof data}`;
}

/** Keys under which APIs commonly wrap a list: {data: [...]}, {Result: [...]}, ... */
const WRAPPER_KEYS = ["data", "result", "results", "items", "list", "value", "values", "response", "payload", "shipments", "trackings", "tracking", "statuses"];

/**
 * The list a reply carries: the reply itself when it is a list, else the single list found
 * under a common wrapper key (case-insensitive), else under the only array-valued key.
 * Null when there is no unambiguous list.
 */
export function unwrapList(reply: unknown): unknown[] | null {
  const data = decodeTwice(reply);
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
  for (const w of WRAPPER_KEYS) {
    const k = lower.get(w);
    if (k && Array.isArray(obj[k])) return obj[k] as unknown[];
  }
  const arrays = Object.keys(obj).filter((k) => Array.isArray(obj[k]));
  return arrays.length === 1 ? (obj[arrays[0]] as unknown[]) : null;
}
