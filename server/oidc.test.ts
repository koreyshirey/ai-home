// The OIDC flow against a fake provider: discovery, PKCE, a signed ID token.
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
let next = { sub: "u1", email: "sam@example.com", groups: [] as string[] };
const seen: { nonce?: string; challenge?: string; verifier?: string } = {};
const idp: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  async fetch(req): Promise<Response> {
    const u = new URL(req.url);
    const iss: string = `http://127.0.0.1:${idp.port}`;
    if (u.pathname === "/.well-known/openid-configuration")
      return Response.json({ issuer: iss, authorization_endpoint: `${iss}/authorize`, token_endpoint: `${iss}/token`, jwks_uri: `${iss}/jwks` });
    if (u.pathname === "/jwks") return Response.json({ keys: [jwk] });
    if (u.pathname === "/token") {
      const f = new URLSearchParams(await req.text());
      seen.verifier = f.get("code_verifier") ?? "";
      const ok = createHash("sha256").update(seen.verifier).digest("base64url") === seen.challenge;
      if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const id_token = await new SignJWT({ ...next, email_verified: true, nonce: seen.nonce, name: "Sam" })
        .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(iss).setAudience("ai-home").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return Response.json({ id_token, access_token: "x", token_type: "Bearer" });
    }
    return new Response("nf", { status: 404 });
  },
});

process.env.AIHOME_DATA_DIR = mkdtempSync(join(tmpdir(), "aihome-oidc-"));
process.env.AIHOME_OIDC_ISSUER = `http://127.0.0.1:${idp.port}`;
process.env.AIHOME_OIDC_CLIENT_ID = "ai-home";
process.env.AIHOME_OIDC_ALLOWED_USERS = "sam@example.com";
process.env.AIHOME_OIDC_ALLOWED_GROUPS = "admins";

let app: Hono;
let signedIn: string[] = [];
let auth: typeof import("./auth");
beforeAll(async () => {
  auth = await import("./auth");
  auth.initAuth();
  const { mountOidc } = await import("./oidc");
  app = new Hono();
  mountOidc(app, (_c, u) => void signedIn.push(u));
});

async function roundTrip() {
  const r1 = await app.request("/auth/oidc/login?rd=/s/abc");
  expect(r1.status).toBe(302);
  const to = new URL(r1.headers.get("location")!);
  seen.nonce = to.searchParams.get("nonce")!;
  seen.challenge = to.searchParams.get("code_challenge")!;
  expect(to.searchParams.get("code_challenge_method")).toBe("S256");
  expect(to.searchParams.get("redirect_uri")).toBe("http://localhost:8893/auth/oidc/callback");
  const state = to.searchParams.get("state")!;
  return { state, res: await app.request(`/auth/oidc/callback?code=c1&state=${state}`) };
}

test("an allowed user signs in, and the first one creates the account", async () => {
  expect(auth.hasUsers()).toBe(false);
  const { res } = await roundTrip();
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/s/abc");
  expect(signedIn).toEqual(["sam"]);
  expect(auth.hasUsers()).toBe(true);
});

test("someone not on the lists is refused; a group member gets in", async () => {
  signedIn = [];
  next = { sub: "u2", email: "eve@example.com", groups: [] };
  expect((await roundTrip()).res.status).toBe(403);
  expect(signedIn).toEqual([]);
  next = { sub: "u3", email: "kim@example.com", groups: ["admins"] };
  expect((await roundTrip()).res.status).toBe(302);
  expect(signedIn).toEqual(["sam"]); // always the one account
});

test("a state is single-use", async () => {
  next = { sub: "u1", email: "sam@example.com", groups: [] };
  const { state } = await roundTrip();
  expect((await app.request(`/auth/oidc/callback?code=c1&state=${state}`)).status).toBe(400);
});
