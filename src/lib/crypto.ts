/**
 * Encryption at rest for Shopify tokens (AES-256-GCM, Node crypto only).
 *
 * Key: TOKEN_ENCRYPTION_KEY = 32 random bytes, base64 (generate with `openssl rand -base64 32`).
 * Without it, the key is derived from SHOPIFY_CLIENT_SECRET (HKDF-SHA256) and recorded as key
 * version 0, so "Connect store" works with no extra setting. Rows sealed that way stay readable
 * after TOKEN_ENCRYPTION_KEY is added later (they are re-sealed with it on their next refresh).
 * If the app's client secret is rotated in the Shopify Dev Dashboard, those rows no longer open:
 * the page then asks the Admin to press Reconnect.
 * Rotation: set the new key in TOKEN_ENCRYPTION_KEY, raise TOKEN_ENCRYPTION_KEY_VERSION by one
 * and move the old key to TOKEN_ENCRYPTION_KEY_PREVIOUS; rows sealed with the old key still
 * open (their key_version is one lower) and are re-sealed with the new key on their next
 * token refresh (expiring tokens refresh about every hour).
 *
 * Every value gets a fresh random 12-byte IV, and the "additional authenticated data" binds
 * it to the store, the shop domain and the token kind, so a ciphertext copied to another row
 * or column does not open. Values are never logged; errors never contain them.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const PREFIX = "v1";

export class TokenKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenKeyError";
  }
}

function decodeKey(raw: string | undefined): Buffer | null {
  const v = raw?.trim();
  if (!v) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return buf.length === 32 ? buf : null;
}

/** Key version recorded for values sealed with the key derived from SHOPIFY_CLIENT_SECRET. */
export const DERIVED_KEY_VERSION = 0;

/** A 32-byte key derived from the Shopify app's client secret, or null when it is not set. */
function derivedKey(): Buffer | null {
  const secret = process.env.SHOPIFY_CLIENT_SECRET?.trim();
  if (!secret) return null;
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("bb-dispatch", "utf8"), Buffer.from("shopify-token-encryption v1", "utf8"), 32));
}

/** Whether TOKEN_ENCRYPTION_KEY is present at all (a bad value is still "present": never fall back silently). */
const explicitKeySet = () => !!process.env.TOKEN_ENCRYPTION_KEY?.trim();

/** Current key version: TOKEN_ENCRYPTION_KEY_VERSION (default 1), or 0 when the key is derived from SHOPIFY_CLIENT_SECRET. */
export function tokenKeyVersion(): number {
  if (!explicitKeySet()) return DERIVED_KEY_VERSION;
  const n = Number(process.env.TOKEN_ENCRYPTION_KEY_VERSION?.trim() || "1");
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 1;
}

/**
 * Whether tokens can be encrypted. Names of settings only, never values: the reason is shown
 * to the Admin / Owner next to a disabled "Connect store" button.
 */
export function tokenKeyStatus(): { ok: true } | { ok: false; reason: string } {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!raw) {
    if (derivedKey()) return { ok: true };
    return { ok: false, reason: "SHOPIFY_CLIENT_SECRET is not set on the server, so saved Shopify connections cannot be encrypted. Add the Dispatch Control app's client secret in Vercel (or set TOKEN_ENCRYPTION_KEY, created with `openssl rand -base64 32`) and redeploy." };
  }
  if (!decodeKey(raw)) return { ok: false, reason: "TOKEN_ENCRYPTION_KEY is not valid: it must be 32 random bytes written as base64 (create one with `openssl rand -base64 32`), or remove it from Production to use the key derived from the Shopify client secret." };
  return { ok: true };
}

function keyFor(version: number): Buffer {
  if (version === DERIVED_KEY_VERSION) {
    const k = derivedKey();
    if (k) return k;
    throw new TokenKeyError("This value was sealed with the key derived from SHOPIFY_CLIENT_SECRET, which is not set.");
  }
  const current = tokenKeyVersion();
  if (version === current) {
    const k = decodeKey(process.env.TOKEN_ENCRYPTION_KEY);
    if (!k) throw new TokenKeyError("The token encryption key is missing or invalid.");
    return k;
  }
  if (version === current - 1) {
    const k = decodeKey(process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS);
    if (k) return k;
  }
  throw new TokenKeyError("This value was sealed with an encryption key the server no longer has.");
}

const b64u = (b: Buffer) => b.toString("base64url");

/** Additional authenticated data for one token column. */
export function tokenAad(storeId: string, shopDomain: string, kind: "access" | "refresh"): string {
  return `${storeId}|${shopDomain.toLowerCase()}|${kind}`;
}

/** Encrypts with the current key. Returns `v1:<iv>:<ciphertext>:<tag>` (base64url) and the key version. */
export function encryptSecret(plain: string, aad: string): { value: string; keyVersion: number } {
  const keyVersion = tokenKeyVersion();
  const key = keyFor(keyVersion);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { value: [PREFIX, b64u(iv), b64u(ct), b64u(tag)].join(":"), keyVersion };
}

/** Decrypts a value sealed by encryptSecret. Throws TokenKeyError (no value in the message) on any failure. */
export function decryptSecret(value: string, aad: string, keyVersion: number): string {
  const parts = value.split(":");
  if (parts.length !== 4 || parts[0] !== PREFIX) throw new TokenKeyError("Stored value is not in the expected format.");
  const [, ivS, ctS, tagS] = parts;
  const iv = Buffer.from(ivS, "base64url");
  const tag = Buffer.from(tagS, "base64url");
  if (iv.length !== 12 || tag.length !== 16) throw new TokenKeyError("Stored value is not in the expected format.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFor(keyVersion), iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(ctS, "base64url")), decipher.final()]).toString("utf8");
  } catch (e) {
    if (e instanceof TokenKeyError) throw e;
    throw new TokenKeyError("Stored value could not be decrypted (wrong key, or it belongs to another store).");
  }
}
