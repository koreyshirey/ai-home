// App stores (the design notes). A tool that drives sessions through a
// service identity (central auth's svc:<name>, the trading desk first) is an
// "app": its sessions run on the session host from their own folder, with
// only what the app declares, and everything the hub keeps about them lives
// in <dataDir>/apps/<app>/ (its own SQLite file, transcripts and blobs),
// never in the owner's archive. Nothing here knows any app by name.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import config from "./config";
import { currentApp, currentDb, initSchema, inScope, mainDb, type Scope } from "./db";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const stores = new Map<string, Scope>();

export function validApp(name: string | null | undefined): name is string {
  return !!name && NAME.test(name);
}

export function appsDir() {
  return join(config.dataDir, "apps");
}

export function appDir(app: string) {
  return join(appsDir(), app);
}

/** The scope for an app's store, opening (and creating) it on first use. */
export function appScope(app: string): Scope {
  if (!validApp(app)) throw new Error(`bad app name: ${app}`);
  let s = stores.get(app);
  if (!s) {
    mkdirSync(appDir(app), { recursive: true });
    const d = new Database(join(appDir(app), "app.sqlite"), { create: true });
    initSchema(d);
    s = { app, db: d };
    stores.set(app, s);
  }
  return s;
}

/** Apps with a store on disk (or opened this run). */
export function knownApps(): string[] {
  const out = new Set(stores.keys());
  if (existsSync(appsDir())) {
    for (const e of readdirSync(appsDir(), { withFileTypes: true })) {
      if (e.isDirectory() && validApp(e.name) && existsSync(join(appsDir(), e.name, "app.sqlite"))) out.add(e.name);
    }
  }
  return [...out].sort();
}

/** Run fn in an app's scope, or the main archive for null. */
export function withApp<T>(app: string | null, fn: () => T): T {
  return inScope(app ? appScope(app) : null, fn);
}

/** Run fn once in the main archive and once per known app. */
export async function forEachStore(fn: (app: string | null) => unknown): Promise<void> {
  await inScope(null, () => fn(null));
  for (const a of knownApps()) await withApp(a, () => fn(a));
}

// ── where a frame belongs ───────────────────────────────────────────────

// The agent runs an app's sessions from ~/.aihome/apps/<app>/run, so their
// transcripts sit under the project slug Claude Code makes of that folder
// ("-home-sam--aihome-apps-trader-run"), for both providers (the Codex
// provider writes its Claude-format copy under the same slug).
const SLUG = /-aihome-apps-([a-z0-9][a-z0-9-]{0,39})-run$/;

export function appForPath(path: string): string | null {
  const m = SLUG.exec(String(path).split("/")[0] ?? "");
  return m && validApp(m[1]) ? m[1] : null;
}

/** An app session's cwd, as the agent reports it in its running list. */
export function appForCwd(cwd: string | null | undefined): string | null {
  const m = /\/\.aihome\/apps\/([a-z0-9][a-z0-9-]{0,39})\/run\/?$/.exec(String(cwd ?? ""));
  return m && validApp(m[1]) ? m[1] : null;
}

const sessionApp = new Map<string, string>();
const notApp = new Map<string, number>(); // id -> checked at
const NEG_MS = 30_000;

/** Record that a session belongs to an app (at start, so its first frames route). */
export function rememberAppSession(id: string, app: string) {
  sessionApp.set(id, app);
  notApp.delete(id);
}

/** The app a session belongs to, or null for one of the owner's. */
export function appForSession(id: string | null | undefined): string | null {
  if (!id) return null;
  const hit = sessionApp.get(id);
  if (hit) return hit;
  const t = notApp.get(id);
  if (t && Date.now() - t < NEG_MS) return null;
  // the owner's own sessions are the common case: one indexed lookup in the main store.
  const inMain = mainDb.prepare(`SELECT 1 FROM sessions WHERE id = ?`).get(id);
  if (!inMain) {
    for (const a of knownApps()) {
      if (appScope(a).db.prepare(`SELECT 1 FROM sessions WHERE id = ?`).get(id)) {
        sessionApp.set(id, a);
        return a;
      }
    }
  }
  if (notApp.size > 5000) notApp.clear();
  notApp.set(id, Date.now());
  return null;
}

/** True when the current scope is an app's: nothing reaches the owner's browsers or phone from it. */
export function quiet(): boolean {
  return currentApp() !== null;
}

export { currentApp, currentDb };
