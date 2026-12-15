/**
 * Secret-free descriptions of a JSON reply from a source, for error messages and logs when a
 * reply is not in the expected format. Only the reply's structure is described: list sizes,
 * field names (simple names only) and, for a `message`-style field, a fixed phrase for what
 * it says (see classifyMessage) — never its text. Values (AWBs, names, phone numbers,
 * addresses, keys) are never included: an error text can quote any of them.
 */

// A field name, never a value used as a key: names holding a long number (an AWB, a phone
// number) are left out.
const SAFE_KEY = /^(?![^]*\d{5})[A-Za-z0-9_]{1,40}$/;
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
    if (msgKey) parts.push(describeMessage(msgKey, String(obj[msgKey])));
    return parts.join("; ");
  }
  if (typeof data === "string") {
    const inner = decodeTwice(data);
    return inner !== data ? `a JSON text that itself holds ${describeJson(inner)}` : `a JSON text of ${data.length} characters`;
  }
  return `JSON ${typeof data}`;
}

/**
 * A fixed phrase for what an error text says, or null. The text itself is never passed on:
 * it can quote AWBs, customer names, phone numbers or the API key.
 */
export function classifyMessage(text: string): string | null {
  const t = text.toLowerCase();
  if (/\b(max|maximum|limit|limits|exceeds?|exceeded|too many|too large|too long)\b/.test(t)) return "the request is too large";
  if (/(api ?key|unauthori[sz]ed|not authori[sz]ed|forbidden|access denied|permission|credential)/.test(t)) return "the API key was refused";
  if (/\b(invalid|not valid|incorrect|wrong|not found|does not exist|doesn't exist|unknown)\b/.test(t) && /\b(awbs?|waybills?|shipments?|tracking)\b/.test(t)) return "an AWB is not valid";
  if (/(invalid|malformed|bad request|format|deserializ|could not be converted|json|required|must be|validation)/.test(t)) return "the request format is not accepted";
  return null;
}

function describeMessage(key: string, text: string): string {
  const phrase = classifyMessage(text);
  return phrase ? `${key} says ${phrase}` : `${key} of ${text.length} characters`;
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
