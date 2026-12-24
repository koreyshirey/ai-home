import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { codexAuthCommand } from "./codexAuth";
import { db, json, nowMs, currentApp } from "./db";
import { connectedMachines, listMachines, broadcast, sendToMachine, machineHosts, machineCaps } from "./agents";
import { ensureIsl, newGrant } from "./isl";
import { listDir } from "./fsx";
import { dueForPruning, runRetention } from "./retention";
import { summarizer, summarizeViaAgent } from "./summarize";
import { wsx, machineHasWs, newWorkspaceId, parseWorkspace, WS_ID_RE, type SessionWorkspace } from "./workspaces";
import config from "./config";
import { claudeAuthCommand } from "./claudeAuth";
import { getHosted, hostedRuntime } from "./hosted";
import { fetchFile } from "./files";
import { cachedBlob, readBlob, MIME, ext } from "./artifacts";
import { repos as gitRepos, refsFor, headsFor, commitDetail, fileAt, refreshAll } from "./git";
import { usage, limits } from "./usage";
import { presenceSnapshot } from "./presence";
import { backgroundOf } from "./background";
import { setManualTasks } from "./tasks";
import { commitDeploy } from "./deploys";
import type { User } from "./auth";

type Env = { Variables: { user: User; service?: string } };
export const api = new Hono<Env>();

const SESSION_COLS = `
  s.id, s.machine, s.machines, s.slug, s.cwd, s.name, s.ai_title, s.first_prompt, s.model_pref,
  s.started_at, s.last_at, s.models, s.branch, s.version, s.entrypoint,
  s.turns, s.tool_calls, s.input_tokens, s.output_tokens, s.cache_read, s.cache_create,
  s.status, s.archived_at, s.forked_from, s.continued_from, s.summary, s.pruned_at,
  s.repos, s.effort, s.tasks, s.tags, s.set_fields, s.workspace,
  s.reply_at, s.user_at, s.seen_at
`;

interface SessionRow {
  id: string;
  machine: string;
  machines: string;
  name: string | null;
  ai_title: string | null;
  first_prompt: string | null;
  models: string;
  repos: string;
  tasks: string;
  tags: string;
  set_fields: string;
  [k: string]: unknown;
}

function displayName(r: SessionRow) {
  return r.name || r.ai_title || (r.first_prompt ? r.first_prompt.replace(/\s+/g, " ").slice(0, 80) : null) || r.id.slice(0, 8);
}

/**
 * A reply the owner has not read: Claude's last text is newer than both the last
 * time a client had the session open and the owner's own last message. The UI
 * hides it while the session is still working.
 */
function isUnread(r: SessionRow) {
  const reply = (r.reply_at as number | null) ?? 0;
  return reply > 0 && reply > Math.max((r.seen_at as number | null) ?? 0, (r.user_at as number | null) ?? 0);
}

function shape(r: SessionRow, running: Map<string, { machine: string; status: string; entrypoint: string }>) {
  const run = running.get(r.id);
  const h = getHosted(r.id);
  const hostedRt = hostedRuntime(r.id);
  const machines = json<string[]>(r.machines, []);
  const online = new Set(connectedMachines());
  // Where a message to this session could run right now: a machine that holds
  // its transcript, is online, and hosts sessions. Phase 3 adds "continue on"
  // for machines that do not hold it yet.
  const canHostOn = machines.filter((m) => online.has(m) && machineHosts(m));
  // Machines that could take the session after a copy from the hub.
  const canMoveTo = [...online].filter((m) => machineHosts(m) && !machines.includes(m));
  const parent = r.forked_from ? (db.prepare(`SELECT name, ai_title, first_prompt, id FROM sessions WHERE id = ?`).get(String(r.forked_from)) as SessionRow | null) : null;
  const runtime = hostedRt ?? (run ? "terminal" : "none");
  const bg = backgroundOf(r.id, runtime !== "none");
  return {
    ...r,
    display_name: displayName(r),
    machines,
    models: json<string[]>(r.models, []),
    repos: json<string[]>(r.repos, []),
    tasks: json<string[]>(r.tasks, []),
    tags: json<string[]>(r.tags, []),
    set_fields: json<string[]>(r.set_fields, []),
    workspace: parseWorkspace(r.workspace as string | null),
    runtime,
    background: bg.n,
    background_label: bg.label,
    runtime_machine: h?.machine ?? run?.machine ?? null,
    runtime_status: h ? h.state : (run?.status ?? null),
    pending: !!h?.pending,
    unread: isUnread(r),
    can_host_on: canHostOn,
    can_move_to: canMoveTo,
    forked_from_name: parent ? displayName(parent) : null,
    forks: (db.prepare(`SELECT COUNT(*) n FROM sessions WHERE forked_from = ?`).get(r.id) as { n: number }).n,
    artifacts: (db.prepare(`SELECT COUNT(*) n FROM artifacts WHERE session_id = ?`).get(r.id) as { n: number }).n,
  };
}

function modelPref(id: string): string | undefined {
  const r = db.prepare(`SELECT model_pref FROM sessions WHERE id = ?`).get(id) as { model_pref: string | null } | null;
  return r?.model_pref ?? undefined;
}

type Pick = { machine: string; materialize?: { source: string; files: { path: string; bytes: number }[] } } | { error: string; status: 409 | 404 };

/**
 * Pick the machine a message to `id` should go to. A machine that holds the
 * transcript and is online wins; otherwise any online hosting machine takes
 * it after copying the transcript from the hub (the design notes).
 */
function hostMachineFor(id: string): Pick {
  const h = getHosted(id);
  if (h) return { machine: h.machine };
  const row = db.prepare(`SELECT machine, machines FROM sessions WHERE id = ?`).get(id) as { machine: string; machines: string } | null;
  if (!row) return { error: "not found", status: 404 };
  const running = runningMap();
  if (running.has(id)) return { error: `open in a terminal on ${running.get(id)!.machine}; AI Home shows it read-only (fork it to continue here)`, status: 409 };
  const machines = json<string[]>(row.machines, []);
  const online = connectedMachines();
  const ordered = [row.machine, ...machines.filter((m) => m !== row.machine)];
  const holder = ordered.find((m) => online.includes(m) && machineHosts(m));
  if (holder) return { machine: holder };
  const target = online.find((m) => machineHosts(m));
  if (!target) return { error: `no online machine can run this session (transcript on ${machines.join(", ") || "no machine"})`, status: 409 };
  // Copy from whichever machine's copy is the longest.
  const files = db.prepare(`SELECT machine, path, bytes FROM files WHERE session_id = ? ORDER BY bytes DESC`).all(id) as { machine: string; path: string; bytes: number }[];
  if (!files.length) return { error: "the hub holds no transcript for this session", status: 409 };
  const source = files[0].machine;
  return { machine: target, materialize: { source, files: files.filter((f) => f.machine === source).map((f) => ({ path: f.path, bytes: f.bytes })) } };
}

// A transcript that grew this recently without the hub hosting it has a
// terminal writing it, whatever ~/.claude/sessions says (the harness can
// restart a session under a new id without rewriting that file; 2026-10-23).
const RECENT_WRITE_MS = 120_000;

export function runningMap() {
  const online = new Set(connectedMachines());
  const m = new Map<string, { machine: string; status: string; entrypoint: string }>();
  // sdk-ts (Claude) and codex are AI Home's own agent-hosted sessions: the hosted record is the
  // truth for those, never "a terminal". Counting them made every hosted
  // session read "open in a terminal" (and forked on send) whenever the hub
  // or agent restarted and the hosted record was not back yet.
  for (const r of db.prepare(`SELECT machine, session_id, status, entrypoint FROM running`).all() as { machine: string; session_id: string; status: string; entrypoint: string }[]) {
    if (r.entrypoint === "sdk-ts" || r.entrypoint === "codex") continue;
    if (online.has(r.machine)) m.set(r.session_id, { machine: r.machine, status: r.status, entrypoint: r.entrypoint });
  }
  const recent = db.prepare(
    `SELECT f.session_id, f.machine FROM files f LEFT JOIN sessions s ON s.id = f.session_id
     WHERE f.kind = 'transcript' AND f.mtime > ? AND COALESCE(s.entrypoint, '') NOT IN ('sdk-ts', 'codex')`,
  ).all(nowMs() - RECENT_WRITE_MS) as { session_id: string; machine: string }[];
  for (const r of recent) {
    if (!r.session_id || m.has(r.session_id) || getHosted(r.session_id) || !online.has(r.machine)) continue;
    m.set(r.session_id, { machine: r.machine, status: "busy", entrypoint: "recent-write" });
  }
  return m;
}

api.get("/overview", (c) => {
  const running = runningMap();
  const active = (db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE s.status = 'active' ORDER BY s.last_at DESC`).all() as SessionRow[]).map((r) => shape(r, running));
  const counts = db.prepare(`SELECT status, COUNT(*) n FROM sessions GROUP BY status`).all() as { status: string; n: number }[];
  return c.json({
    machines: listMachines(),
    active,
    counts: Object.fromEntries(counts.map((r) => [r.status, r.n])),
  });
});

api.get("/filters", (c) => {
  const repos = db.prepare(`SELECT value v, COUNT(*) n FROM sessions, json_each(sessions.repos) GROUP BY value ORDER BY n DESC`).all();
  const efforts = db.prepare(`SELECT effort v, COUNT(*) n FROM sessions WHERE effort IS NOT NULL GROUP BY effort ORDER BY n DESC`).all();
  const tags = db.prepare(`SELECT value v, COUNT(*) n FROM sessions, json_each(sessions.tags) GROUP BY value ORDER BY n DESC`).all();
  const tasks = db.prepare(`SELECT value v, COUNT(*) n FROM sessions, json_each(sessions.tasks) GROUP BY value ORDER BY n DESC LIMIT 200`).all();
  return c.json({ repos, efforts, tags, tasks, machines: listMachines().map((m) => m.id) });
});

api.get("/sessions", (c) => {
  const q = c.req.query("q")?.trim() ?? "";
  const status = c.req.query("status") ?? "archived";
  const machine = c.req.query("machine");
  const repo = c.req.query("repo");
  const effort = c.req.query("effort");
  const task = c.req.query("task");
  const tag = c.req.query("tag");
  // Tags hidden on this device (Nav), comma-separated: a session carrying any of them drops out.
  const hide = (c.req.query("hide") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
  const before = Number(c.req.query("before") ?? 0);

  const where: string[] = [];
  const args: (string | number)[] = [];
  if (status !== "all") {
    where.push("s.status = ?");
    args.push(status);
  }
  if (machine) {
    where.push("instr(s.machines, json_quote(?)) > 0");
    args.push(machine);
  }
  if (repo) {
    where.push("EXISTS (SELECT 1 FROM json_each(s.repos) WHERE value = ?)");
    args.push(repo);
  }
  if (effort) {
    where.push("s.effort = ?");
    args.push(effort);
  }
  if (task) {
    where.push("EXISTS (SELECT 1 FROM json_each(s.tasks) WHERE value = ?)");
    args.push(task.startsWith("#") ? task : "#" + task);
  }
  if (tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(s.tags) WHERE value = ?)");
    args.push(tag);
  }
  if (hide.length) {
    where.push(`NOT EXISTS (SELECT 1 FROM json_each(s.tags) WHERE value IN (${hide.map(() => "?").join(",")}))`);
    args.push(...hide);
  }
  if (before) {
    where.push("s.last_at < ?");
    args.push(before);
  }

  const running = runningMap();
  if (q) {
    // Full-text: rank sessions by their best-matching message, with a snippet.
    const fts = q.replace(/["*()]/g, " ").trim().split(/\s+/).map((w) => `"${w}"`).join(" ");
    // Best 3000 matching rows, then the best row per session carries the snippet.
    // Prompts and replies weigh 8×, tool output 1×; the snippet comes from whichever matched (-1).
    const sql = `
      WITH hits AS (
        SELECT rowid AS mid, session_id, bm25(messages_fts, 8.0, 1.0) AS rank,
               snippet(messages_fts, -1, '\u0001', '\u0002', '…', 14) AS snip
        FROM messages_fts WHERE messages_fts MATCH ?
        ORDER BY rank LIMIT 3000
      ),
      best AS (
        SELECT session_id, MIN(rank) AS rank FROM hits GROUP BY session_id
      )
      SELECT ${SESSION_COLS}, b.rank,
             (SELECT h.snip FROM hits h WHERE h.session_id = b.session_id ORDER BY h.rank LIMIT 1) AS snip
      FROM best b JOIN sessions s ON s.id = b.session_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY b.rank LIMIT ?`;
    const rows = db.prepare(sql).all(fts, ...args, limit) as (SessionRow & { snip: string })[];
    return c.json({ sessions: rows.map((r) => ({ ...shape(r, running), snippet: r.snip })) });
  }
  const sql = `SELECT ${SESSION_COLS} FROM sessions s ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY s.last_at DESC LIMIT ?`;
  const rows = db.prepare(sql).all(...args, limit) as SessionRow[];
  return c.json({ sessions: rows.map((r) => shape(r, running)) });
});

api.get("/sessions/:id", (c) => {
  const r = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE s.id = ?`).get(c.req.param("id")) as SessionRow | null;
  if (!r) return c.json({ error: "not found" }, 404);
  const files = db.prepare(`SELECT machine, path, bytes, kind, mtime FROM files WHERE session_id = ? ORDER BY machine, path`).all(r.id);
  const h = getHosted(r.id);
  return c.json({ session: shape(r, runningMap()), files, hosted: h ? { state: h.state, machine: h.machine, model: h.model, mode: h.mode, pending: h.pending, error: h.error } : null });
});

/**
 * Messages, oldest first in the response. `after=<id>` pages forward (live
 * appends); `before=<id>` pages backward; neither = the latest `limit` rows,
 * so a long session opens at its end.
 */
api.get("/sessions/:id/messages", (c) => {
  const id = c.req.param("id");
  const after = c.req.query("after") != null ? Number(c.req.query("after")) : null;
  const before = c.req.query("before") != null ? Number(c.req.query("before")) : null;
  const limit = Math.min(Number(c.req.query("limit") ?? 400), 2000);
  const all = c.req.query("include") === "all";
  const kinds = all ? "" : "AND kind NOT IN ('meta','thinking','command_output')";
  const cols = `id, line_no, uuid, parent_uuid, ts, role, kind, COALESCE(NULLIF(text, ''), aux, '') AS text,
                tool_name, tool_input, tool_use_id, tool_summary, is_error, is_sidechain, agent_id, model, truncated,
                CASE WHEN kind = 'image' THEN (SELECT a.id FROM artifacts a WHERE a.uuid = messages.uuid AND a.block_idx = messages.block_idx AND a.kind = 'image' LIMIT 1) END AS image_id`;
  let rows: Record<string, unknown>[];
  let more: boolean;
  if (after != null) {
    rows = db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? AND id > ? ${kinds} ORDER BY id LIMIT ?`).all(id, after, limit) as Record<string, unknown>[];
    more = rows.length === limit;
  } else {
    const cond = before != null ? "AND id < ?" : "";
    const args: (string | number)[] = before != null ? [id, before, limit] : [id, limit];
    rows = (db.prepare(`SELECT ${cols} FROM messages WHERE session_id = ? ${cond} ${kinds} ORDER BY id DESC LIMIT ?`).all(...args) as Record<string, unknown>[]).reverse();
    more = rows.length === limit; // more *earlier* rows
  }
  return c.json({ messages: rows, more });
});

api.get("/sessions/:id/paths", (c) => {
  const rows = db.prepare(`SELECT path, reads, writes, edits FROM session_paths WHERE session_id = ? ORDER BY (writes + edits) DESC, reads DESC`).all(c.req.param("id"));
  return c.json({ paths: rows });
});

const FIELDS = ["name", "repos", "effort", "tasks", "tags"] as const;

api.patch("/sessions/:id", async (c) => {
  const id = c.req.param("id");
  const cur = db.prepare(`SELECT set_fields FROM sessions WHERE id = ?`).get(id) as { set_fields: string } | null;
  if (!cur) return c.json({ error: "not found" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const set = new Set(json<string[]>(cur.set_fields, []));
  const updates: string[] = [];
  const args: (string | null)[] = [];
  for (const f of FIELDS) {
    if (!(f in body)) continue;
    const v = body[f];
    if (f === "name" || f === "effort") {
      const s = typeof v === "string" ? v.trim() : "";
      updates.push(`${f} = ?`);
      args.push(s || null);
      if (s) set.add(f);
      else set.delete(f);
    } else {
      const arr = Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : [];
      updates.push(`${f} = ?`);
      args.push(JSON.stringify([...new Set(arr)]));
      set.add(f);
    }
  }
  if (!updates.length) return c.json({ error: "nothing to update" }, 400);
  updates.push("set_fields = ?");
  args.push(JSON.stringify([...set]));
  db.prepare(`UPDATE sessions SET ${updates.join(", ")} WHERE id = ?`).run(...args, id);
  // the owner's task list is also the session's manual task links (the design notes).
  if ("tasks" in body) setManualTasks(id, Array.isArray(body.tasks) ? body.tasks.map(String) : []);
  broadcast("session", { id });
  const r = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE s.id = ?`).get(id) as SessionRow;
  return c.json({ session: shape(r, runningMap()) });
});

api.post("/sessions/:id/archive", (c) => {
  const id = c.req.param("id");
  db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ?`).run(nowMs(), id);
  broadcast("session", { id });
  return c.json({ ok: true });
});

// the owner had the session open and visible: everything up to now is read.
// Called with ?unread=1 to mark it unread again.
// What the push rule sees (presence.ts): which devices count as in use.
api.get("/presence", (c) => c.json(presenceSnapshot()));

api.post("/sessions/:id/seen", (c) => {
  const id = c.req.param("id");
  if (c.req.query("unread")) db.prepare(`UPDATE sessions SET seen_at = 0, user_at = 0 WHERE id = ?`).run(id);
  else db.prepare(`UPDATE sessions SET seen_at = ? WHERE id = ?`).run(nowMs(), id);
  broadcast("session", { id });
  return c.json({ ok: true });
});

api.post("/sessions/:id/unarchive", (c) => {
  const id = c.req.param("id");
  db.prepare(`UPDATE sessions SET status = 'active' WHERE id = ?`).run(id);
  broadcast("session", { id });
  return c.json({ ok: true });
});

// ── live chat (phase 2) ───────────────────────────────────────────────────
const MODES = new Set(["default", "acceptEdits", "plan", "auto", "dontAsk"]);

export interface NewSession {
  machine?: string;
  text?: string;
  name?: string;
  mode?: string;
  model?: string;
  workspace?: { title?: string } | boolean;
  /** Images and files sent with the first message (same shape and cap as /send). */
  attachments?: unknown;
  // Tasks integration: fields preset as the owner's, and a hook run on the new row
  // before the agent is told to start (links), undone if the start fails.
  preset?: { tasks?: string[]; effort?: string | null };
  /** Tags on the new row (derived, not the owner's): a test's can carry "test", so the nav can hide them. */
  tags?: unknown;
  onRow?: (id: string) => void;
  onRollback?: (id: string) => void;
  /** Nobody watching (the task queue): the agent starts it with AIHOME_IDENTITY=unattended (agent AIHOME_IDENTITY_VARS), so server-side guards judge it under that identity's rules (#559). */
  unattended?: boolean;
}

/** Start a new hosted session (the "+ New" path, and Resolve on a task). */
/** Up to 8 short tags, trimmed and deduped; anything else is dropped. */
export function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const t of raw) if (typeof t === "string" && t.trim() && t.trim().length <= 40) out.add(t.trim());
  return [...out].slice(0, 8);
}

export function startNewSession(body: NewSession): { id: string } | { error: string; status: 400 | 409 } {
  const machine = String(body.machine ?? "");
  const text = String(body.text ?? "").trim();
  const attachments = cleanAttachments(body.attachments);
  if ("error" in attachments) return { error: attachments.error, status: 400 };
  if (!machine || (!text && !attachments.length)) return { error: "machine and a message or attachment are required", status: 400 };
  if (!connectedMachines().includes(machine) || !machineHosts(machine)) return { error: `${machine} is not online or does not host sessions`, status: 409 };
  const id = randomUUID();
  const name = String(body.name ?? "").trim() || null;
  const model = String(body.model ?? "").trim() || null;
  // Workspace (the design notes): its own git worktrees on that machine, so this
  // session can never edit or commit another session's work. The title is free
  // text and editable; the id is fixed and names the folder and branch.
  let workspace: SessionWorkspace | null = null;
  if (body.workspace) {
    if (!machineHasWs(machine)) return { error: `${machine}'s agent does not support workspaces yet (update it)`, status: 409 };
    const wanted = typeof body.workspace === "object" ? String(body.workspace.title ?? "").trim() : "";
    const title = (wanted || name || text.split(/\s+/).slice(0, 6).join(" ") || attachments[0]?.name || "attachment").slice(0, 120);
    workspace = { id: newWorkspaceId(title), title, machine };
  }
  // Preset tasks/effort are derived values, not the owner's: the spawned link
  // keeps them derived, and later evidence (a follow-up task) can still add.
  const setFields = name ? ["name"] : [];
  db.prepare(
    `INSERT INTO sessions (id, machine, machines, name, set_fields, status, created_at, last_at, started_at, model_pref, workspace, tasks, effort, tags)
     VALUES (?, ?, json_array(?), ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, machine, machine, name, JSON.stringify(setFields), nowMs(), nowMs(), nowMs(), model, workspace ? JSON.stringify(workspace) : null, JSON.stringify(body.preset?.tasks ?? []), body.preset?.effort ?? null, JSON.stringify(cleanTags(body.tags)));
  body.onRow?.(id);
  try {
    sendToMachine(machine, { t: "start", sessionId: id, isNew: true, text: text || "(see attachments)", attachments: attachments.length ? attachments : undefined, mode: MODES.has(String(body.mode)) ? body.mode : undefined, model: model ?? undefined, workspace: workspace ?? undefined, unattended: body.unattended ? true : undefined });
  } catch (e) {
    body.onRollback?.(id);
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    return { error: (e as Error).message, status: 409 };
  }
  broadcast("sessions", { ids: [id] });
  return { id };
}

api.post("/sessions/new", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as NewSession;
  // A service's sessions have nobody watching: unattended, like the task queue's.
  // A service's requests run in its app's store (the design notes), so
  // the row and everything after it live there, never in the owner's archive.
  const service = c.get("service");
  const app = currentApp();
  const r = startNewSession({ machine: body.machine, text: body.text, name: body.name, mode: body.mode, model: body.model, workspace: app ? undefined : body.workspace, attachments: body.attachments, tags: body.tags, unattended: !!service || !!app });
  if (app && !("error" in r)) console.log(`[app] ${app} started session ${r.id}${service ? "" : ` (by ${c.get("user")?.username})`}`);
  return "error" in r ? c.json({ error: r.error }, r.status) : c.json(r);
});

interface Attachment {
  name: string;
  mime: string;
  data: string; // base64
}
const ATTACH_MAX = 20 * 1024 * 1024;

function cleanAttachments(raw: unknown): Attachment[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: Attachment[] = [];
  let total = 0;
  for (const a of raw as Record<string, unknown>[]) {
    const data = typeof a?.data === "string" ? a.data : "";
    if (!data) continue;
    total += Math.floor((data.length * 3) / 4);
    if (total > ATTACH_MAX) return { error: "attachments exceed 20 MB" };
    out.push({ name: String(a.name ?? "file").slice(0, 200), mime: String(a.mime ?? "application/octet-stream").slice(0, 100), data });
  }
  return out;
}

api.post("/sessions/:id/send", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { text?: string; attachments?: unknown };
  const msg = String(body.text ?? "").trim();
  const attachments = cleanAttachments(body.attachments);
  if ("error" in attachments) return c.json({ error: attachments.error }, 413);
  if (!msg && !attachments.length) return c.json({ error: "empty message" }, 400);
  const r = await sendToSession(id, msg, attachments.length ? attachments : undefined);
  return "error" in r ? c.json({ error: r.error }, r.status) : c.json(r);
});

/**
 * Send a user turn to a session wherever it can run (resume, continue on
 * another machine, materialize). The composer's path, and the hub's own
 * messages (deploy results, the design notes).
 */
export async function sendToSession(id: string, msg: string, att?: ReturnType<typeof cleanAttachments> & unknown[]): Promise<{ ok: true; machine: string; materialized: boolean } | { error: string; status: 404 | 409 | 400 }> {
  const pr = db.prepare(`SELECT pruned_at FROM sessions WHERE id = ?`).get(id) as { pruned_at: number | null } | null;
  if (pr?.pruned_at) return { error: "this transcript was pruned after a year; start a new session (its summary stays here)", status: 409 };
  const pick = hostMachineFor(id);
  if ("error" in pick) return { error: pick.error, status: pick.status as 404 | 409 | 400 };
  const wsRow = db.prepare(`SELECT workspace FROM sessions WHERE id = ?`).get(id) as { workspace: string | null } | null;
  let workspace = parseWorkspace(wsRow?.workspace);
  if (workspace && workspace.machine !== pick.machine) {
    // Moving machines: push the workspace's branch and dirty files from where it
    // was (if that machine is online), so the target can `ws open` it from origin.
    if (connectedMachines().includes(workspace.machine) && machineHasWs(workspace.machine)) {
      await wsx(workspace.machine, ["save", "--ws", workspace.id, "--quiet"], 120_000).catch(() => null);
    }
    workspace = { ...workspace, machine: pick.machine };
    db.prepare(`UPDATE sessions SET workspace = ? WHERE id = ?`).run(JSON.stringify(workspace), id);
  }
  try {
    const model = modelPref(id);
    const ws = workspace ?? undefined;
    if (pick.materialize) {
      sendToMachine(pick.machine, { t: "materialize", sessionId: id, source: pick.materialize.source, files: pick.materialize.files, text: msg, model, attachments: att, workspace: ws });
      db.prepare(`UPDATE sessions SET continued_from = COALESCE(continued_from, ?) WHERE id = ?`).run(pick.materialize.source, id);
    } else {
      sendToMachine(pick.machine, { t: "send", sessionId: id, text: msg, model, attachments: att, workspace: ws });
    }
  } catch (e) {
    return { error: (e as Error).message, status: 409 };
  }
  // Sending to an archived session is "continue": it becomes active again, on
  // the machine that now runs it.
  db.prepare(`UPDATE sessions SET status = 'active', last_at = ?, machine = ? WHERE id = ?`).run(nowMs(), pick.machine, id);
  broadcast("session", { id });
  return { ok: true, machine: pick.machine, materialized: !!pick.materialize };
}

// ── workspaces (WORKSPACES-PLAN M8) ───────────────────────────────────────
// What `ws ls --json` reports on a machine, plus the actions the nav offers.
// Remove is refused by ws itself when work is unlanded and unsaved; the UI shows
// that refusal verbatim.
api.get("/machines/:m/workspaces", async (c) => {
  const m = c.req.param("m");
  if (!connectedMachines().includes(m)) return c.json({ workspaces: [], offline: true });
  if (!machineHasWs(m)) return c.json({ workspaces: [], unsupported: true });
  try {
    const r = await wsx(m, ["ls", "--json"], 30_000);
    return c.json({ workspaces: r.code === 0 ? JSON.parse(r.stdout || "[]") : [], error: r.code === 0 ? undefined : r.stderr.trim() });
  } catch (e) {
    return c.json({ workspaces: [], error: (e as Error).message }, 502);
  }
});

// Claude Code login on a machine: check | probe | login | code | cancel.
// The answer arrives as a "machines" broadcast carrying the new state.
api.post("/machines/:m/claude-auth/:action", async (c) => {
  const { m, action } = c.req.param();
  if (!connectedMachines().includes(m) || !machineCaps(m).includes("cauth")) return c.json({ error: `${m} is offline or its agent is too old to sign in from here` }, 409);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    claudeAuthCommand(m, action, typeof body.code === "string" ? body.code : undefined);
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// Codex login on a machine: check | login | cancel (device code; agent/codex-auth.mjs).
api.post("/machines/:m/codex-auth/:action", async (c) => {
  const { m, action } = c.req.param();
  if (!connectedMachines().includes(m) || !machineCaps(m).includes("xauth")) return c.json({ error: `${m} is offline or its agent is too old to sign in to Codex from here` }, 409);
  try {
    codexAuthCommand(m, action);
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

const WS_ACTIONS: Record<string, (id: string, body: Record<string, unknown>) => string[]> = {
  land: (id) => ["land", "--ws", id],
  save: (id) => ["save", "--ws", id],
  rm: (id, b) => ["rm", id, ...(b.savedOk ? ["--saved-ok"] : []), ...(b.force ? ["--force"] : [])],
  title: (id, b) => ["title", id, String(b.title ?? "").trim().slice(0, 120) || id],
  add: (id, b) => ["add", String(b.repo ?? ""), "--ws", id],
};

api.post("/machines/:m/workspaces/:id/:action", async (c) => {
  const { m, id, action } = c.req.param();
  if (!WS_ID_RE.test(id)) return c.json({ error: "bad workspace id" }, 400);
  const build = WS_ACTIONS[action];
  if (!build) return c.json({ error: `unknown action ${action}` }, 400);
  if (!connectedMachines().includes(m) || !machineHasWs(m)) return c.json({ error: `${m} is offline or has no ws support` }, 409);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  if (action === "add" && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(String(body.repo ?? ""))) return c.json({ error: "bad repo" }, 400);
  try {
    const r = await wsx(m, build(id, body));
    if (r.code === 0 && action === "title") {
      // Keep the sessions' copy of the title in step.
      for (const row of db.prepare(`SELECT id, workspace FROM sessions WHERE workspace LIKE ?`).all(`%"id":"${id}"%`) as { id: string; workspace: string }[]) {
        const w = parseWorkspace(row.workspace);
        if (w) db.prepare(`UPDATE sessions SET workspace = ? WHERE id = ?`).run(JSON.stringify({ ...w, title: String(body.title ?? w.title) }), row.id);
        broadcast("session", { id: row.id });
      }
    }
    return c.json({ ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr }, r.code === 0 ? 200 : 409);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

/**
 * Fork: a new session that starts from `id`'s transcript and runs here. The
 * way to continue a session that is open in a terminal (or to branch any
 * session) without two writers on one transcript.
 */
api.post("/sessions/:id/fork", async (c) => {
  const id = c.req.param("id");
  const { text, machine: wanted } = (await c.req.json().catch(() => ({}))) as { text?: string; machine?: string };
  const msg = String(text ?? "").trim();
  if (!msg) return c.json({ error: "empty message" }, 400);
  const row = db.prepare(`SELECT ${SESSION_COLS} FROM sessions s WHERE s.id = ?`).get(id) as SessionRow | null;
  if (!row) return c.json({ error: "not found" }, 404);
  const machines = json<string[]>(row.machines, []);
  const online = connectedMachines();
  const ordered = [row.machine, ...machines.filter((m) => m !== row.machine)];
  let target = wanted && online.includes(wanted) && machineHosts(wanted) ? wanted : (ordered.find((m) => online.includes(m) && machineHosts(m)) ?? online.find((m) => machineHosts(m)));
  if (!target) return c.json({ error: "no online machine can run sessions" }, 409);
  const forkId = randomUUID();
  const name = `${displayName(row)} (fork)`;
  db.prepare(
    `INSERT INTO sessions (id, machine, machines, name, set_fields, status, created_at, last_at, started_at, forked_from, repos, effort, tasks, tags)
     VALUES (?, ?, json_array(?), ?, '["name"]', 'active', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(forkId, target, target, name, nowMs(), nowMs(), nowMs(), id, row.repos, (row.effort as string | null) ?? null, row.tasks, row.tags);
  try {
    if (machines.includes(target)) {
      sendToMachine(target, { t: "start", sessionId: forkId, fork: true, resumeFrom: id, text: msg });
    } else {
      const files = db.prepare(`SELECT machine, path, bytes FROM files WHERE session_id = ? ORDER BY bytes DESC`).all(id) as { machine: string; path: string; bytes: number }[];
      if (!files.length) throw new Error("the hub holds no transcript for this session");
      const source = files[0].machine;
      sendToMachine(target, { t: "materialize", sessionId: id, source, files: files.filter((f) => f.machine === source).map((f) => ({ path: f.path, bytes: f.bytes })), fork: true, forkId, text: msg });
    }
  } catch (e) {
    db.prepare(`DELETE FROM sessions WHERE id = ?`).run(forkId);
    return c.json({ error: (e as Error).message }, 409);
  }
  broadcast("sessions", { ids: [forkId, id] });
  return c.json({ id: forkId, machine: target });
});

function hostedAction(action: "interrupt" | "stop") {
  return (c: { req: { param: (k: string) => string }; json: (b: unknown, s?: number) => Response }) => {
    const id = c.req.param("id");
    const h = getHosted(id);
    if (!h) return c.json({ error: "not hosted right now" }, 409);
    try {
      sendToMachine(h.machine, { t: action, sessionId: id });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 409);
    }
    return c.json({ ok: true });
  };
}
api.post("/sessions/:id/interrupt", hostedAction("interrupt"));
api.post("/sessions/:id/stop", hostedAction("stop"));

api.post("/sessions/:id/mode", async (c) => {
  const id = c.req.param("id");
  const { mode } = (await c.req.json().catch(() => ({}))) as { mode?: string };
  if (!mode || !MODES.has(mode)) return c.json({ error: "bad mode" }, 400);
  const h = getHosted(id);
  if (!h) return c.json({ error: "not hosted right now" }, 409);
  sendToMachine(h.machine, { t: "mode", sessionId: id, mode });
  return c.json({ ok: true });
});

api.post("/sessions/:id/model", async (c) => {
  const id = c.req.param("id");
  const { model } = (await c.req.json().catch(() => ({}))) as { model?: string };
  const m = String(model ?? "").trim();
  // Remembered for the next (re)start; applied live when hosted.
  db.prepare(`UPDATE sessions SET model_pref = ? WHERE id = ?`).run(m || null, id);
  const h = getHosted(id);
  if (h) sendToMachine(h.machine, { t: "model", sessionId: id, model: m });
  broadcast("session", { id });
  return c.json({ ok: true, live: !!h });
});

// ── artifacts (phase 4) ───────────────────────────────────────────────────
const ART_COLS = `id, session_id, uuid, ts, kind, path, title, mime, size, version, meta, machine, line_no`;

api.get("/sessions/:id/artifacts", (c) => {
  const rows = db.prepare(`SELECT ${ART_COLS} FROM artifacts WHERE session_id = ? ORDER BY id`).all(c.req.param("id")) as Record<string, unknown>[];
  return c.json({ artifacts: rows.map((r) => ({ ...r, meta: json(r.meta as string, {}) })) });
});

api.get("/artifacts", (c) => {
  const kind = c.req.query("kind");
  const q = c.req.query("q")?.trim();
  const limit = Math.min(Number(c.req.query("limit") ?? 120), 500);
  const where: string[] = ["a.kind != 'edit'"];
  const args: (string | number)[] = [];
  if (kind) {
    where.push("a.kind = ?");
    args.push(kind);
  }
  if (q) {
    where.push("(a.path LIKE ? OR a.title LIKE ?)");
    args.push(`%${q}%`, `%${q}%`);
  }
  const rows = db
    .prepare(
      `SELECT a.id, a.session_id, a.ts, a.kind, a.path, a.title, a.mime, a.size, a.version, a.machine,
              COALESCE(s.name, s.ai_title, substr(s.first_prompt, 1, 60)) AS session_name, s.repos
       FROM artifacts a JOIN sessions s ON s.id = a.session_id
       WHERE ${where.join(" AND ")} ORDER BY a.ts DESC LIMIT ?`,
    )
    .all(...args, limit) as Record<string, unknown>[];
  const kinds = db.prepare(`SELECT kind, COUNT(*) n FROM artifacts WHERE kind != 'edit' GROUP BY kind ORDER BY n DESC`).all();
  return c.json({ artifacts: rows.map((r) => ({ ...r, repos: json(r.repos as string, []) })), kinds });
});

/** An inline image artifact (a pasted image, a screenshot) as bytes, for <img src>. */
api.get("/artifacts/:aid/image", (c) => {
  const a = db.prepare(`SELECT mime, content FROM artifacts WHERE id = ? AND kind = 'image'`).get(Number(c.req.param("aid"))) as { mime: string | null; content: string | null } | null;
  if (!a?.content) return c.text("not found", 404);
  return new Response(new Uint8Array(Buffer.from(a.content, "base64")), { headers: { "content-type": a.mime || "image/png", "cache-control": "private, max-age=86400, immutable" } });
});

api.get("/artifacts/:aid", (c) => {
  const a = db.prepare(`SELECT ${ART_COLS}, content FROM artifacts WHERE id = ?`).get(Number(c.req.param("aid"))) as Record<string, unknown> | null;
  if (!a) return c.json({ error: "not found" }, 404);
  // Previous version of the same path in this session, for the diff view.
  const prev = a.path
    ? (db.prepare(`SELECT id, content, version FROM artifacts WHERE session_id = ? AND path = ? AND kind = ? AND id < ? ORDER BY id DESC LIMIT 1`).get(String(a.session_id), String(a.path), String(a.kind), Number(a.id)) as { id: number; content: string | null; version: number } | null)
    : null;
  return c.json({ artifact: { ...a, meta: json(a.meta as string, {}) }, prev });
});

/**
 * A file on a machine, by path, through its agent (cached 10 min by content
 * hash). Any path under the home directory that the agent will read (it
 * refuses credential files): a link in one session may point at a file
 * another session wrote, and the owner is the only user. The session only picks
 * which machine to ask first.
 */
api.get("/sessions/:id/file", async (c) => {
  const id = c.req.param("id");
  const path = c.req.query("path") ?? "";
  if (!path.startsWith("/")) return c.text("bad path", 400);
  const row = db.prepare(`SELECT machine, machines FROM sessions WHERE id = ?`).get(id) as { machine: string; machines: string } | null;
  const online = connectedMachines();
  const ordered = row ? [row.machine, ...json<string[]>(row.machines, []).filter((m) => m !== row.machine)].filter((m) => online.includes(m)) : [];
  const wanted = c.req.query("machine");
  const machine = wanted && online.includes(wanted) ? wanted : (ordered[0] ?? online[0]);
  const mime = MIME[ext(path)] ?? "application/octet-stream";
  const cached = cachedBlob(path, machine ?? null, c.req.query("fresh") ? 0 : 10 * 60_000);
  if (cached) return new Response(new Uint8Array(readBlob(cached.sha)), { headers: { "content-type": cached.mime || mime, "cache-control": "private, max-age=60", "x-blob": cached.sha } });
  if (!machine) {
    const stale = cachedBlob(path, null, Number.MAX_SAFE_INTEGER);
    if (stale) return new Response(new Uint8Array(readBlob(stale.sha)), { headers: { "content-type": stale.mime || mime, "x-blob": stale.sha, "x-stale": "1" } });
    return c.text("no machine is online to read the file", 409);
  }
  try {
    const { sha, data } = await fetchFile(machine, path);
    return new Response(new Uint8Array(data), { headers: { "content-type": mime, "cache-control": "private, max-age=60", "x-blob": sha } });
  } catch (e) {
    return c.text((e as Error).message, 502);
  }
});

api.post("/sessions/:id/permission", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { reqId?: string; behavior?: "allow" | "deny"; updatedInput?: Record<string, unknown>; message?: string; always?: boolean };
  const h = getHosted(id);
  if (!h) return c.json({ error: "not hosted right now" }, 409);
  if (!h.pending || h.pending.reqId !== body.reqId) return c.json({ error: "no such pending request" }, 409);
  const result =
    body.behavior === "allow"
      ? {
          behavior: "allow",
          // The SDK validates updatedInput against the tool's schema, so an
          // answer (e.g. AskUserQuestion's `answers`) is merged into the
          // original input rather than replacing it.
          updatedInput: { ...h.pending.input, ...(body.updatedInput ?? {}) },
          ...(body.always && Array.isArray(h.pending.ctx.suggestions) && (h.pending.ctx.suggestions as unknown[]).length ? { updatedPermissions: h.pending.ctx.suggestions } : {}),
        }
      : { behavior: "deny", message: String(body.message ?? "Denied by the user") };
  sendToMachine(h.machine, { t: "perm_answer", sessionId: id, reqId: body.reqId, result });
  return c.json({ ok: true });
});

// ── commit log (phase 5) ──────────────────────────────────────────────────
const COMMIT_COLS = `c.repo, c.sha, c.short, c.parents, c.author, c.date, c.subject, c.body, c.claude, c.tasks, c.files, c.additions, c.deletions`;

function shapeCommit(r: Record<string, unknown>) {
  const sessions = db
    .prepare(
      `SELECT sc.session_id, COALESCE(s.name, s.ai_title, substr(s.first_prompt, 1, 60)) AS name FROM session_commits sc LEFT JOIN sessions s ON s.id = sc.session_id WHERE sc.repo = ? AND sc.sha = ?`,
    )
    .all(String(r.repo), String(r.sha)) as { session_id: string; name: string | null }[];
  return { ...r, tasks: json<string[]>(r.tasks as string, []), refs: refsFor(String(r.repo), String(r.sha)), sessions, deploy: commitDeploy(String(r.repo), String(r.sha)) };
}

// ── retention (phase 9) ───────────────────────────────────────────────────
/** What the nightly job would prune now, and which machine would summarize. */
api.get("/retention", (c) => c.json({ retentionDays: config.retentionDays, summarizer: summarizer(), due: dueForPruning(50).map((r) => ({ id: r.id, name: r.name ?? r.ai_title, last_at: r.last_at })) }));
api.post("/retention/run", async (c) => c.json(await runRetention()));
/** One Haiku summary of a session, without pruning: proves the path, previews the text. */
api.post("/sessions/:id/summarize", async (c) => {
  const machine = summarizer();
  if (!machine) return c.json({ error: "no agent online can summarize" }, 409);
  const { transcriptText } = await import("./retention");
  try {
    return c.json({ machine, summary: await summarizeViaAgent(machine, transcriptText(c.req.param("id"))) });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

// ── Sapling ISL + file explorer (phase 8) ─────────────────────────────────
/** Start or reuse ISL on a machine for a repo; returns the vhost URL with a fresh grant. */
api.get("/isl/open", async (c) => {
  const machine = c.req.query("machine") ?? "";
  const cwd = c.req.query("cwd") || null;
  if (!connectedMachines().includes(machine)) return c.json({ error: `${machine} is offline` }, 409);
  if (!machineCaps(machine).includes("isl")) return c.json({ error: `${machine}'s agent predates ISL (needs agent 0.4); roll it with the agent playbook` }, 409);
  try {
    const info = await ensureIsl(machine, cwd);
    const u = new URL(`https://${config.islHost}/`);
    u.searchParams.set("token", info.token);
    if (cwd) u.searchParams.set("cwd", cwd);
    u.searchParams.set("grant", newGrant(machine));
    return c.json({ url: u.toString(), machine, cwd, reused: info.reused });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

/** One directory of a machine's home, for the explorer. */
api.get("/fs", async (c) => {
  const machine = c.req.query("machine") ?? "";
  const path = c.req.query("path") ?? "~";
  if (!connectedMachines().includes(machine)) return c.json({ error: `${machine} is offline` }, 409);
  if (!machineCaps(machine).includes("fs")) return c.json({ error: `${machine}'s agent predates the explorer (needs agent 0.4)` }, 409);
  try {
    return c.json(await listDir(machine, path));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

api.get("/git/repos", (c) => {
  const counts = db.prepare(`SELECT repo, COUNT(*) n, MAX(date) last_at, SUM(claude) claude FROM commits GROUP BY repo`).all() as { repo: string; n: number; last_at: number; claude: number }[];
  const list = gitRepos().map((r) => ({ name: r.name, ...(counts.find((x) => x.repo === r.name) ?? { n: 0, last_at: null, claude: 0 }) }));
  return c.json({ repos: list.sort((a, b) => (b.last_at ?? 0) - (a.last_at ?? 0)) });
});

api.get("/git/log", (c) => {
  const repo = c.req.query("repo");
  const q = c.req.query("q")?.trim();
  const claude = c.req.query("claude");
  const task = c.req.query("task");
  const limit = Math.min(Number(c.req.query("limit") ?? 100), 500);
  const before = Number(c.req.query("before") ?? 0);
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (repo) {
    where.push("c.repo = ?");
    args.push(repo);
  }
  if (q) {
    where.push("(c.subject LIKE ? OR c.body LIKE ? OR c.short LIKE ? OR c.author LIKE ?)");
    args.push(`%${q}%`, `%${q}%`, `${q}%`, `%${q}%`);
  }
  if (claude === "1") where.push("c.claude = 1");
  if (claude === "0") where.push("c.claude = 0");
  if (task) {
    where.push("EXISTS (SELECT 1 FROM json_each(c.tasks) WHERE value = ?)");
    args.push(task.startsWith("#") ? task : "#" + task);
  }
  if (before) {
    where.push("c.date < ?");
    args.push(before);
  }
  const rows = db.prepare(`SELECT ${COMMIT_COLS} FROM commits c ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY c.date DESC LIMIT ?`).all(...args, limit) as Record<string, unknown>[];
  return c.json({ commits: rows.map(shapeCommit) });
});

/**
 * The smartlog's data for one repo: the newest commits with parents and
 * refs (the client lays out the lanes) and every branch/tag head.
 */
api.get("/git/graph", (c) => {
  const repo = c.req.query("repo") ?? "";
  if (!repo) return c.json({ error: "repo required" }, 400);
  const limit = Math.min(Number(c.req.query("limit") ?? 300), 2000);
  const rows = db.prepare(`SELECT ${COMMIT_COLS} FROM commits c WHERE c.repo = ? ORDER BY c.date DESC LIMIT ?`).all(repo, limit) as Record<string, unknown>[];
  return c.json({ commits: rows.map(shapeCommit), heads: headsFor(repo) });
});

api.get("/git/commit", async (c) => {
  const repo = c.req.query("repo") ?? "";
  const sha = c.req.query("sha") ?? "";
  const row = db.prepare(`SELECT ${COMMIT_COLS} FROM commits c WHERE c.repo = ? AND (c.sha = ? OR c.short = ?)`).get(repo, sha, sha) as Record<string, unknown> | null;
  if (!row) return c.json({ error: "not found" }, 404);
  const detail = await commitDetail(repo, String(row.sha));
  return c.json({ commit: shapeCommit(row), files: detail?.files ?? [], truncated: detail?.truncated ?? false });
});

api.get("/git/file", async (c) => {
  const text = await fileAt(c.req.query("repo") ?? "", c.req.query("sha") ?? "", c.req.query("path") ?? "");
  if (text == null) return c.text("not found", 404);
  return c.text(text);
});

api.get("/sessions/:id/commits", (c) => {
  const rows = db.prepare(`SELECT ${COMMIT_COLS} FROM session_commits sc JOIN commits c ON c.repo = sc.repo AND c.sha = sc.sha WHERE sc.session_id = ? ORDER BY c.date DESC`).all(c.req.param("id")) as Record<string, unknown>[];
  return c.json({ commits: rows.map(shapeCommit) });
});

api.post("/git/refresh", async (c) => {
  await refreshAll(false);
  return c.json({ ok: true });
});

// ── usage (phase 6) ───────────────────────────────────────────────────────
// Opening the page asks the agents for fresh subscription limits (at most once
// a minute each); they arrive over the UI socket as a "usage" event.
function askForLimits() {
  for (const m of connectedMachines()) sendToMachine(m, { t: "usage.refresh" });
}
api.get("/usage", (c) => {
  const days = Math.max(0, Math.min(Number(c.req.query("days") ?? 30), 3650));
  askForLimits();
  return c.json(usage(days));
});
api.get("/usage/limits", (c) => c.json({ limits: limits() }));

api.get("/stats", (c) => {
  const byMachine = db.prepare(`SELECT machine, COUNT(*) n, SUM(turns) turns, SUM(input_tokens) i, SUM(output_tokens) o FROM sessions GROUP BY machine`).all();
  const files = db.prepare(`SELECT machine, COUNT(*) n, SUM(bytes) bytes FROM files GROUP BY machine`).all();
  return c.json({ byMachine, files });
});
