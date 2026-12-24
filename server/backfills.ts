/**
 * One-time data backfills, shipped as JSON files in server/backfills/ and run
 * once at boot (the file name is the meta key, so a file never runs twice).
 *
 * A file is { note, tags: { "<session id>": ["tag", ...] } }: the tags are
 * merged into the session's own (union, existing first). A session whose
 * tags the owner set by hand (set_fields has "tags") is left alone, and ids the
 * hub no longer has are skipped.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { db, getMeta, json, setMeta } from "./db";

const DIR = join(import.meta.dir, "backfills");

export function applyBackfills(): void {
  let files: string[];
  try {
    files = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return;
  }
  for (const f of files) {
    const key = `backfill:${f}`;
    if (getMeta(key)) continue;
    try {
      const data = JSON.parse(readFileSync(join(DIR, f), "utf8")) as { tags?: Record<string, string[]> };
      const n = mergeTags(data.tags ?? {});
      setMeta(key, String(Date.now()));
      console.log(`[backfill] ${f}: tagged ${n} sessions`);
    } catch (e) {
      console.error(`[backfill] ${f} failed:`, (e as Error).message);
    }
  }
}

export function mergeTags(byId: Record<string, string[]>): number {
  const get = db.prepare(`SELECT tags, set_fields FROM sessions WHERE id = ?`);
  const put = db.prepare(`UPDATE sessions SET tags = ? WHERE id = ?`);
  let n = 0;
  db.transaction(() => {
    for (const [id, add] of Object.entries(byId)) {
      const row = get.get(id) as { tags: string | null; set_fields: string | null } | null;
      if (!row || json<string[]>(row.set_fields, []).includes("tags")) continue;
      const cur = json<string[]>(row.tags, []);
      const next = [...new Set([...cur, ...add.filter((t) => typeof t === "string" && t.trim())])];
      if (next.length === cur.length) continue;
      put.run(JSON.stringify(next), id);
      n++;
    }
  })();
  return n;
}
