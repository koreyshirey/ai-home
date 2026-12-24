// Commit log (phase 5): every repo under config.gitDir, scanned into the
// `commits` table, linked to the session that made each commit, with diffs
// read live from git.
//
// Repos are bare `*.git` directories (a host folder mounted at /git)
// or, for local development, working trees that contain a `.git`.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { db, json, nowMs } from "./db";
import config, { features } from "./config";

const run = promisify(execFile);
const MAX = 64 * 1024 * 1024;

export interface Repo {
  name: string;
  dir: string;
}

export function repos(): Repo[] {
  const out: Repo[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(config.gitDir);
  } catch {
    return out;
  }
  for (const n of names) {
    const dir = join(config.gitDir, n);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    if (n.endsWith(".git") && existsSync(join(dir, "HEAD"))) out.push({ name: n.slice(0, -4), dir });
    else if (existsSync(join(dir, ".git"))) out.push({ name: n, dir });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function repoDir(name: string): string | null {
  return repos().find((r) => r.name === name)?.dir ?? null;
}

// The bare repos belong to the host user and the container runs as root, which git
// refuses as "dubious ownership"; the repos are read-only here, so trust them.
const GIT_ENV = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };

export async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", dir, ...args], { maxBuffer: MAX, timeout: 60_000, env: GIT_ENV });
  return stdout;
}

// ── scanning ──────────────────────────────────────────────────────────────
const insertCommit = db.prepare(`
  INSERT OR IGNORE INTO commits (repo, sha, short, parents, author, email, date, subject, body, claude, tasks, files, additions, deletions)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const newest = db.prepare(`SELECT MAX(date) d FROM commits WHERE repo = ?`);
const linkStmt = db.prepare(`INSERT OR IGNORE INTO session_commits (session_id, repo, sha, message_id) VALUES (?, ?, ?, ?)`);
// The short sha is a token in the FTS index; tool results live in `aux`. A
// commit belongs to the session whose `git commit` / `git push` call printed
// its sha (quiet commits only surface it in the push range or a `git log`
// right after), within a day of the commit. A sha merely seen in a later
// `git log` elsewhere does not claim it.
const findShort = db.prepare(`
  SELECT m.session_id, m.id, m.aux FROM messages_fts f
  JOIN messages m ON m.id = f.rowid
  JOIN messages u ON u.session_id = m.session_id AND u.kind = 'tool_use' AND u.tool_use_id = m.tool_use_id
  WHERE messages_fts MATCH ? AND m.kind = 'tool_result'
    AND (u.tool_input LIKE '%git commit%' OR u.tool_input LIKE '%git push%' OR u.tool_input LIKE '%git merge%' OR u.tool_input LIKE '%git rebase%')
    AND m.ts BETWEEN ? AND ?
  LIMIT 5
`);

const branchRefs = new Map<string, Map<string, string[]>>(); // repo -> sha -> refs

export function refsFor(repo: string, sha: string): string[] {
  return branchRefs.get(repo)?.get(sha) ?? [];
}

/** Branch/tag name → sha, for the smartlog's heads. */
export function headsFor(repo: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [sha, names] of branchRefs.get(repo) ?? []) for (const n of names) out[n] = sha;
  return out;
}

export async function refreshRepo(r: Repo, full = false): Promise<number> {
  // Branch decorations (cheap; refreshed every scan).
  try {
    const refs = await git(r.dir, ["for-each-ref", "--format=%(refname:short)%1f%(objectname)", "refs/heads", "refs/tags"]);
    const m = new Map<string, string[]>();
    for (const line of refs.split("\n")) {
      const [name, sha] = line.split("\x1f");
      if (!sha) continue;
      if (!m.has(sha)) m.set(sha, []);
      m.get(sha)!.push(name);
    }
    branchRefs.set(r.name, m);
  } catch {}

  const since = full ? null : ((newest.get(r.name) as { d: number | null }).d ?? null);
  const args = ["log", "--all", "--date-order", "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e", "--shortstat", "-n", full ? "5000" : "500"];
  if (since) args.push(`--since=${new Date(since - 86_400_000).toISOString()}`);
  let out: string;
  try {
    out = await git(r.dir, args);
  } catch (e) {
    console.error(`[git] ${r.name}: ${(e as Error).message.slice(0, 200)}`);
    return 0;
  }
  let added = 0;
  const tx = db.transaction(() => {
    // Records are separated by \x1e; --shortstat appends " N files changed, …" after each record.
    for (const rec of out.split("\x1e")) {
      const parts = rec.split("\x1f");
      if (parts.length < 8) continue;
      const [sha0, short, parents, author, email, dateIso, subject, bodyAndStat] = parts;
      const sha = sha0.trim().split("\n").pop()!.trim(); // leading stat of previous record may precede
      if (!/^[0-9a-f]{40}$/.test(sha)) continue;
      const statMatch = bodyAndStat.match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/);
      const body = bodyAndStat.replace(/\n?\s*\d+ files? changed.*$/s, "").trim();
      const claude = /Co-Authored-By:\s*Claude/i.test(body) ? 1 : 0;
      const tasks = [...new Set([...(subject + "\n" + body).matchAll(/Refs?:\s*((?:#\d+[\s,]*)+)/gi)].flatMap((m) => m[1].match(/#\d+/g) ?? []))];
      const r2 = insertCommit.run(r.name, sha, short, parents, author, email, Date.parse(dateIso), subject, body, claude, JSON.stringify(tasks), statMatch ? Number(statMatch[1]) : null, statMatch ? Number(statMatch[2] ?? 0) : null, statMatch ? Number(statMatch[3] ?? 0) : null);
      if (r2.changes) {
        added++;
        if (!linkByTrailer(r.name, sha, body)) linkCommit(r.name, sha, short, Date.parse(dateIso));
      }
    }
  });
  tx();
  return added;
}

/**
 * Primary, exact link: the `AI-Session: <session id>` trailer that the
 * workspace git hook (~/.claude/git-hooks/prepare-commit-msg) adds to every
 * commit a session makes. It survives `land`'s rebase, which changes the sha a
 * session saw printed, so it is the only link that holds for landed commits.
 * Returns true when the commit carried at least one trailer (linked or not:
 * the session may be indexed later, and relinkRecent retries).
 */
const sessionExists = db.prepare(`SELECT 1 FROM sessions WHERE id = ?`);
function linkByTrailer(repo: string, sha: string, body: string | null): boolean {
  const ids = [...(body ?? "").matchAll(/^AI-Session:\s*([0-9a-f-]{36})\s*$/gim)].map((m) => m[1].toLowerCase());
  for (const id of ids) if (sessionExists.get(id)) linkStmt.run(id, repo, sha, null);
  return ids.length > 0;
}

function linkCommit(repo: string, sha: string, short: string, date: number) {
  try {
    const rows = findShort.all(`"${short}"`, date - 3_600_000, date + 86_400_000) as { session_id: string; id: number; aux: string | null }[];
    // Strong evidence only: git's own commit line, the tip of a push range, or
    // the first line of the output (`git log -1` right after committing). A
    // sha on a later `git log` line is someone else's commit being listed.
    const strong = new RegExp(`(^|\\n)\\[[^\\]\\n]* ${short}\\]|\\.\\.${short}\\b|^${short}\\b`);
    for (const row of rows) if (strong.test(row.aux ?? "")) linkStmt.run(row.session_id, repo, sha, row.id);
  } catch {}
}

let scanning = false;
export async function refreshAll(full = false) {
  if (scanning) return;
  scanning = true;
  const t0 = nowMs();
  let total = 0;
  try {
    for (const r of repos()) total += await refreshRepo(r, full);
  } finally {
    scanning = false;
  }
  if (total) console.log(`[git] ${total} new commits in ${nowMs() - t0} ms`);
}

/** Link commits already in the table to sessions indexed after the scan (new transcripts). */
export function relinkRecent(limit = 300) {
  const rows = db.prepare(`SELECT repo, sha, short, date, body FROM commits ORDER BY date DESC LIMIT ?`).all(limit) as { repo: string; sha: string; short: string; date: number; body: string | null }[];
  for (const r of rows) if (!linkByTrailer(r.repo, r.sha, r.body)) linkCommit(r.repo, r.sha, r.short, r.date);
}

let scannerStarted = false;
/** Idempotent: called at boot and whenever the git plugin is saved. */
export function startScanner() {
  if (!features().git) return void console.log("[git] git plugin off");
  if (!existsSync(config.gitDir)) {
    console.log(`[git] ${config.gitDir} not present; commit log disabled`);
    return;
  }
  if (scannerStarted) return;
  scannerStarted = true;
  setTimeout(() => refreshAll(true).catch((e) => console.error("[git] scan failed:", e)), 3_000);
  setInterval(() => {
    if (!features().git) return;
    refreshAll(false).catch((e) => console.error("[git] scan failed:", e));
    relinkRecent();
  }, 5 * 60_000);
}

// ── reading ───────────────────────────────────────────────────────────────
export interface FileDiff {
  path: string;
  oldPath: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string;
}

const PATCH_CAP = 2 * 1024 * 1024;

export async function commitDetail(repo: string, sha: string): Promise<{ files: FileDiff[]; truncated: boolean } | null> {
  const dir = repoDir(repo);
  if (!dir || !/^[0-9a-f]{7,40}$/.test(sha)) return null;
  let numstat: string, patch: string;
  try {
    numstat = await git(dir, ["show", "--format=", "--numstat", "-M", sha]);
    patch = await git(dir, ["show", "--format=", "--patch", "-M", "--no-color", sha]);
  } catch {
    return null;
  }
  const truncated = patch.length > PATCH_CAP;
  if (truncated) patch = patch.slice(0, PATCH_CAP);
  const stats = new Map<string, { a: number; d: number; old: string | null }>();
  for (const line of numstat.split("\n")) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    let path = m[3];
    let old: string | null = null;
    const ren = path.match(/^(.*)\{(.*) => (.*)\}(.*)$/) || path.match(/^(.*) => (.*)$/);
    if (ren) {
      if (ren.length === 5) {
        old = ren[1] + ren[2] + ren[4];
        path = ren[1] + ren[3] + ren[4];
      } else {
        old = ren[1];
        path = ren[2];
      }
    }
    stats.set(path, { a: m[1] === "-" ? 0 : Number(m[1]), d: m[2] === "-" ? 0 : Number(m[2]), old });
  }
  const files: FileDiff[] = [];
  const chunks = patch.split(/^(?=diff --git )/m).filter(Boolean);
  for (const ch of chunks) {
    const head = ch.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    const path = head ? head[2] : "?";
    const st = stats.get(path) ?? { a: 0, d: 0, old: null };
    files.push({ path, oldPath: st.old ?? (head && head[1] !== head[2] ? head[1] : null), additions: st.a, deletions: st.d, binary: /^Binary files/m.test(ch) || /GIT binary patch/.test(ch), patch: ch });
  }
  // Files present in numstat but missing from the (possibly truncated) patch.
  for (const [path, st] of stats) if (!files.some((f) => f.path === path)) files.push({ path, oldPath: st.old, additions: st.a, deletions: st.d, binary: false, patch: "" });
  return { files, truncated };
}

export async function fileAt(repo: string, sha: string, path: string): Promise<string | null> {
  const dir = repoDir(repo);
  if (!dir || !/^[0-9a-f]{7,40}$/.test(sha) || path.includes("..")) return null;
  try {
    const out = await git(dir, ["show", `${sha}:${path}`]);
    return out.length > PATCH_CAP ? out.slice(0, PATCH_CAP) + "\n… truncated" : out;
  } catch {
    return null;
  }
}

export { json };
