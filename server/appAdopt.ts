// One-time move of an app's sessions out of the owner's archive into the app's
// store (the design notes), for sessions a service started
// before app stores existed (#580 put them in the main archive with a tag).
//
// the owner runs it from the admin view (Apps → an app → move sessions here),
// which previews the matching sessions first; AIHOME_APP_ADOPT="<app>=<name
// prefix>[;…]" does the same on boot, once per pair. The move is: copy the session row, move the raw transcript copies to the app's
// folder and register them unparsed (the boot recovery indexes them into the
// app's store), then delete every trace from the main store.
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import config from "./config";
import { getMeta, inScope, mainDb, nowMs, setMeta } from "./db";
import { appDir, appScope, rememberAppSession, validApp } from "./apps";

export function parseAdopt(raw: string | undefined): { app: string; prefix: string }[] {
  return String(raw ?? "")
    .split(";")
    .map((p) => {
      const i = p.indexOf("=");
      return i > 0 ? { app: p.slice(0, i).trim(), prefix: p.slice(i + 1) } : null;
    })
    .filter((x): x is { app: string; prefix: string } => !!x && validApp(x.app) && x.prefix.trim().length >= 3);
}

const BY_SESSION = ["messages", "session_paths", "session_refs", "artifacts", "session_commits", "bg_tasks", "running"];

/** Sessions in the owner's archive whose name starts with prefix. */
export function adoptable(prefix: string): { id: string; name: string; last_at: number | null }[] {
  if (prefix.trim().length < 3) return [];
  return mainDb.prepare(`SELECT id, name, last_at FROM sessions WHERE substr(name, 1, ?) = ? ORDER BY last_at DESC`).all(prefix.length, prefix) as { id: string; name: string; last_at: number | null }[];
}

export function adoptSessions(app: string, prefix: string, { once = true } = {}): number {
  const flag = `adopted:${app}:${prefix}`;
  if (once && inScope(null, () => getMeta(flag))) return 0;
  const target = appScope(app).db;
  const ids = adoptable(prefix).map((r) => r.id);
  const cols = (mainDb.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name);
  const tcols = new Set((target.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).map((c) => c.name));
  const shared = cols.filter((c) => tcols.has(c));
  const list = shared.map((c) => `"${c}"`).join(", ");
  const marks = shared.map(() => "?").join(", ");
  let moved = 0;
  for (const id of ids) {
    const row = mainDb.prepare(`SELECT ${list} FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | null;
    if (!row) continue;
    const files = mainDb.prepare(`SELECT machine, path, bytes, session_id, kind, agent_id, mtime FROM files WHERE session_id = ?`).all(id) as {
      machine: string; path: string; bytes: number; session_id: string; kind: string; agent_id: string | null; mtime: number | null;
    }[];
    target.transaction(() => {
      target.prepare(`INSERT OR REPLACE INTO sessions (${list}) VALUES (${marks})`).run(...(shared.map((c) => row[c]) as never[]));
      for (const f of files) {
        const from = join(config.transcriptsDir, f.machine, f.path);
        const to = join(appDir(app), "transcripts", f.machine, f.path);
        if (!existsSync(from)) continue;
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        // Unparsed: the boot recovery indexes it into the app's store.
        target.prepare(`INSERT OR IGNORE INTO files (machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id, mtime) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)`).run(f.machine, f.path, f.bytes, f.session_id, f.kind, f.agent_id, f.mtime ?? nowMs());
      }
    })();
    mainDb.transaction(() => {
      for (const t of BY_SESSION) mainDb.prepare(`DELETE FROM ${t} WHERE session_id = ?`).run(id);
      mainDb.prepare(`DELETE FROM files WHERE session_id = ?`).run(id);
      mainDb.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    })();
    rememberAppSession(id, app);
    moved++;
  }
  inScope(null, () => setMeta(flag, String(nowMs())));
  console.log(`[apps] adopted ${moved} session(s) named "${prefix}…" into ${app}`);
  return moved;
}

/** Boot: run every configured adoption once. Before recoverUnparsed, which indexes what moved. */
export function adoptOnBoot() {
  for (const { app, prefix } of parseAdopt(process.env.AIHOME_APP_ADOPT)) {
    try {
      adoptSessions(app, prefix);
    } catch (e) {
      console.error(`[apps] adopting "${prefix}" into ${app} failed:`, (e as Error).message);
    }
  }
}
