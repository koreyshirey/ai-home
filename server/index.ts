import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { serveStatic, createBunWebSocket } from "hono/bun";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import type { Context } from "hono";
import type { ServerWebSocket } from "bun";
import config, { clientConfig, features } from "./config";
import { serviceApp, serviceRouteAllowed } from "./serviceAuth";
import { knownApps, validApp, withApp } from "./apps";
import { appsApi } from "./appsApi";
import { adoptOnBoot } from "./appAdopt";
import { centralService, centralUser } from "./centralAuth";
import { initAuth, hasUsers, createUser, verifyLogin, createSession, getSessionUser, destroySession, getUser, ownerName, type User } from "./auth";
import { initPasskeys, registrationOptions, registrationVerify, loginOptions, loginVerify, listPasskeys, deletePasskey } from "./passkeys";
import { api } from "./api";
import { web } from "./web";
import { archiveSyntheticSessions } from "./transcript";
import { applyBackfills } from "./backfills";
import { initPush, vapidPublicKey, addSubscription, removeSubscription, subscriptionCount, sendToAll } from "./push";
import { agentOpened, agentClosed, agentMessage, addUiClient, removeUiClient, uiMessage, broadcast, type AgentConn } from "./agents";
import { recoverUnparsed, setSessionsChangedHandler, reindexAll, reindexOnBootIfNeeded, INDEX_VERSION, diskPath } from "./ingest";
import { db, setMeta } from "./db";
import { startUsageBackfill, warmUsage } from "./usage";
import { startScanner } from "./git";
import { startRetention } from "./retention";
import { startDeploys } from "./deploys";
import { deploysApi } from "./deploysApi";
import { schedulesApi } from "./schedulesApi";
import { startDeployActions } from "./deployActions";
import { islInfo, grantMachine } from "./isl";
import { httpViaAgent, openWsViaAgent, uiWsData, uiWsClosed } from "./tunnel";
import { tasksApi } from "./tasksApi";
import { startTasks, setTasksChangedHandler, noteVeansCall, verifySignature, handleWebhook, tasksEnabled } from "./tasks";
import { setVeansCallHandler, backfillTaskRefs, refreshSession, archiveQuietTestSessions } from "./transcript";
import { setHostedHooks } from "./hosted";
import { backlinkOnInit, onSpawnedTurnEnd } from "./taskSpawn";
import { queueTurnEnd } from "./taskQueue";
import { checkSetupCode, clearSetupCode, initFirstRun } from "./firstRun";
import { mountOidc } from "./oidc";
import { setOwnerIdentity } from "../src/schedulePolicy";
import { applyPluginSettings, getGeneral, setPluginsAppliedHandler, settingsApi } from "./settings";
import { transcribe, MAX_PCM_BYTES } from "./stt";

const COOKIE = "aihome_session";
const ISL_COOKIE = "aihome_isl";
const { upgradeWebSocket, websocket } = createBunWebSocket<ServerWebSocket>();

initAuth();
initPasskeys();
await initFirstRun();
// Headless tool checks (context eval) indexed before the rule existed.
// Quiet test sessions: at boot, then every 10 minutes.
{
  const sweep = () => {
    const n = archiveQuietTestSessions();
    if (n) {
      console.log(`archived ${n} quiet test session(s)`);
      broadcast("sessions", { ids: [] });
    }
  };
  sweep();
  setInterval(sweep, 10 * 60_000);
}
{
  const n = archiveSyntheticSessions();
  if (n) console.log(`archived ${n} synthetic sessions`);
}
applyBackfills();
initPush();
adoptOnBoot();
recoverUnparsed().catch((e) => console.error("[ingest] recover failed:", e));
// Usage page: one row per call (docs/USAGE.md); filled once from the archive.
startUsageBackfill();
warmUsage();
setSessionsChangedHandler((ids) => broadcast("sessions", { ids }));
// Tasks integration (the design notes): a changed task re-derives the sessions
// linked to it (their effort can follow the task's label) and both broadcast.
setTasksChangedHandler((idents) => {
  broadcast("tasks", { idents });
  const ph = idents.map(() => "?").join(",");
  const sids = (db.prepare(`SELECT DISTINCT session_id FROM task_sessions WHERE removed = 0 AND ident IN (${ph})`).all(...idents) as { session_id: string }[]).map((r) => r.session_id);
  for (const id of sids) refreshSession(id);
  if (sids.length) broadcast("sessions", { ids: sids });
});
setVeansCallHandler(noteVeansCall);
setHostedHooks({
  onInit: (id) => void backlinkOnInit(id),
  onTurnEnd: (id) => {
    void onSpawnedTurnEnd(id);
    queueTurnEnd(id);
  },
});

if (process.argv.includes("--reindex")) {
  console.log("re-indexing every transcript from disk…");
  reindexAll();
  setMeta("index_version", INDEX_VERSION);
  console.log("done");
  process.exit(0);
}
startRetention();
startDeployActions();
// Plugins: env / app settings / config file into the live config, then start
// whatever is on. A save in Settings re-runs this (server/settings.ts).
setPluginsAppliedHandler(() => {
  startScanner();
  startTasks();
  startDeploys();
  setOwnerIdentity(config.schedules.ownerIdentity, ownerName());
});
applyPluginSettings();
setTimeout(() => {
  const n = backfillTaskRefs();
  if (n) console.log(`[tasks] derived task links for ${n} sessions`);
}, 4_000);
setTimeout(() => reindexOnBootIfNeeded().catch((e) => console.error("[reindex] failed:", e)), 2_000);

type Env = { Variables: { user: User; service?: string; islMachine: string; islPort: number } };
const app = new Hono<Env>();

// ── Sapling ISL vhost (phase 8) ───────────────────────────────────────────
// config.islHost (e.g. isl.example.com) points at the same hub; every request on that host is tunnelled to
// the machine a grant named. The pane gets the grant from /api/isl/open
// (behind the normal login); it becomes this vhost's cookie on first use.
function requestHost(c: { req: { header: (n: string) => string | undefined } }) {
  return (c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "").split(":")[0].toLowerCase();
}

app.use("*", async (c, next) => {
  if (!features().isl || requestHost(c) !== config.islHost) return next();
  const url = new URL(c.req.url);
  if (url.pathname === "/ws" && c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
  const grant = url.searchParams.get("grant");
  let machine: string | null = null;
  if (grant) {
    machine = grantMachine(grant);
    if (!machine) return c.text("AI Home: this ISL link has expired; open it from the pane again", 401);
    setCookie(c, ISL_COOKIE, grant, { httpOnly: true, secure: secureCookies(c), sameSite: "Lax", path: "/", maxAge: 12 * 3600 });
    url.searchParams.delete("grant");
  } else {
    machine = grantMachine(getCookie(c, ISL_COOKIE));
    if (!machine) return c.text("AI Home: open ISL from a session's pane", 401);
  }
  const isl = islInfo(machine);
  if (!isl) return c.text(`ISL is not running on ${machine}; open it from the pane again`, 503);
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => {
    if (!["host", "cookie", "connection", "accept-encoding", "content-length"].includes(k.toLowerCase())) headers[k] = v;
  });
  const body = c.req.method === "GET" || c.req.method === "HEAD" ? undefined : Buffer.from(await c.req.arrayBuffer());
  try {
    const r = await httpViaAgent(machine, isl.port, { method: c.req.method, path: url.pathname + url.search, headers, body });
    const h = new Headers();
    for (const [k, v] of Object.entries(r.headers)) if (!["content-length", "transfer-encoding", "connection", "content-encoding", "keep-alive"].includes(k.toLowerCase())) h.set(k, v);
    if (!h.has("cache-control")) h.set("cache-control", "private, max-age=300");
    // c.newResponse, not new Response: it carries the grant cookie setCookie() queued above.
    return c.newResponse(new Uint8Array(r.body), r.status as 200, Object.fromEntries(h.entries()));
  } catch (e) {
    return c.text(`ISL on ${machine}: ${(e as Error).message}`, 502);
  }
});

function clientIp(c: { req: { header: (n: string) => string | undefined } }) {
  return c.req.header("x-real-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0].trim() ?? "local";
}

function secureCookies(c: { req: { header: (n: string) => string | undefined; url: string } }) {
  return c.req.header("x-forwarded-proto") === "https" || c.req.url.startsWith("https:");
}

/** The signed-in user: the hub's own session first, else a central sign-in
 * (server/centralAuth.ts), which can only add a way in, never remove one. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function currentUser(c: Context<any>) {
  return getSessionUser(getCookie(c, COOKIE)) ?? (await centralUser(c.req.header("cookie")));
}

function setSessionCookie(c: Parameters<typeof setCookie>[0], token: string) {
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure: secureCookies(c),
    sameSite: "Lax",
    path: "/",
    maxAge: config.sessionDays * 86_400,
  });
}

// ── auth ──────────────────────────────────────────────────────────────────
app.get("/api/me", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "unauthorized", setup: !hasUsers(), centralAuth: features().centralAuth, oidc: features().oidc }, 401);
  return c.json({ username: user.username, displayName: user.displayName, passkeys: listPasskeys(user.username).length, config: clientConfig(ownerName(), getGeneral().defaultProvider) });
});

app.post("/api/setup", async (c) => {
  if (hasUsers()) return c.json({ error: "already set up" }, 403);
  const { username, password, displayName, code } = (await c.req.json().catch(() => ({}))) as Record<string, string>;
  // Nobody claims the account by reaching the port first (server/firstRun.ts).
  if (!checkSetupCode(code)) return c.json({ error: "wrong setup code: it is in the hub's log (docker logs ai-home)" }, 403);
  try {
    const user = await createUser(username ?? "", password ?? "", displayName ?? "");
    clearSetupCode();
    setSessionCookie(c, createSession(user.username, c.req.header("user-agent") ?? ""));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// OpenID Connect sign-in (oidc plugin): /auth/oidc/login and /callback.
mountOidc(app, (c, username) => setSessionCookie(c, createSession(username, c.req.header("user-agent") ?? "")));

app.post("/api/login", async (c) => {
  const { username, password } = (await c.req.json().catch(() => ({}))) as Record<string, string>;
  const user = await verifyLogin(username ?? "", password ?? "", clientIp(c));
  if (!user) return c.json({ error: "invalid login" }, 401);
  setSessionCookie(c, createSession(user.username, c.req.header("user-agent") ?? ""));
  return c.json({ ok: true });
});

app.post("/api/logout", (c) => {
  destroySession(getCookie(c, COOKIE));
  deleteCookie(c, COOKIE, { path: "/" });
  return c.json({ ok: true });
});

app.post("/api/passkeys/login/options", async (c) => c.json(await loginOptions()));
app.post("/api/passkeys/login/verify", async (c) => {
  const { ceremonyId, response } = (await c.req.json().catch(() => ({}))) as { ceremonyId: string; response: never };
  try {
    const username = await loginVerify(ceremonyId, response);
    if (!getUser(username)) return c.json({ error: "no such user" }, 401);
    setSessionCookie(c, createSession(username, c.req.header("user-agent") ?? ""));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 401);
  }
});

// Everything below needs a signed-in user.
// Vikunja's project webhook (the design notes). Outside the passkey
// gate; the HMAC over the raw body is the authentication. Answers at once and
// refreshes the named task from the API, never trusting the payload as the row.
app.post("/hooks/vikunja", async (c) => {
  if (!tasksEnabled()) return c.json({ error: "tasks plugin off" }, 404);
  const raw = await c.req.text();
  if (!verifySignature(raw, c.req.header("x-vikunja-signature"))) return c.json({ error: "bad signature" }, 401);
  try {
    handleWebhook(JSON.parse(raw));
  } catch (e) {
    console.error("[tasks] webhook payload:", (e as Error).message);
  }
  return c.json({ ok: true });
});

app.use("/api/*", async (c, next) => {
  // A service token opens only the session routes (server/serviceAuth.ts).
  // A service token minted by central auth (kat_…), on the hub's service routes only.
  const service = serviceRouteAllowed(c.req.method, c.req.path)
    ? await centralService(c.req.header("authorization"), c.req.method, c.req.path)
    : null;
  if (service) {
    // A service is an app: everything it does runs in its own store
    // (the design notes), and it can't name another app's.
    const own = serviceApp(service, c.req.path);
    if (!own || !validApp(own)) return c.json({ error: "forbidden" }, 403);
    c.set("service", service);
    return withApp(own, () => next());
  }
  const user = await currentUser(c);
  if (!user) return c.json({ error: "unauthorized" }, 401);
  c.set("user", user);
  // the owner looking into an app's store (the admin view): /api/apps/<app>/…
  const inApp = /^\/api\/apps\/([^/]+)\//.exec(c.req.path);
  if (inApp) {
    if (!validApp(inApp[1]) || !knownApps().includes(inApp[1])) return c.json({ error: "no such app" }, 404);
    return withApp(inApp[1], () => next());
  }
  await next();
});

app.post("/api/passkeys/register/options", async (c) => c.json(await registrationOptions(c.get("user"))));
app.post("/api/passkeys/register/verify", async (c) => {
  const { ceremonyId, response } = (await c.req.json().catch(() => ({}))) as { ceremonyId: string; response: never };
  try {
    await registrationVerify(c.get("user"), ceremonyId, response);
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.get("/api/passkeys", (c) => c.json({ passkeys: listPasskeys(c.get("user").username) }));
app.delete("/api/passkeys/:id", (c) => {
  try {
    deletePasskey(c.get("user").username, c.req.param("id"));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 404);
  }
});

// ── web push (phase 7) ────────────────────────────────────────────────────
app.get("/api/push/vapid", (c) => c.json({ publicKey: vapidPublicKey(), subscriptions: subscriptionCount() }));
app.post("/api/push/subscribe", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { subscription?: never };
  try {
    addSubscription(body.subscription ?? {}, c.req.header("user-agent") ?? "");
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.post("/api/push/unsubscribe", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { endpoint?: string };
  removeSubscription(String(body.endpoint ?? ""));
  return c.json({ ok: true });
});
app.post("/api/push/test", async (c) => c.json({ sent: await sendToAll({ title: "AI Home", body: "Notifications are on.", tag: "test", url: "/" }) }));

// Viewport telemetry from phones: iOS keyboard/safe-area numbers land in the
// container log (`docker logs ai-home | grep '\[vv\]'`) so layout bugs can be
// diagnosed from real devices without a debug overlay.
app.post("/api/client-log", async (c) => {
  const body = JSON.stringify(await c.req.json().catch(() => ({}))).slice(0, 800);
  console.log(`[vv] ${body}`);
  return c.json({ ok: true });
});

// Composer dictation (server/stt.ts): raw 16 kHz mono s16le PCM in, text out.
app.post("/api/stt", async (c) => {
  if (!features().stt) return c.json({ error: "dictation is not configured (stt.host)" }, 404);
  const pcm = new Uint8Array(await c.req.arrayBuffer());
  if (!pcm.length) return c.json({ error: "no audio" }, 400);
  if (pcm.length > MAX_PCM_BYTES) return c.json({ error: "recording too long (3 min max)" }, 413);
  const t0 = Date.now();
  try {
    const text = await transcribe(pcm);
    console.log(`[stt] ${(pcm.length / 32_000).toFixed(1)}s audio → ${text.length} chars in ${Date.now() - t0} ms`);
    return c.json({ text });
  } catch (e) {
    console.error("[stt]", (e as Error).message);
    return c.json({ error: (e as Error).message }, 502);
  }
});

// Optional integrations answer 404 while they are off (config.ts features()).
for (const [path, on] of [["/api/tasks", "tasks"], ["/api/deploys", "deploys"], ["/api/schedules", "schedules"], ["/api/git", "git"]] as const)
  app.use(`${path}/*`, async (c, next) => (features()[on] ? next() : c.json({ error: `${on} integration is not configured` }, 404)));
app.route("/api/settings", settingsApi);
app.route("/api/tasks", tasksApi);
app.route("/api/deploys", deploysApi);
app.route("/api/schedules", schedulesApi);
app.route("/api/admin/apps", appsApi);
app.route("/api", api);
// The same session routes, against one app's store (scoped by the middleware above).
app.route("/api/apps/:app", api);
app.route("/api/web", web);

// ── websockets ────────────────────────────────────────────────────────────
function agentAuthorized(header: string | undefined, query: string | undefined) {
  const token = header?.startsWith("Bearer ") ? header.slice(7) : query ?? "";
  if (!config.agentToken || !token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(config.agentToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

// An agent pulls a transcript the hub holds for another machine (materialize,
// the design notes). Same bearer token as the websocket.
app.get("/agent/file", (c) => {
  if (!agentAuthorized(c.req.header("authorization"), c.req.query("token"))) return c.text("unauthorized", 401);
  const machine = c.req.query("machine") ?? "";
  const path = c.req.query("path") ?? "";
  if (!machine || !path || path.includes("..") || path.startsWith("/")) return c.text("bad request", 400);
  const known = db.prepare(`SELECT bytes FROM files WHERE machine = ? AND path = ?`).get(machine, path) as { bytes: number } | null;
  if (!known) return c.text("not found", 404);
  const p = diskPath(machine, path);
  if (!existsSync(p)) return c.text("not on disk", 404);
  return new Response(Bun.file(p), { headers: { "content-type": "application/octet-stream", "x-bytes": String(known.bytes) } });
});

app.get(
  "/ws/agent",
  async (c, next) => {
    if (!agentAuthorized(c.req.header("authorization"), c.req.query("token"))) return c.text("unauthorized", 401);
    await next();
  },
  upgradeWebSocket(() => {
    let conn: AgentConn | null = null;
    return {
      onOpen(_evt, ws) {
        conn = agentOpened(ws);
      },
      onMessage(evt, _ws) {
        if (!conn) return;
        const data = typeof evt.data === "string" ? evt.data : Buffer.from(evt.data as ArrayBuffer).toString("utf8");
        try {
          agentMessage(conn, data);
        } catch (e) {
          console.error("[agent] message failed:", e);
        }
      },
      onClose() {
        if (conn) agentClosed(conn);
      },
    };
  }),
);

app.get(
  "/ws/ui",
  async (c, next) => {
    if (!(await currentUser(c))) return c.text("unauthorized", 401);
    await next();
  },
  upgradeWebSocket(() => {
    // Hono's Bun adapter hands every event a fresh WSContext, but terminals,
    // subscriptions and uiClients key on identity: pin the first one so a
    // socket is the same object on open, every message and close.
    let pinned: WSContext | null = null;
    const pin = (ws: WSContext) => (pinned ??= ws);
    return {
      onOpen(_evt, ws) {
        addUiClient(pin(ws));
      },
      onMessage(evt, ws) {
        const data = typeof evt.data === "string" ? evt.data : Buffer.from(evt.data as ArrayBuffer).toString("utf8");
        uiMessage(pin(ws), data);
      },
      onClose(_evt, ws) {
        removeUiClient(pin(ws));
      },
    };
  }),
);

// ISL's websocket, on the ISL vhost only; the token in its query is ISL's own.
app.get(
  "/ws",
  async (c, next) => {
    if (!features().isl || requestHost(c) !== config.islHost) return c.text("not found", 404);
    const machine = grantMachine(getCookie(c, ISL_COOKIE));
    if (!machine) return c.text("unauthorized", 401);
    const isl = islInfo(machine);
    if (!isl) return c.text("ISL not running", 503);
    c.set("islMachine", machine);
    c.set("islPort", isl.port);
    await next();
  },
  upgradeWebSocket((c) => {
    const machine = c.get("islMachine");
    const port = c.get("islPort");
    const u = new URL(c.req.url);
    const path = u.pathname + u.search;
    let wsId = "";
    return {
      onOpen(_evt, ws) {
        wsId = openWsViaAgent(machine, port, path, ws);
      },
      onMessage(evt) {
        uiWsData(wsId, evt.data as string | ArrayBuffer);
      },
      onClose() {
        uiWsClosed(wsId);
      },
    };
  }),
);

// ── static PWA ────────────────────────────────────────────────────────────
const DIST = join(import.meta.dir, "..", "dist");
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", (c) => {
  const index = join(DIST, "index.html");
  if (!existsSync(index)) return c.text("ai-home: no build (run vite build)", 503);
  return c.html(readFileSync(index, "utf8"));
});

console.log(`ai-home listening on :${config.port} (data ${config.dataDir}, rp ${config.rpId}, agents ${config.agentToken ? "enabled" : "DISABLED: no AIHOME_AGENT_TOKEN"})`);

export default {
  port: config.port,
  development: false,
  fetch: app.fetch,
  // Agents ship 512 KB transcript chunks; the hub forwards chat attachments
  // (up to 20 MB) and receives files for the viewer (up to 25 MB), all base64.
  websocket: { ...websocket, maxPayloadLength: 64 * 1024 * 1024 },
  maxRequestBodySize: 32 * 1024 * 1024,
};
