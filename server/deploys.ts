// Deploys (the design notes), an optional integration (config deploys.repo):
// what a push-to-deploy queue and Semaphore did, tied to the commits and
// sessions that caused it, plus a guarded way to run a setup template.
//
// Sources, all read-only: the dispatcher's log and queue dir (config
// deploys.logFile / deploys.queueDir, default under the /git mount), the bare
// repos (push → commits), and the Semaphore API. The one write is a request
// file a watcher on the deploy host picks up (deploys.runnerName); it
// validates, runs its preflight and queues the template.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { db, json, nowMs, sharedSchema } from "./db";
import config, { features } from "./config";
import { applyLine, newState, type ParseState, type Run, type Task } from "./deployLog";
import { git, repoDir } from "./git";
import { broadcast } from "./agents";

sharedSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS deploy_runs (
    id TEXT PRIMARY KEY,               -- push:<repo>:<sha8> | manual:<svc>:<ts> | preview:<task>
    kind TEXT NOT NULL, repo TEXT, sha TEXT, service TEXT, by_who TEXT,
    services TEXT DEFAULT '[]', state TEXT, held_reason TEXT,
    queued_at INTEGER, started_at INTEGER, ended_at INTEGER,
    notes TEXT DEFAULT '[]',
    linked INTEGER DEFAULT 0,          -- push: deploy_commits filled from the repo
    at INTEGER                         -- sort key: started, else queued
  );
  CREATE INDEX IF NOT EXISTS deploy_runs_at ON deploy_runs(at DESC);
  CREATE TABLE IF NOT EXISTS deploy_tasks (
    id INTEGER PRIMARY KEY,            -- Semaphore task id
    run_id TEXT NOT NULL, name TEXT, template INTEGER, status TEXT,
    started_at INTEGER, ended_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS deploy_tasks_run ON deploy_tasks(run_id);
  -- The push that first carried each commit.
  CREATE TABLE IF NOT EXISTS deploy_commits (
    repo TEXT NOT NULL, sha TEXT NOT NULL, run_id TEXT NOT NULL,
    PRIMARY KEY (repo, sha)
  );
  CREATE INDEX IF NOT EXISTS deploy_commits_run ON deploy_commits(run_id);
  -- Runs asked for from AI Home (Run…, a chat card): which session asked, so the
  -- run shows on that session and its outcome is posted back (reported).
  CREATE TABLE IF NOT EXISTS deploy_requests (
    id TEXT PRIMARY KEY, template TEXT NOT NULL, slug TEXT NOT NULL, session_id TEXT,
    override INTEGER DEFAULT 0, preview INTEGER DEFAULT 0, at INTEGER,
    run_id TEXT, reported INTEGER DEFAULT 0, message TEXT
  );
  CREATE INDEX IF NOT EXISTS deploy_requests_run ON deploy_requests(run_id);
  `);
  try {
    db.exec(`ALTER TABLE deploy_runs ADD COLUMN session_id TEXT`); // the session that asked for it (a request, or the MCP's "by <machine>:<8>")
  } catch { /* exists */ }
});

const LOG = () => config.deploys.logFile || join(config.gitDir, "auto-dispatch.log");
const QUEUE = () => config.deploys.queueDir || join(config.gitDir, "deploy-queue");
const REQ_DIR = () => join(config.dataDir, "run-requests");
const RES_DIR = () => join(config.dataDir, "run-results");
const sem = config.semaphore;

export function semaphoreEnabled() {
  return !!(sem.url && sem.token);
}

// ── the log ───────────────────────────────────────────────────────────────
let st: ParseState = newState(config.deploys.repo);
let offset = 0;
let inode = 0;
let carry = "";

const upsertRun = db.prepare(`
  INSERT INTO deploy_runs (id, kind, repo, sha, service, by_who, services, state, held_reason, queued_at, started_at, ended_at, notes, at)
  VALUES ($id, $kind, $repo, $sha, $service, $by, $services, $state, $held, $queued, $started, $ended, $notes, $at)
  ON CONFLICT(id) DO UPDATE SET repo = excluded.repo, sha = excluded.sha, service = excluded.service, by_who = excluded.by_who,
    services = excluded.services, state = excluded.state, held_reason = excluded.held_reason, queued_at = excluded.queued_at,
    started_at = excluded.started_at, ended_at = excluded.ended_at, notes = excluded.notes, at = excluded.at
`);
const upsertTask = db.prepare(`
  INSERT INTO deploy_tasks (id, run_id, name, template, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, name = excluded.name, template = excluded.template,
    status = CASE WHEN excluded.status = 'dispatched' AND deploy_tasks.status IN ('running','waiting','starting') THEN deploy_tasks.status ELSE excluded.status END,
    started_at = excluded.started_at, ended_at = excluded.ended_at
`);

type RunsHook = (changes: { id: string; from: string | null; to: string }[]) => void;
let runsHook: RunsHook = () => {};
/** deployActions.ts: pushes on failure, results back to the asking session. */
export function onRunsStored(fn: RunsHook) {
  runsHook = fn;
}

function store(ids: Iterable<string>) {
  const want = new Set(ids);
  const prev = new Map<string, string>();
  for (const id of want) {
    const row = db.prepare(`SELECT state FROM deploy_runs WHERE id = ?`).get(id) as { state: string } | null;
    if (row) prev.set(id, row.state);
  }
  db.transaction(() => {
    // A queue line's "push:?:sha" run renamed to its repo: drop the old row.
    for (const id of want) if (id.startsWith("push:?:") && !st.runs.has(id)) db.prepare(`DELETE FROM deploy_runs WHERE id = ?`).run(id);
    for (const id of want) {
      const r = st.runs.get(id);
      if (!r) continue;
      upsertRun.run({
        $id: r.id, $kind: r.kind, $repo: r.repo, $sha: r.sha, $service: r.service, $by: r.by,
        $services: JSON.stringify(r.services), $state: r.state, $held: r.heldReason,
        $queued: r.queuedAt, $started: r.startedAt, $ended: r.endedAt, $notes: JSON.stringify(r.notes),
        $at: r.startedAt ?? r.queuedAt ?? nowMs(),
      });
    }
    for (const t of st.tasks.values()) if (want.has(t.runId)) upsertTask.run(t.id, t.runId, t.name, t.template, t.status, t.startedAt, t.endedAt);
  })();
  for (const id of want) {
    const r = st.runs.get(id);
    if (r?.kind === "manual") assignSession(r);
  }
  if (!booted) return; // the first parse after a boot replays history: no pushes, no messages
  const changes = [...want].flatMap((id) => {
    const r = st.runs.get(id);
    return r && prev.get(id) !== r.state ? [{ id, from: prev.get(id) ?? null, to: r.state }] : [];
  });
  if (changes.length) {
    try {
      runsHook(changes);
    } catch (e) {
      console.error("[deploys] hook:", (e as Error).message);
    }
  }
}

/**
 * Which session asked for a manual run: an AI Home request (by "ai-home:<8>")
 * matched to its deploy_requests row, or the deploy MCP's "by <machine>:<8>".
 */
function assignSession(r: Run) {
  const cur = db.prepare(`SELECT session_id FROM deploy_runs WHERE id = ?`).get(r.id) as { session_id: string | null } | null;
  if (cur?.session_id) return;
  const by = r.by ?? "";
  let sid: string | null = null;
  if (by.startsWith("ai-home")) {
    const req = db.prepare(`SELECT id, session_id FROM deploy_requests WHERE run_id IS NULL AND slug = ? AND at <= ? AND at > ? ORDER BY at LIMIT 1`).get(r.service ?? "", (r.queuedAt ?? nowMs()) + 15_000, (r.queuedAt ?? nowMs()) - 120_000) as { id: string; session_id: string | null } | null;
    if (req) {
      db.prepare(`UPDATE deploy_requests SET run_id = ? WHERE id = ?`).run(r.id, req.id);
      sid = req.session_id;
    }
  } else {
    const m = /^[a-z0-9-]+:([0-9a-f]{8})$/.exec(by);
    if (m) sid = (db.prepare(`SELECT id FROM sessions WHERE id LIKE ? ORDER BY last_at DESC LIMIT 1`).get(`${m[1]}%`) as { id: string } | null)?.id ?? null;
  }
  if (sid) db.prepare(`UPDATE deploy_runs SET session_id = ? WHERE id = ?`).run(sid, r.id);
}

export function requestOf(id: string) {
  return db.prepare(`SELECT * FROM deploy_requests WHERE id = ?`).get(id) as { id: string; template: string; session_id: string | null; run_id: string | null; at: number; preview: number; override: number; reported: number } | null;
}

/** Read what the log gained since last time; the runs it changed. */
function tailLog(): string[] {
  let s;
  try {
    s = statSync(LOG());
  } catch {
    return [];
  }
  if (s.ino !== inode || s.size < offset) {
    st = newState(config.deploys.repo);
    offset = 0;
    carry = "";
    inode = s.ino;
  }
  if (s.size === offset) return [];
  const fd = openSync(LOG(), "r");
  try {
    const len = s.size - offset;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, offset);
    offset = s.size;
    const text = carry + buf.toString("utf8");
    const lines = text.split("\n");
    carry = lines.pop() ?? "";
    for (const l of lines) applyLine(st, l);
  } finally {
    closeSync(fd);
  }
  const ids = [...st.changed];
  st.changed.clear();
  if (ids.length) store(ids);
  return ids.filter((id) => st.runs.has(id));
}

// ── push → commits ────────────────────────────────────────────────────────
async function linkPushes(): Promise<string[]> {
  const rows = db.prepare(`SELECT id, repo, sha FROM deploy_runs WHERE kind = 'push' AND linked = 0 AND repo IS NOT NULL AND repo != '?' ORDER BY at`).all() as { id: string; repo: string; sha: string }[];
  const done: string[] = [];
  for (const r of rows) {
    const dir = repoDir(r.repo);
    if (!dir) continue;
    let tip: string;
    try {
      tip = (await git(dir, ["rev-parse", "--verify", "-q", `${r.sha}^{commit}`])).trim();
    } catch {
      continue; // not fetched into the mount yet, or gone: try next round
    }
    const prev = db.prepare(`SELECT sha FROM deploy_runs WHERE kind = 'push' AND repo = ? AND at < (SELECT at FROM deploy_runs WHERE id = ?) ORDER BY at DESC LIMIT 1`).get(r.repo, r.id) as { sha: string } | null;
    let shas = [tip];
    if (prev) {
      try {
        const out = await git(dir, ["rev-list", "--max-count=200", tip, `^${prev.sha}`]);
        shas = out.split("\n").filter(Boolean);
        if (!shas.length) shas = [tip];
      } catch {
        /* the previous tip is gone (force push): the tip alone */
      }
    }
    db.transaction(() => {
      const ins = db.prepare(`INSERT OR IGNORE INTO deploy_commits (repo, sha, run_id) VALUES (?, ?, ?)`);
      for (const s of shas) ins.run(r.repo, s, r.id);
      db.prepare(`UPDATE deploy_runs SET linked = 1 WHERE id = ?`).run(r.id);
    })();
    done.push(r.id);
  }
  return done;
}

// ── the queue ─────────────────────────────────────────────────────────────
interface Ticket { kind: string; sha: string | null; service: string | null }
function tickets(): Ticket[] {
  let names: string[] = [];
  try {
    names = readdirSync(QUEUE()).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: Ticket[] = [];
  for (const n of names) {
    try {
      const d = JSON.parse(readFileSync(join(QUEUE(), n), "utf8"));
      out.push({ kind: d.kind, sha: d.new ?? null, service: d.service ?? null });
    } catch { /* mid-write */ }
  }
  return out;
}

function queuePosition(r: { kind: string; sha: string | null; service: string | null }, q: Ticket[]): number | null {
  const i = q.findIndex((t) => (r.kind === "push" ? !!t.sha && !!r.sha && t.sha.startsWith(r.sha) : t.kind === "manual" && t.service === r.service));
  return i >= 0 ? i + 1 : null;
}

// ── Semaphore ─────────────────────────────────────────────────────────────
async function semGet<T>(path: string): Promise<T> {
  const res = await fetch(`${sem.url}/api/project/${sem.project}${path}`, {
    headers: { Authorization: `Bearer ${sem.token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`semaphore ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export interface SemTask {
  id: number;
  template: number;
  templateName: string;
  status: string;
  createdAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  user: string | null;
}

let templateNames = new Map<number, string>();
let templatesAt = 0;
async function templateMap(): Promise<Map<number, string>> {
  if (nowMs() - templatesAt < 10 * 60_000 && templateNames.size) return templateNames;
  const rows = await semGet<{ id: number; name: string }[]>("/templates");
  templateNames = new Map(rows.map((t) => [t.id, t.name]));
  templatesAt = nowMs();
  return templateNames;
}

const ts = (s: unknown) => (typeof s === "string" && s && !s.startsWith("0001") ? Date.parse(s) : null);

let semCache: { at: number; tasks: SemTask[]; error: string | null } = { at: 0, tasks: [], error: null };
async function semTasks(maxAgeMs: number): Promise<{ tasks: SemTask[]; error: string | null }> {
  if (!semaphoreEnabled()) return { tasks: [], error: "Semaphore token not set (AIHOME_SEMAPHORE_TOKEN)" };
  if (nowMs() - semCache.at < maxAgeMs) return semCache;
  try {
    const [raw, names] = await Promise.all([semGet<Record<string, unknown>[]>("/tasks?limit=60"), templateMap().catch(() => templateNames)]);
    const tasks = raw.map((t) => ({
      id: Number(t.id),
      template: Number(t.template_id),
      templateName: String(t.tpl_alias ?? names.get(Number(t.template_id)) ?? `template ${t.template_id}`),
      status: String(t.status ?? "waiting"),
      createdAt: ts(t.created),
      startedAt: ts(t.start),
      endedAt: ts(t.end),
      user: (t.user_name as string) || null,
    }));
    semCache = { at: nowMs(), tasks, error: null };
    // The log only learns a task's end; Semaphore knows waiting vs running.
    const upd = db.prepare(`UPDATE deploy_tasks SET status = ? WHERE id = ? AND status IN ('dispatched','waiting','starting','running') AND status != ?`);
    let moved = false;
    for (const t of tasks) if (["waiting", "starting", "running"].includes(t.status) && upd.run(t.status, t.id, t.status).changes) moved = true;
    if (moved) changed(runIdsForTasks(tasks.map((t) => t.id)));
  } catch (e) {
    semCache = { at: nowMs(), tasks: semCache.tasks, error: (e as Error).message };
  }
  return semCache;
}

function runIdsForTasks(ids: number[]): string[] {
  if (!ids.length) return [];
  return (db.prepare(`SELECT DISTINCT run_id FROM deploy_tasks WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { run_id: string }[]).map((r) => r.run_id);
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export async function taskOutput(id: number): Promise<{ lines: { at: number | null; text: string }[]; status: string | null; error?: string }> {
  if (!semaphoreEnabled()) return { lines: [], status: null, error: "Semaphore token not set" };
  try {
    const [out, task] = await Promise.all([
      semGet<{ time: string; output: string }[]>(`/tasks/${id}/output`),
      semGet<Record<string, unknown>>(`/tasks/${id}`),
    ]);
    // Ansible output is long; the tail is what tells you what happened.
    const lines = out.slice(-800).map((l) => ({ at: ts(l.time), text: String(l.output ?? "").replace(ANSI, "") }));
    return { lines, status: String(task.status ?? "") || null };
  } catch (e) {
    return { lines: [], status: null, error: (e as Error).message };
  }
}

// ── shaping ───────────────────────────────────────────────────────────────
export interface RunOut {
  id: string;
  kind: string;
  repo: string | null;
  sha: string | null;
  service: string | null;
  by: string | null;
  services: string[];
  state: string;
  heldReason: string | null;
  queuePosition: number | null;
  queuedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  notes: string[];
  tasks: { id: number; name: string; template: number; status: string; startedAt: number | null; endedAt: number | null }[];
  commits: { repo: string; sha: string; short: string; subject: string | null }[];
  sessions: { session_id: string; name: string | null }[];
}

function shapeRun(r: Record<string, unknown>, q: Ticket[], withCommits = true): RunOut {
  const id = String(r.id);
  const tasks = (db.prepare(`SELECT id, name, template, status, started_at, ended_at FROM deploy_tasks WHERE run_id = ? ORDER BY id`).all(id) as Record<string, unknown>[]).map((t) => ({
    id: Number(t.id), name: String(t.name), template: Number(t.template), status: String(t.status),
    startedAt: (t.started_at as number) ?? null, endedAt: (t.ended_at as number) ?? null,
  }));
  const commits = withCommits
    ? (db.prepare(`SELECT dc.repo, dc.sha, COALESCE(c.short, substr(dc.sha, 1, 7)) AS short, c.subject FROM deploy_commits dc LEFT JOIN commits c ON c.repo = dc.repo AND c.sha = dc.sha WHERE dc.run_id = ? ORDER BY c.date DESC LIMIT 50`).all(id) as RunOut["commits"])
    : [];
  const sessions = withCommits
    ? (db.prepare(`SELECT DISTINCT x.session_id, COALESCE(s.name, s.ai_title, substr(s.first_prompt, 1, 60)) AS name FROM (
        SELECT sc.session_id FROM deploy_commits dc JOIN session_commits sc ON sc.repo = dc.repo AND sc.sha = dc.sha WHERE dc.run_id = ?1
        UNION SELECT session_id FROM deploy_runs WHERE id = ?1 AND session_id IS NOT NULL) x LEFT JOIN sessions s ON s.id = x.session_id`).all(id) as RunOut["sessions"])
    : [];
  const state = String(r.state);
  const out: RunOut = {
    id, kind: String(r.kind), repo: (r.repo as string) ?? null, sha: (r.sha as string) ?? null,
    service: (r.service as string) ?? null, by: (r.by_who as string) ?? null,
    services: json<string[]>(r.services as string, []), state, heldReason: (r.held_reason as string) ?? null,
    queuePosition: null, queuedAt: (r.queued_at as number) ?? null, startedAt: (r.started_at as number) ?? null,
    endedAt: (r.ended_at as number) ?? null, notes: json<string[]>(r.notes as string, []), tasks, commits, sessions,
  };
  if (state === "queued") out.queuePosition = queuePosition(out, q);
  return out;
}

const ACTIVE = `state IN ('queued','held','deploying')`;
// A queued/deploying row the dispatcher abandoned (killed, rebooted) would
// stay "active" forever: after 6 h with no ticket it is shown as unknown.
const STALE_MS = 6 * 3600_000;

function staleFix(r: RunOut, q: Ticket[]) {
  if ((r.state === "queued" || r.state === "deploying") && nowMs() - (r.startedAt ?? r.queuedAt ?? 0) > STALE_MS && !queuePosition(r, q)) r.state = "unknown";
}

export async function listRuns(opts: { limit: number; before?: number; repo?: string; q?: string }) {
  const q = tickets();
  const where = ["1=1"];
  const args: (string | number)[] = [];
  if (opts.before) { where.push("at < ?"); args.push(opts.before); }
  if (opts.repo) { where.push("(repo = ? OR service = ?)"); args.push(opts.repo, opts.repo); }
  if (opts.q) { where.push("(services LIKE ? OR sha LIKE ? OR service LIKE ? OR id IN (SELECT run_id FROM deploy_tasks WHERE name LIKE ? OR CAST(id AS TEXT) = ?))"); const like = `%${opts.q}%`; args.push(like, `${opts.q}%`, like, like, opts.q); }
  const rows = db.prepare(`SELECT * FROM deploy_runs WHERE ${where.join(" AND ")} ORDER BY at DESC LIMIT ?`).all(...args, opts.limit) as Record<string, unknown>[];
  const runs = rows.map((r) => shapeRun(r, q));
  runs.forEach((r) => staleFix(r, q));
  // Semaphore tasks the queue never saw: started by hand in the Semaphore UI.
  const s = await semTasks(page.open() ? 5000 : 30_000);
  const known = new Set((db.prepare(`SELECT id FROM deploy_tasks WHERE id >= ?`).all(Math.min(...s.tasks.map((t) => t.id), 1e12)) as { id: number }[]).map((r) => r.id));
  const oldest = runs.length && runs.length === opts.limit ? runs[runs.length - 1].startedAt ?? runs[runs.length - 1].queuedAt ?? 0 : 0;
  const external = opts.repo || opts.q ? [] : s.tasks.filter((t) => !known.has(t.id) && (t.startedAt ?? t.createdAt ?? 0) >= oldest && (!opts.before || (t.startedAt ?? t.createdAt ?? 0) < opts.before));
  return { runs, external, queue: q, semaphoreUrl: sem.publicUrl, semaphoreError: s.error, enabled: semaphoreEnabled() };
}

export function getRun(id: string): RunOut | null {
  const r = db.prepare(`SELECT * FROM deploy_runs WHERE id = ?`).get(id) as Record<string, unknown> | null;
  if (!r) return null;
  const q = tickets();
  const out = shapeRun(r, q);
  staleFix(out, q);
  return out;
}

export function runForTask(task: number): string | null {
  return (db.prepare(`SELECT run_id FROM deploy_tasks WHERE id = ?`).get(task) as { run_id: string } | null)?.run_id ?? null;
}

/** The deploy a commit rode, small enough for every commit row. */
export interface CommitDeploy { run: string; state: string; services: string[]; heldReason: string | null; queuePosition: number | null; endedAt: number | null }
let qCache: { at: number; q: Ticket[] } = { at: 0, q: [] };
export function commitDeploy(repo: string, sha: string): CommitDeploy | null {
  const r = db.prepare(`SELECT r.* FROM deploy_commits dc JOIN deploy_runs r ON r.id = dc.run_id WHERE dc.repo = ? AND dc.sha = ?`).get(repo, sha) as Record<string, unknown> | null;
  if (!r) return null;
  if (nowMs() - qCache.at > 2000) qCache = { at: nowMs(), q: tickets() };
  const out = shapeRun(r, qCache.q, false);
  staleFix(out, qCache.q);
  return { run: out.id, state: out.state, services: out.services, heldReason: out.heldReason, queuePosition: out.queuePosition, endedAt: out.endedAt };
}

/** Runs a session's commits rode: active ones, and ones that ended in the last `sinceMs`. */
export function sessionDeploys(sessionId: string, sinceMs = 3600_000): RunOut[] {
  const rows = db.prepare(`
    SELECT * FROM deploy_runs r WHERE (r.${ACTIVE} OR r.ended_at > ?) AND (
      r.session_id = ? OR r.id IN (
        SELECT dc.run_id FROM session_commits sc JOIN deploy_commits dc ON dc.repo = sc.repo AND dc.sha = sc.sha WHERE sc.session_id = ?))
    ORDER BY r.at DESC LIMIT 5`).all(nowMs() - sinceMs, sessionId, sessionId) as Record<string, unknown>[];
  const q = tickets();
  return rows.map((r) => { const o = shapeRun(r, q, false); staleFix(o, q); return o; }).filter((r) => r.state !== "unknown");
}

// ── runnable templates ────────────────────────────────────────────────────
export interface Runnable { name: string; id: number | null; approval: boolean }
let runnableCache: { at: number; list: Runnable[]; error: string | null } = { at: 0, list: [], error: null };

/** runnable.txt (one name per line; "approval: <name>" for the ask list) + ids from templates.yml, at the deploys repo's main. */
export async function runnable(): Promise<{ list: Runnable[]; error: string | null }> {
  if (nowMs() - runnableCache.at < 60_000) return runnableCache;
  const dir = config.deploys.repo ? repoDir(config.deploys.repo) : null;
  if (!dir) return { list: [], error: config.deploys.repo ? `${config.deploys.repo} repo not mounted` : "deploys are not configured" };
  try {
    const [txt, yml] = await Promise.all([
      git(dir, ["show", `main:${config.deploys.runnablePath}`]),
      git(dir, ["show", `main:${config.deploys.templatesPath}`]),
    ]);
    const ids = new Map<string, number>();
    for (const raw of yml.split("\n")) {
      const line = raw.split("#", 1)[0].trim();
      if (!line.startsWith("- {")) continue;
      const name = /name:\s*['"]?([^,'"}]+)/.exec(line)?.[1]?.trim();
      const id = /\bid:\s*(\d+)/.exec(line)?.[1];
      if (name && id) ids.set(name, Number(id));
    }
    const list: Runnable[] = [];
    for (const raw of txt.split("\n")) {
      const line = raw.split("#", 1)[0].trim();
      if (!line) continue;
      const approval = line.startsWith("approval:");
      const name = approval ? line.slice(9).trim() : line;
      list.push({ name, id: ids.get(name) ?? null, approval });
    }
    runnableCache = { at: nowMs(), list: list.sort((a, b) => a.name.localeCompare(b.name)), error: null };
  } catch (e) {
    runnableCache = { at: nowMs(), list: runnableCache.list, error: `cannot read runnable.txt: ${(e as Error).message.split("\n")[0]}` };
  }
  return runnableCache;
}

/** Drop a request file for the deploy host's watcher (atomic rename: the path unit never sees half a file). */
export function dropRequest(body: Record<string, unknown>): string {
  mkdirSync(REQ_DIR(), { recursive: true });
  mkdirSync(RES_DIR(), { recursive: true });
  const id = randomUUID();
  const tmp = join(REQ_DIR(), `.${id}.tmp`);
  writeFileSync(tmp, JSON.stringify({ ...body, id, at: new Date().toISOString() }));
  renameSync(tmp, join(REQ_DIR(), `${id}.json`));
  return id;
}

export interface RunnerResult { ok: boolean; message: string; refused?: boolean; sha?: string }

/** Wait for aihome-run's answer to request `id`; null when it did not come in `ms`. */
export async function awaitResult(id: string, ms: number): Promise<RunnerResult | null> {
  const res = join(RES_DIR(), `${id}.json`);
  const until = nowMs() + ms;
  while (nowMs() < until) {
    await Bun.sleep(300);
    if (!existsSync(res)) continue;
    try {
      const d = JSON.parse(readFileSync(res, "utf8")) as RunnerResult;
      try { unlinkSync(res); } catch { /* the runner's dir; not ours to fail on */ }
      return d;
    } catch { /* mid-write */ }
  }
  return null;
}

/**
 * the owner releases a push held by a schedule (or, with override, by the
 * rain/timer checks): aihome-run → auto_dispatch.py --release, which re-judges
 * the held targets as the owner identity within ~15 s (#559).
 */
export async function requestRelease(runId: string, override: boolean): Promise<RunnerResult> {
  const r = getRun(runId);
  if (!r) return { ok: false, message: "no such run" };
  if (r.kind !== "push" || r.state !== "held" || !r.sha) return { ok: false, message: "only a held push can be released" };
  const id = dropRequest({ kind: "release", sha: r.sha, override });
  const d = await awaitResult(id, 20_000);
  if (d) setTimeout(tick, 1500);
  return d ?? { ok: false, message: `${config.deploys.runnerName} did not answer in 20 s (is its request watcher running? docs/PLUGINS.md)` };
}

/**
 * Ask the deploy host to run a template: a request file for `aihome-run` (validates the
 * name against runnable.txt, runs the preflight unless override, queues it).
 */
export async function requestRun(template: string, override: boolean, opts: { preview?: boolean; sessionId?: string | null } = {}): Promise<{ ok: boolean; message: string; refused?: boolean; request?: string }> {
  const { list } = await runnable();
  if (!list.some((r) => r.name === template)) return { ok: false, message: `'${template}' is not in runnable.txt` };
  const sessionId = opts.sessionId && /^[0-9a-f-]{8,}$/.test(opts.sessionId) ? opts.sessionId : null;
  // The row goes in before the deploy host can answer (the queue line can land before the
  // result file), so the id is chosen here and the file dropped after it.
  const id = dropRequest({ template, override, preview: !!opts.preview, session: sessionId?.slice(0, 8) });
  db.prepare(`INSERT INTO deploy_requests (id, template, slug, session_id, override, preview, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, template, template.replace(/ /g, "-"), sessionId, override ? 1 : 0, opts.preview ? 1 : 0, nowMs());
  const d = await awaitResult(id, 20_000);
  if (d) {
    db.prepare(`UPDATE deploy_requests SET message = ? WHERE id = ?`).run(d.message, id);
    if (!d.ok) db.prepare(`UPDATE deploy_requests SET reported = 1 WHERE id = ?`).run(id); // nothing will run: nothing to report
    setTimeout(tick, 1500);
    return { ...d, request: id };
  }
  db.prepare(`UPDATE deploy_requests SET reported = 1 WHERE id = ?`).run(id);
  return { ok: false, message: `${config.deploys.runnerName} did not answer in 20 s (is its request watcher running? docs/PLUGINS.md)` };
}

// ── live ──────────────────────────────────────────────────────────────────
// The /deploys page asks often while open; the session chip and the commit
// rows ride the broadcast.
const page = (() => {
  let lastAt = 0;
  return { seen: () => (lastAt = nowMs()), open: () => nowMs() - lastAt < 30_000 };
})();
export const notePageOpen = page.seen;

function changed(ids: string[]) {
  if (ids.length) broadcast("deploys", { runs: [...new Set(ids)] });
}

let timer: ReturnType<typeof setTimeout> | null = null;
let booted = false;
async function tick() {
  if (timer) clearTimeout(timer);
  let active = false;
  try {
    const grew = tailLog();
    const linked = await linkPushes();
    // The first parse after a boot touches every run: nobody needs that broadcast.
    if (booted) changed([...grew, ...linked]);
    booted = true;
    active = !!(db.prepare(`SELECT 1 FROM deploy_runs WHERE ${ACTIVE} AND at > ? LIMIT 1`).get(nowMs() - STALE_MS));
    if (active || page.open()) await semTasks(4000);
  } catch (e) {
    console.error("[deploys]", (e as Error).message);
  }
  // Switched off in Settings: stop polling until startDeploys runs again.
  timer = features().deploys ? setTimeout(tick, active || page.open() ? 5000 : 30_000) : null;
}

export function anyActive(): boolean {
  return !!(db.prepare(`SELECT 1 FROM deploy_runs WHERE ${ACTIVE} AND at > ? LIMIT 1`).get(nowMs() - STALE_MS));
}

/** Idempotent: called at boot and whenever the deploys plugin is saved. */
export function startDeploys() {
  if (!features().deploys) {
    console.log("[deploys] deploys plugin off");
    return;
  }
  if (timer) return;
  tick();
}
