import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import * as s from "@/db/schema";
import { can, canSignIn, ForbiddenError, type Permission } from "./rbac";

export const SESSION_COOKIE = "bbd_session";
const SESSION_HOURS = 12;
const MAX_FAILED = 8;
const LOCK_MINUTES = 15;

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  role: s.Role;
  storeIds: string[];
}

export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export async function loadUserScope(userId: string): Promise<CurrentUser | null> {
  const db = getDb();
  const [u] = await db.select().from(s.users).where(and(eq(s.users.id, userId), eq(s.users.active, true)));
  if (!u) return null;
  // In store order (ME, KSA, then stores added later). Admins see every store.
  let storeIds: string[];
  if (u.role === "admin") storeIds = (await db.select({ id: s.stores.id }).from(s.stores).orderBy(asc(s.stores.sortOrder), asc(s.stores.id))).map((x) => x.id);
  else
    storeIds = (
      await db
        .select({ id: s.userStores.storeId })
        .from(s.userStores)
        .innerJoin(s.stores, eq(s.stores.id, s.userStores.storeId))
        .where(eq(s.userStores.userId, u.id))
        .orderBy(asc(s.stores.sortOrder), asc(s.stores.id))
    ).map((x) => x.id);
  return { id: u.id, email: u.email, name: u.name, role: u.role, storeIds };
}

export async function getCurrentUser(): Promise<CurrentUser | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const db = getDb();
  const [sess] = await db.select().from(s.sessions).where(and(eq(s.sessions.id, hashToken(token)), gt(s.sessions.expiresAt, new Date())));
  if (!sess) return null;
  const u = await loadUserScope(sess.userId);
  // The role is re-read on every request: a user moved to a token-only role (the ALEX
  // service account) loses any open browser session at once. The agent API authenticates
  // bearer tokens through loadUserScope directly and is unaffected.
  if (!u || !canSignIn(u.role)) return null;
  return u;
}

export async function requireUser(): Promise<CurrentUser> {
  const u = await getCurrentUser();
  if (!u) redirect("/login");
  return u;
}

export async function requirePermission(p: Permission): Promise<CurrentUser> {
  const u = await requireUser();
  if (!can(u.role, p)) throw new ForbiddenError(p);
  return u;
}

export function assertStore(u: CurrentUser, storeId: string | null | undefined) {
  if (storeId && !u.storeIds.includes(storeId)) throw new ForbiddenError(`store ${storeId}`);
}

export async function login(email: string, password: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = getDb();
  const [u] = await db.select().from(s.users).where(sql`lower(${s.users.email}) = lower(${email.trim()})`);
  const generic = "Email or password is incorrect.";
  // Token-only roles (ALEX agent) cannot sign in; same message so the account is not revealed.
  if (!u || !u.active || !canSignIn(u.role)) {
    await bcrypt.compare(password, dummyHash()); // timing equalisation
    return { ok: false, error: generic };
  }
  if (u.lockedUntil && u.lockedUntil > new Date()) return { ok: false, error: "Account temporarily locked after repeated failed sign-ins. Try again later." };
  const ok = await bcrypt.compare(password, u.passwordHash);
  if (!ok) {
    const failed = u.failedLogins + 1;
    await db
      .update(s.users)
      .set({ failedLogins: failed >= MAX_FAILED ? 0 : failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60000) : null })
      .where(eq(s.users.id, u.id));
    return { ok: false, error: generic };
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600000);
  await db.insert(s.sessions).values({ id: hashToken(token), userId: u.id, expiresAt });
  await db.update(s.users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(s.users.id, u.id));
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" && process.env.INSECURE_COOKIES !== "true", path: "/", expires: expiresAt });
  return { ok: true };
}

export async function logout() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await getDb().delete(s.sessions).where(eq(s.sessions.id, hashToken(token)));
  jar.delete(SESSION_COOKIE);
}

let _dummy: string | null = null;
function dummyHash() {
  return (_dummy ??= bcrypt.hashSync("timing-equalisation", 11));
}

export async function hashPassword(pw: string) {
  return bcrypt.hash(pw, 11);
}
