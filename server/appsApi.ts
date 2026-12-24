// Admin view of app stores (the design notes), for the owner
// (passkey) only: a service token never reaches these routes. The session
// list, transcript, stop and send for one app go through the ordinary session
// routes under /api/apps/<app>/…, which run against that app's store.
import { Hono } from "hono";
import type { User } from "./auth";
import { getMeta, nowMs } from "./db";
import { appForSession, knownApps, validApp, withApp } from "./apps";
import { allHosted } from "./hosted";
import { adoptable, adoptSessions } from "./appAdopt";
import { recoverUnparsed } from "./ingest";
import { broadcast } from "./agents";
import { db } from "./db";

type Env = { Variables: { user: User; service?: string } };
export const appsApi = new Hono<Env>();

const DAY = 86_400_000;

appsApi.use("*", async (c, next) => {
  if (c.get("service") || !c.get("user")) return c.json({ error: "forbidden" }, 403);
  await next();
});

appsApi.get("/", (c) => {
  const live = allHosted().map((h) => ({ ...h, app: appForSession(h.id) }));
  const t = nowMs();
  const apps = knownApps().map((app) =>
    withApp(app, () => {
      const s = db.prepare(`SELECT COUNT(*) n, SUM(status = 'active') active, MAX(last_at) last_at FROM sessions`).get() as { n: number; active: number | null; last_at: number | null };
      const tok = (since: number) =>
        (db.prepare(`SELECT COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + COALESCE(cache_create,0)), 0) n FROM messages WHERE ts >= ?`).get(since) as { n: number }).n;
      const mine = live.filter((h) => h.app === app);
      return {
        app,
        sessions: s.n,
        active: s.active ?? 0,
        lastAt: s.last_at,
        tokens7d: tok(t - 7 * DAY),
        tokens30d: tok(t - 30 * DAY),
        running: mine.filter((h) => h.state === "running" || h.state === "waiting" || h.state === "starting").length,
        errors: mine.filter((h) => h.state === "error").map((h) => ({ id: h.id, error: h.error })),
      };
    }),
  );
  return c.json({ apps });
});

/** What an app session was started with, as its agent reported it. */
appsApi.get("/:app/spawn/:id", (c) => {
  const app = c.req.param("app");
  if (!validApp(app) || !knownApps().includes(app)) return c.json({ error: "no such app" }, 404);
  const raw = withApp(app, () => getMeta(`spawn:${c.req.param("id")}`));
  return c.json({ spawn: raw ? JSON.parse(raw) : null });
});

/**
 * Move sessions an app started before app stores existed out of the owner's
 * archive into the app's store (appAdopt.ts). dryRun lists what would move.
 */
appsApi.post("/:app/adopt", async (c) => {
  const app = c.req.param("app");
  if (!validApp(app)) return c.json({ error: "bad app name" }, 400);
  const { prefix, dryRun } = (await c.req.json().catch(() => ({}))) as { prefix?: string; dryRun?: boolean };
  const p = String(prefix ?? "");
  if (p.trim().length < 3) return c.json({ error: "a name prefix of 3 or more characters is required" }, 400);
  if (dryRun) return c.json({ sessions: adoptable(p) });
  const moved = adoptSessions(app, p, { once: false });
  await recoverUnparsed(); // index the moved transcripts into the app's store
  broadcast("sessions", { ids: [] }); // the owner's list drops them
  return c.json({ moved });
});
