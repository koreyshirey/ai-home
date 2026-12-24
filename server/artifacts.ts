// Artifact extraction (phase 4): what a session produced, pulled out of the
// transcript at ingest. The indexer calls recordWrite/recordEdit/recordImage
// as it parses tool calls and results; the API serves them per session and as
// a global gallery. Binary files live on the machines and come through
// fetchFile() on demand.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { currentApp, db, json, nowMs } from "./db";
import config from "./config";

export type Kind = "markdown" | "code" | "html" | "svg" | "data" | "image" | "model" | "pdf" | "edit" | "page" | "other";

const TEXT_CAP = 1_000_000;
const IMAGE_CAP = 6_000_000; // base64 chars

const EXT_KIND: Record<string, Kind> = {
  md: "markdown", markdown: "markdown", mdx: "markdown",
  html: "html", htm: "html",
  svg: "svg",
  json: "data", yaml: "data", yml: "data", csv: "data", tsv: "data", toml: "data", xml: "data", ini: "data", env: "data",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", heic: "image",
  glb: "model", gltf: "model", stl: "model", obj: "model", "3mf": "model",
  pdf: "pdf",
};

export const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  glb: "model/gltf-binary", gltf: "model/gltf+json", stl: "model/stl", obj: "text/plain", "3mf": "model/3mf",
  pdf: "application/pdf", html: "text/html", htm: "text/html", md: "text/markdown", json: "application/json",
  css: "text/css", js: "text/javascript", mjs: "text/javascript", ts: "text/plain", txt: "text/plain", csv: "text/csv",
};

export function ext(path: string): string {
  const m = path.match(/\.([A-Za-z0-9]+)$/);
  return m ? m[1].toLowerCase() : "";
}

export function kindFor(path: string): Kind {
  return EXT_KIND[ext(path)] ?? "code";
}

const insert = db.prepare(`
  INSERT OR IGNORE INTO artifacts (session_id, file_id, line_no, uuid, block_idx, ts, kind, path, title, mime, size, version, content, meta, machine)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const versionOf = db.prepare(`SELECT COUNT(*) n FROM artifacts WHERE session_id = ? AND path = ? AND kind != 'edit'`);

interface Loc {
  sid: string;
  fileId: number;
  lineNo: number;
  uuid: string | null;
  blockIdx: number;
  ts: number | null;
  machine: string;
}

export function recordWrite(loc: Loc, path: string, content: string) {
  const kind = kindFor(path);
  const v = (versionOf.get(loc.sid, path) as { n: number }).n + 1;
  const [body, trunc] = content.length > TEXT_CAP ? [content.slice(0, TEXT_CAP), true] : [content, false];
  insert.run(loc.sid, loc.fileId, loc.lineNo, loc.uuid, loc.blockIdx, loc.ts, kind === "image" || kind === "model" || kind === "pdf" ? "other" : kind, path, path.split("/").pop() ?? path, MIME[ext(path)] ?? null, content.length, v, body, JSON.stringify({ truncated: trunc }), loc.machine);
}

export function recordEdit(loc: Loc, path: string, edits: { old: string; new: string; all?: boolean }[]) {
  const size = edits.reduce((n, e) => n + e.new.length, 0);
  insert.run(loc.sid, loc.fileId, loc.lineNo, loc.uuid, loc.blockIdx, loc.ts, "edit", path, path.split("/").pop() ?? path, MIME[ext(path)] ?? null, size, 1, null, JSON.stringify({ edits: edits.map((e) => ({ old: e.old.slice(0, 200_000), new: e.new.slice(0, 200_000), all: !!e.all })) }), loc.machine);
}

export function recordPage(loc: Loc, path: string, meta: Record<string, unknown>) {
  insert.run(loc.sid, loc.fileId, loc.lineNo, loc.uuid, loc.blockIdx, loc.ts, "page", path, String(meta.title ?? path.split("/").pop() ?? path), "text/html", null, 1, null, JSON.stringify(meta), loc.machine);
}

/** An image block inside a tool result (screenshot, Blender look, Read of a PNG). */
export function recordImage(loc: Loc, mediaType: string, data: string, label: string | null) {
  if (!data || data.length > IMAGE_CAP) return;
  insert.run(loc.sid, loc.fileId, loc.lineNo, loc.uuid, loc.blockIdx, loc.ts, "image", null, label, mediaType, Math.floor((data.length * 3) / 4), 1, data, "{}", loc.machine);
}

export function clearForFile(fileId: number) {
  db.prepare(`DELETE FROM artifacts WHERE file_id = ?`).run(fileId);
}

// ── blobs: files fetched from a machine through its agent ──────────────────
export function blobsDir() {
  // An app's blobs stay in its own folder (the design notes).
  const app = currentApp();
  const d = app ? join(config.dataDir, "apps", app, "blobs") : join(config.dataDir, "blobs");
  mkdirSync(d, { recursive: true });
  return d;
}

export function storeBlob(data: Buffer, path: string, machine: string, mtime: number | null): string {
  const sha = createHash("sha256").update(data).digest("hex");
  const p = join(blobsDir(), sha);
  if (!existsSync(p)) writeFileSync(p, data);
  db.prepare(`INSERT OR REPLACE INTO blobs (sha, size, mime, path, machine, fetched_at, mtime) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(sha, data.length, MIME[ext(path)] ?? "application/octet-stream", path, machine, nowMs(), mtime);
  return sha;
}

export function cachedBlob(path: string, machine: string | null, maxAgeMs: number): { sha: string; mime: string; size: number } | null {
  const row = (machine
    ? db.prepare(`SELECT sha, mime, size, fetched_at FROM blobs WHERE path = ? AND machine = ? ORDER BY fetched_at DESC LIMIT 1`).get(path, machine)
    : db.prepare(`SELECT sha, mime, size, fetched_at FROM blobs WHERE path = ? ORDER BY fetched_at DESC LIMIT 1`).get(path)) as { sha: string; mime: string; size: number; fetched_at: number } | null;
  if (!row) return null;
  if (nowMs() - row.fetched_at > maxAgeMs) return null;
  const p = join(blobsDir(), row.sha);
  if (!existsSync(p) || statSync(p).size !== row.size) return null;
  return row;
}

export function blobPath(sha: string) {
  return join(blobsDir(), sha);
}

export function readBlob(sha: string) {
  return readFileSync(blobPath(sha));
}

export { json };
