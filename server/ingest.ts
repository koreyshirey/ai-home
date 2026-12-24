// Receives transcript bytes from the per-machine agents, keeps a raw copy on
// disk, and feeds complete lines to the indexer.
//
// Transcripts are append-only, so each (machine, path) is a byte offset the
// agent advances. A chunk that does not start at the hub's current size is
// refused with the size, which is the agent's cue to resend from there.
import { mkdirSync, openSync, writeSync, closeSync, ftruncateSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { db, nowMs, currentApp } from "./db";
import { appDir, appForPath, appForSession, forEachStore, knownApps, withApp } from "./apps";
import config from "./config";
import { classifyPath, indexLines, refreshSession, type FileRec } from "./transcript";
import { clearForFile } from "./artifacts";

const getFile = db.prepare(`SELECT id, machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id FROM files WHERE machine = ? AND path = ?`);
const insertFile = db.prepare(`INSERT INTO files (machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id, mtime) VALUES (?, ?, 0, 0, 0, ?, ?, ?, ?)`);
const setBytes = db.prepare(`UPDATE files SET bytes = ?, mtime = ? WHERE id = ?`);
const setParsed = db.prepare(`UPDATE files SET parsed_bytes = ?, line_no = ? WHERE id = ?`);
const resetFileRows = db.prepare(`DELETE FROM messages WHERE file_id = ?`);
const resetFile = db.prepare(`UPDATE files SET bytes = 0, parsed_bytes = 0, line_no = 0 WHERE id = ?`);
const listOffsets = db.prepare(`SELECT path, bytes FROM files WHERE machine = ?`);
const unparsed = db.prepare(`SELECT id, machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id FROM files WHERE parsed_bytes < bytes AND kind IN ('transcript','subagent')`);

type Row = FileRec & { bytes: number; parsed_bytes: number };

// Bytes after the last newline of each file, waiting for the rest of the line.
// Keyed by store too: file ids are per database (the design notes).
const tailMap = new Map<string, Buffer>();
const tk = (id: number) => `${currentApp() ?? ""}:${id}`;
const tails = {
  get: (id: number) => tailMap.get(tk(id)),
  set: (id: number, b: Buffer) => void tailMap.set(tk(id), b),
  delete: (id: number) => void tailMap.delete(tk(id)),
};
// Sessions whose aggregates need recomputing; flushed on a short timer so a
// backfill of a 500 KB transcript refreshes once, not once per chunk.
// Per store ("" = the owner's archive), so the flush refreshes each in its own scope.
const dirty = new Map<string, Map<string, boolean>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let onSessionsChanged: ((ids: string[]) => void) | null = null;

export function setSessionsChangedHandler(fn: (ids: string[]) => void) {
  onSessionsChanged = fn;
}

function markDirty(ids: string[], backfill: boolean) {
  const key = currentApp() ?? "";
  let d = dirty.get(key);
  if (!d) dirty.set(key, (d = new Map()));
  for (const id of ids) d.set(id, (d.get(id) ?? false) || backfill);
  if (!flushTimer) flushTimer = setTimeout(flushDirty, 750);
}

export function flushDirty() {
  flushTimer = null;
  const stores = [...dirty.entries()];
  dirty.clear();
  for (const [key, d] of stores) {
    const ids = [...d.entries()];
    withApp(key || null, () => {
      const tx = db.transaction(() => {
        for (const [id, backfill] of ids) refreshSession(id, { backfill });
      });
      tx();
    });
    // Only the owner's archive tells their browsers; an app's sessions are the app's to show.
    if (!key && ids.length && onSessionsChanged) onSessionsChanged(ids.map(([id]) => id));
  }
}

export function diskPath(machine: string, path: string) {
  const app = currentApp();
  return join(app ? join(appDir(app), "transcripts") : config.transcriptsDir, machine, path);
}

/** What the hub holds of each file from a machine, across every store. */
export function offsetsFor(machine: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const app of [null, ...knownApps()]) {
    withApp(app, () => {
      for (const r of listOffsets.all(machine) as { path: string; bytes: number }[]) out[r.path] = r.bytes;
    });
  }
  return out;
}

/** An agent's transcript chunk, filed in the store its path belongs to. */
export function appendFromAgent(machine: string, path: string, offset: number, data: Buffer, mtime: number | null): AppendResult {
  return withApp(storeForPath(path), () => appendChunk(machine, path, offset, data, mtime, true));
}

export function resetFromAgent(machine: string, path: string) {
  withApp(storeForPath(path), () => resetPath(machine, path));
}

// An app's folder decides it; a transcript adopted from the owner's slug
// (appAdopt.ts) follows its session.
function storeForPath(path: string): string | null {
  return appForPath(path) ?? appForSession(classifyPath(path).session_id);
}

function fileRec(machine: string, path: string): Row {
  let r = getFile.get(machine, path) as Row | null;
  if (!r) {
    const c = classifyPath(path);
    insertFile.run(machine, path, c.session_id, c.kind, c.agent_id, nowMs());
    r = getFile.get(machine, path) as Row;
  }
  return r;
}

/** Parse whatever complete lines sit between parsed_bytes and bytes. */
function parse(file: Row, fresh: Buffer, backfill: boolean) {
  if (file.kind !== "transcript" && file.kind !== "subagent") {
    setParsed.run(file.bytes, file.line_no, file.id);
    return;
  }
  const prev = tails.get(file.id);
  const buf = prev ? Buffer.concat([prev, fresh]) : fresh;
  const lastNl = buf.lastIndexOf(10);
  if (lastNl === -1) {
    tails.set(file.id, buf);
    return;
  }
  const complete = buf.subarray(0, lastNl + 1).toString("utf8");
  const rest = buf.subarray(lastNl + 1);
  if (rest.length) tails.set(file.id, Buffer.from(rest));
  else tails.delete(file.id);

  const lines = complete.split("\n");
  lines.pop();
  const touched = indexLines(file, lines, file.line_no + 1);
  file.line_no += lines.length;
  file.parsed_bytes = file.bytes - rest.length;
  setParsed.run(file.parsed_bytes, file.line_no, file.id);
  if (touched.length) markDirty(touched, backfill);
}

export type AppendResult = { ok: true; bytes: number } | { ok: false; bytes: number };

/**
 * Append a chunk at `offset`. `backfill` marks a first-contact upload, which
 * is the one time stale sessions may be auto-archived.
 */
export function appendChunk(machine: string, path: string, offset: number, data: Buffer, mtime: number | null, backfill: boolean): AppendResult {
  const file = fileRec(machine, path);
  if (offset !== file.bytes) return { ok: false, bytes: file.bytes };
  const p = diskPath(machine, path);
  mkdirSync(dirname(p), { recursive: true });
  const fd = openSync(p, "a");
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  file.bytes += data.length;
  setBytes.run(file.bytes, mtime ?? nowMs(), file.id);
  parse(file, data, backfill);
  return { ok: true, bytes: file.bytes };
}

/** The agent saw the file shrink or vanish: start over from zero. */
export function resetPath(machine: string, path: string) {
  const file = fileRec(machine, path);
  const p = diskPath(machine, path);
  if (existsSync(p)) {
    const fd = openSync(p, "r+");
    try {
      ftruncateSync(fd, 0);
    } finally {
      closeSync(fd);
    }
  }
  tails.delete(file.id);
  resetFileRows.run(file.id);
  clearForFile(file.id);
  resetFile.run(file.id);
  if (file.session_id) markDirty([file.session_id], false);
}

/** After a restart: finish parsing anything the previous process had on disk but not indexed. */
export async function recoverUnparsed() {
  await forEachStore(() => recoverStore());
}

function recoverStore() {
  const rows = unparsed.all() as Row[];
  for (const file of rows) {
    const p = diskPath(file.machine, file.path);
    if (!existsSync(p)) continue;
    const size = statSync(p).size;
    if (size < file.bytes) {
      // Disk copy is shorter than the index thinks: the safe move is to
      // re-ingest from the agent. Reset and let the next connect refill it.
      resetPath(file.machine, file.path);
      continue;
    }
    const all = readFileSync(p);
    // parse() expects the bytes after parsed_bytes and moves it forward itself.
    const fresh = all.subarray(file.parsed_bytes, file.bytes);
    tails.delete(file.id);
    parse(file, Buffer.from(fresh), true);
  }
  flushDirty();
}

/** Re-index one file from its disk copy (used after parser changes). */
export function reindexFile(file: Row) {
  const p = diskPath(file.machine, file.path);
  if (!existsSync(p)) return;
  tails.delete(file.id);
  resetFileRows.run(file.id);
  clearForFile(file.id);
  const all = readFileSync(p);
  file.parsed_bytes = 0;
  file.line_no = 0;
  file.bytes = all.length;
  setBytes.run(file.bytes, nowMs(), file.id);
  setParsed.run(0, 0, file.id);
  parse(file, all, false);
}

export function reindexAll() {
  const rows = db.prepare(`SELECT id, machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id FROM files WHERE kind IN ('transcript','subagent')`).all() as Row[];
  db.exec(`DELETE FROM session_paths; DELETE FROM session_refs; DELETE FROM artifacts;`);
  for (const f of rows) reindexFile(f);
  flushDirty();
}

/**
 * Bump when the parser learns something new (artifact extraction, refs, …).
 * On boot a hub whose stored version is older re-indexes every transcript in
 * the background, one file per event-loop turn, so agents and the UI keep
 * being served while it runs. Replaces `--reindex` via docker exec, whose
 * process died with the ssh session twice on 2026-10-23.
 */
export const INDEX_VERSION = "2";

export async function reindexOnBootIfNeeded() {
  await forEachStore(() => reindexStoreIfNeeded());
}

async function reindexStoreIfNeeded() {
  const { getMeta, setMeta } = await import("./db");
  if (getMeta("index_version") === INDEX_VERSION) return;
  const rows = db.prepare(`SELECT id, machine, path, bytes, parsed_bytes, line_no, session_id, kind, agent_id FROM files WHERE kind IN ('transcript','subagent')`).all() as Row[];
  console.log(`[reindex] ${currentApp() ?? "main"}: index version ${getMeta("index_version") ?? "none"} → ${INDEX_VERSION}: re-indexing ${rows.length} files in the background`);
  const t0 = nowMs();
  db.exec(`DELETE FROM session_paths; DELETE FROM session_refs; DELETE FROM artifacts;`);
  let n = 0;
  for (const f of rows) {
    try {
      reindexFile(f);
    } catch (e) {
      console.error(`[reindex] ${f.machine}/${f.path}: ${(e as Error).message}`);
    }
    if (++n % 25 === 0) {
      flushDirty();
      console.log(`[reindex] ${n}/${rows.length}`);
    }
    await new Promise((r) => setImmediate(r));
  }
  flushDirty();
  setMeta("index_version", INDEX_VERSION);
  console.log(`[reindex] done: ${rows.length} files in ${Math.round((nowMs() - t0) / 1000)} s`);
}
