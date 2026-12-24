// Central sign-in must only ever ADD a way in: every failure has to come back
// as "no central user" quickly, so the local passkey login still shows.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "k".repeat(40);
let mode: "ok" | "viewer" | "badsig" | "otherapp" | "401" | "slow" = "ok";
let svcMode: "ok" | "person" | "deny" = "ok";

function sign(id: object, key = KEY) {
  const p = Buffer.from(JSON.stringify(id)).toString("base64url");
  return `v1.${p}.${createHmac("sha256", key).update(`v1.${p}`).digest("base64url")}`;
}

const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    if (mode === "slow") await Bun.sleep(3000);
    const authz = req.headers.get("authorization");
    if (authz) {
      if (svcMode === "deny") return new Response(null, { status: 403 });
      const exp = Math.floor(Date.now() / 1000) + 60;
      const id = svcMode === "person" ? { u: "sam", n: "K", r: "admin", a: "ai", exp } : { u: "svc:trader", n: "trader", r: "service", a: "ai", exp };
      return new Response(null, { status: 200, headers: { "X-Auth-Assertion": sign(id) } });
    }
    if (mode === "401") return new Response(null, { status: 401 });
    const exp = Math.floor(Date.now() / 1000) + 60;
    const id = { u: "sam", n: "Sam", r: mode === "viewer" ? "viewer" : "admin", a: mode === "otherapp" ? "dash" : "ai", exp };
    return new Response(null, { status: 200, headers: { "X-Auth-Assertion": sign(id, mode === "badsig" ? "x".repeat(40) : KEY) } });
  },
});

process.env.AIHOME_AUTH_KEY = KEY;
process.env.AIHOME_AUTH_PUBLIC_URL = "https://auth.example.com"; // with the key: the sso plugin is on
process.env.AIHOME_AUTH_URL = `http://127.0.0.1:${fake.port}`;
process.env.AIHOME_DATA_DIR = mkdtempSync(join(tmpdir(), "aihome-central-"));

let central: typeof import("./centralAuth");
let n = 0;
// A fresh token per case, so the 30 s / 10 s cache never answers for an earlier case.
const tok = () => (n++).toString(16).padStart(64, "0");

beforeAll(async () => {
  const auth = await import("./auth");
  auth.initAuth();
  await auth.createUser("sam", "correct horse battery", "Sam");
  central = await import("./centralAuth");
});
afterAll(() => fake.stop(true));
// (the last test stops the fake to play "auth is down")

describe("centralToken", () => {
  test("reads only a well-formed auth_session", () => {
    const t = "f".repeat(64);
    expect(central.centralToken(`a=b; auth_session=${t}; c=d`)).toBe(t);
    expect(central.centralToken("auth_session=short")).toBeNull();
    expect(central.centralToken(undefined)).toBeNull();
  });
});

describe("localUserFor", () => {
  test("same name, else the only user, else nobody", () => {
    expect(central.localUserFor("sam", [{ username: "sam" }])).toBe("sam");
    expect(central.localUserFor("k", [{ username: "sam" }])).toBe("sam");
    expect(central.localUserFor("k", [{ username: "a" }, { username: "b" }])).toBeNull();
  });
});

describe("centralUser", () => {
  test("a signed admin of app ai is the hub user", async () => {
    mode = "ok";
    expect((await central.centralUser(`auth_session=${tok()}`))?.username).toBe("sam");
  });

  for (const m of ["viewer", "badsig", "otherapp", "401"] as const) {
    test(`${m} is no central user`, async () => {
      mode = m;
      expect(await central.centralUser(`auth_session=${tok()}`)).toBeNull();
    });
  }

  test("a kat_ service token from auth names the service; a person, a refusal or a non-kat bearer does not", async () => {
    mode = "ok";
    svcMode = "ok";
    expect(await central.centralService("Bearer kat_0000aaaa_x", "POST", "/api/sessions/new")).toBe("trader");
    svcMode = "person";
    expect(await central.centralService("Bearer kat_0000bbbb_x", "POST", "/api/sessions/new")).toBeNull();
    svcMode = "deny";
    expect(await central.centralService("Bearer kat_0000cccc_x", "POST", "/api/sessions/new")).toBeNull();
    expect(await central.centralService("Bearer legacy-token", "POST", "/api/sessions/new")).toBeNull();
    expect(await central.centralService(undefined, "POST", "/api/sessions/new")).toBeNull();
    // a yes is cached: still trader after auth starts refusing
    expect(await central.centralService("Bearer kat_0000aaaa_x", "POST", "/api/sessions/new")).toBe("trader");
  });

  test("auth slow or down falls back within the timeout", async () => {
    mode = "slow";
    const t0 = Date.now();
    expect(await central.centralUser(`auth_session=${tok()}`)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2500);
    fake.stop(true); // auth down entirely
    expect(await central.centralUser(`auth_session=${tok()}`)).toBeNull();
  });

  test("no cookie is no central user, without calling auth", async () => {
    expect(await central.centralUser("other=1")).toBeNull();
  });
});
