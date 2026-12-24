// auth-client.ts: verify the identity a central auth service hands an app.
//
// Copy this one file into an app (server side). It has no dependencies and
// is versioned by the auth repo: when it changes, the auth repo's
// test/client.test.ts changes with it, and the apps re-copy it.
//
// nginx (the auth snippet) passes X-Auth-Assertion on every request it lets
// through. Check it with the app's key (AUTH_KEY, the same value auth holds
// for the app in AUTH_APP_KEYS) and trust only what it says; the plain
// X-Auth-User / X-Auth-Role headers are for logs, not decisions, because
// anything on the LAN can reach a host-network app port directly.
//
//   import { verifyAssertion } from "./auth-client";
//   const who = verifyAssertion(req.headers.get("x-auth-assertion"), "dash", process.env.AUTH_KEY!);
//   if (!who) return new Response("unauthorised", { status: 401 });
//   who.u  // "sam" or "svc:deploy-verify"
//   who.r  // the role in this app ("admin", "family", "service", ...)
import { createHmac, timingSafeEqual } from "node:crypto";

export const AUTH_CLIENT_VERSION = 1;

export interface AuthIdentity {
  /** username, or "svc:<token name>" for a service token */
  u: string;
  /** display name */
  n: string;
  /** role in this app; "service" for a service token */
  r: string;
  /** the app the assertion was made for */
  a: string;
  /** expiry, unix seconds */
  exp: number;
}

export function verifyAssertion(header: string | null | undefined, app: string, key: string, nowSeconds = Date.now() / 1000): AuthIdentity | null {
  if (!header || !key) return null;
  const parts = header.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const want = createHmac("sha256", key).update(`v1.${parts[1]}`).digest();
  const got = Buffer.from(parts[2], "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let id: AuthIdentity;
  try {
    id = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (id.a !== app || typeof id.exp !== "number" || id.exp < nowSeconds) return null;
  return id;
}

/** Where to send a browser to sign in and come back. */
export function loginUrl(returnTo: string, origin: string): string {
  return `${origin}/login?rd=${encodeURIComponent(returnTo)}`;
}
