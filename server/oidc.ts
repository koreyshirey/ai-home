// OpenID Connect sign-in (the oidc plugin, docs/SIGN-IN.md): authorization
// code flow with PKCE, state and nonce; the ID token is verified against the
// provider's JWKS (issuer, audience, expiry, nonce). Only the users or groups
// in the plugin's allow lists get in, and they sign in as the one AI Home
// account. With no account yet, the first allowed sign-in creates it.
//
//   GET /auth/oidc/login?rd=/path   → the provider
//   GET /auth/oidc/callback         ← the provider; sets the session cookie
import { createHash, randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import config, { features } from "./config";
import { createUser, hasUsers, listUsers } from "./auth";
import { clearSetupCode, randomPassword } from "./firstRun";

interface Meta { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; token_endpoint_auth_methods_supported?: string[] }
let disc: { issuer: string; at: number; meta: Meta; jwks: ReturnType<typeof createRemoteJWKSet> } | null = null;
const pending = new Map<string, { nonce: string; verifier: string; rd: string; at: number }>();
const PENDING_MS = 10 * 60_000;
const b64url = (b: Buffer) => b.toString("base64url");
const list = (s: string) => s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

async function discover(): Promise<NonNullable<typeof disc>> {
  const issuer = config.oidc.issuer.replace(/\/$/, "");
  if (disc && disc.issuer === issuer && Date.now() - disc.at < 3600_000) return disc;
  const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`discovery failed: HTTP ${r.status}`);
  const meta = (await r.json()) as Meta;
  if (!meta.authorization_endpoint || !meta.token_endpoint || !meta.jwks_uri) throw new Error("discovery document is missing endpoints");
  disc = { issuer, at: Date.now(), meta, jwks: createRemoteJWKSet(new URL(meta.jwks_uri)) };
  return disc;
}

const redirectUri = () => `${config.origin}/auth/oidc/callback`;

/** Is this ID token's subject on the allow lists? Exported for tests. */
export function allowed(claims: JWTPayload & Record<string, unknown>): string | null {
  const users = list(config.oidc.allowedUsers);
  const groups = list(config.oidc.allowedGroups);
  const email = typeof claims.email === "string" && claims.email_verified !== false ? claims.email.toLowerCase() : null;
  const sub = String(claims.sub ?? "").toLowerCase();
  if (users.length && ((email && users.includes(email)) || (sub && users.includes(sub)))) return email ?? sub;
  const g = claims[config.oidc.groupsClaim || "groups"];
  const have = (Array.isArray(g) ? g : typeof g === "string" ? [g] : []).map((x) => String(x).toLowerCase());
  if (groups.length && have.some((x) => groups.includes(x))) return email ?? sub;
  return null;
}

function page(c: Context, status: number, msg: string) {
  const esc = msg.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
  return c.html(`<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;background:#0b0d12;color:#ddd;padding:2rem"><h3>AI Home sign-in</h3><p>${esc}</p><p><a style="color:#7cc4ff" href="/">Back to AI Home</a></p>`, status as 400);
}

export function mountOidc(app: Hono<any>, signIn: (c: Context, username: string) => void) {
  app.get("/auth/oidc/login", async (c) => {
    if (!features().oidc) return page(c, 404, "OpenID Connect sign-in is not set up on this hub.");
    try {
      const { meta } = await discover();
      const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(48));
      const rd = c.req.query("rd") ?? "/";
      for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
      pending.set(state, { nonce, verifier, rd: rd.startsWith("/") && !rd.startsWith("//") ? rd : "/", at: Date.now() });
      const u = new URL(meta.authorization_endpoint);
      u.search = new URLSearchParams({
        response_type: "code",
        client_id: config.oidc.clientId,
        redirect_uri: redirectUri(),
        scope: config.oidc.scopes || "openid email profile",
        state,
        nonce,
        code_challenge: b64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
      }).toString();
      return c.redirect(u.toString());
    } catch (e) {
      console.error("[oidc] login:", (e as Error).message);
      return page(c, 502, `The identity provider did not answer: ${(e as Error).message}`);
    }
  });

  app.get("/auth/oidc/callback", async (c) => {
    if (!features().oidc) return page(c, 404, "OpenID Connect sign-in is not set up on this hub.");
    const err = c.req.query("error");
    if (err) return page(c, 400, `The identity provider refused: ${err} ${c.req.query("error_description") ?? ""}`);
    const p = pending.get(c.req.query("state") ?? "");
    if (!p || Date.now() - p.at > PENDING_MS) return page(c, 400, "This sign-in expired or was already used. Start again.");
    pending.delete(c.req.query("state")!);
    try {
      const { meta, jwks } = await discover();
      const body = new URLSearchParams({ grant_type: "authorization_code", code: c.req.query("code") ?? "", redirect_uri: redirectUri(), code_verifier: p.verifier, client_id: config.oidc.clientId });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
      if (config.oidc.clientSecret) {
        const methods = meta.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
        if (methods.includes("client_secret_basic")) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(config.oidc.clientId)}:${encodeURIComponent(config.oidc.clientSecret)}`).toString("base64")}`;
        else body.set("client_secret", config.oidc.clientSecret);
      }
      const r = await fetch(meta.token_endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
      const tok = (await r.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
      if (!r.ok || !tok.id_token) throw new Error(tok.error_description || tok.error || `token endpoint: HTTP ${r.status}`);
      const { payload } = await jwtVerify(tok.id_token, jwks, { issuer: meta.issuer, audience: config.oidc.clientId });
      if (payload.nonce !== p.nonce) throw new Error("nonce mismatch");
      const claims = payload as JWTPayload & Record<string, unknown>;
      const who = allowed(claims);
      if (!who) {
        console.log(`[oidc] refused ${claims.email ?? claims.sub}`);
        return page(c, 403, `${claims.email ?? claims.sub} is not on this hub's allow list (Settings → Plugins → OpenID Connect).`);
      }
      let username = listUsers()[0]?.username;
      if (!hasUsers()) {
        const base = String(claims.preferred_username ?? (typeof claims.email === "string" ? claims.email.split("@")[0] : "") ?? "owner").toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 32);
        const name = /^[a-z0-9_]{2,32}$/.test(base) ? base : "owner";
        await createUser(name, randomPassword(), String(claims.name ?? name));
        clearSetupCode();
        username = name;
        console.log(`[oidc] created the account ${name} for ${who}`);
      }
      signIn(c, username!);
      console.log(`[oidc] signed in ${who}`);
      return c.redirect(p.rd);
    } catch (e) {
      console.error("[oidc] callback:", (e as Error).message);
      return page(c, 400, `Sign-in failed: ${(e as Error).message}`);
    }
  });
}
