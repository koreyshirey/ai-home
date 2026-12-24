// Central sign-in (the design notes): a second way in, never the only one.
//
// AI Home is the person's interface to their agents, so it is NOT behind a
// reverse-proxy auth gate. When a request has no local session, the hub
// itself asks the auth service's /verify (short timeout) with the browser's
// central session cookie (config centralAuth.cookie). Anything other than a clean, signed
// "admin of app ai" answer (auth down, slow, signed out, wrong role, bad
// signature) means "no central user" and the normal passkey login shows.
// The local login is the break-glass and stays for good.
//
// AIHOME_AUTH_KEY: the hub's key at the auth service (app "ai").
// Empty = central sign-in off. AIHOME_AUTH_URL defaults to a local auth.
import config from "./config";
import { verifyAssertion } from "./auth-client";
import { getUser, listUsers, type User } from "./auth";

// Read live: the sso plugin's settings can change while the hub runs.
const ca = config.centralAuth;
const TIMEOUT_MS = 1500;
const HIT_MS = 30_000; // a yes is reused for 30 s
const MISS_MS = 10_000; // a no (or auth down) for 10 s, so a dead auth costs one timeout per 10 s
const MAX_CACHE = 200;

const cache = new Map<string, { username: string | null; until: number }>();

/** Person sign-in: the sso plugin is on. (Service tokens need only the key.) */
export function centralAuthEnabled(): boolean {
  return !!(config.pluginsOn.sso && ca.key);
}

/** The central session token from a Cookie header, if any. */
export function centralToken(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === ca.cookie) {
      const v = part.slice(i + 1).trim();
      return /^[0-9a-f]{64}$/.test(v) ? v : null;
    }
  }
  return null;
}

/** Map a central identity to the hub's user: same username, else the hub's only user. */
export function localUserFor(username: string, users: { username: string }[]): string | null {
  if (users.some((u) => u.username === username)) return username;
  return users.length === 1 ? users[0].username : null;
}

async function ask(token: string): Promise<string | null> {
  try {
    const res = await fetch(`${ca.url}/verify`, {
      headers: {
        Cookie: `${ca.cookie}=${token}`,
        "X-Auth-App": "ai",
        "X-Original-Method": "GET",
        "X-Original-URI": "/",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) return null;
    const who = verifyAssertion(res.headers.get("x-auth-assertion"), "ai", ca.key);
    if (!who || who.r !== "admin" || who.u.startsWith("svc:")) return null;
    return localUserFor(who.u, listUsers());
  } catch {
    return null; // auth down or slow: fall back to the local login
  }
}

/** The hub user a central sign-in stands for, or null. Never throws. */
export async function centralUser(cookieHeader: string | undefined): Promise<User | null> {
  if (!centralAuthEnabled()) return null;
  const token = centralToken(cookieHeader);
  if (!token) return null;
  const now = Date.now();
  let hit = cache.get(token);
  if (!hit || hit.until < now) {
    const username = await ask(token);
    hit = { username, until: now + (username ? HIT_MS : MISS_MS) };
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(token, hit);
  }
  return hit.username ? getUser(hit.username) ?? null : null;
}

// ── Service tokens (kat_…) from auth ────────────────────────────────────
// Tools that drive sessions headlessly (the trading desk) present a kat_
// token minted by the auth service. The hub asks auth's /verify
// (app "ai") and accepts only a signed service identity; the routes a
// service may use stay this hub's (serviceRouteAllowed in serviceAuth.ts).
// A yes is cached 5 minutes per token, method and path, so the desk's
// polling doesn't hit auth on every call; a no for 10 s.
const SVC_HIT_MS = 5 * 60_000;
const svcCache = new Map<string, { name: string | null; until: number }>();

export async function centralService(authorization: string | undefined, method: string, path: string): Promise<string | null> {
  if (!ca.key || !authorization?.startsWith("Bearer kat_")) return null;
  const key = `${authorization}|${method}|${path}`;
  const now = Date.now();
  const hit = svcCache.get(key);
  if (hit && hit.until > now) return hit.name;
  let name: string | null = null;
  try {
    const res = await fetch(`${ca.url}/verify`, {
      headers: { Authorization: authorization, "X-Auth-App": "ai", "X-Original-Method": method, "X-Original-URI": path },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 200) {
      const who = verifyAssertion(res.headers.get("x-auth-assertion"), "ai", ca.key);
      if (who && who.r === "service" && who.u.startsWith("svc:")) name = who.u.slice(4);
    }
  } catch {
    name = null; // auth down: no service access (a person still has the passkey login)
  }
  if (svcCache.size >= MAX_CACHE) svcCache.clear();
  svcCache.set(key, { name, until: now + (name ? SVC_HIT_MS : MISS_MS) });
  return name;
}
