// /api/tasks (the design notes): the cached Vikunja tasks with their
// sessions' live state. Read-only in K1; spawn, comment and close come later.
import { Hono, type Context } from "hono";
import { commitDeploy } from "./deploys";
import { db, json, nowMs } from "./db";
import config from "./config";
import { getHosted } from "./hosted";
import { runningMap } from "./api";
import { tasksEnabled, reconcile, webhookStats, normIdent, link, unlink, taskIdOf, commentTask, closeTask, moveToBucket, createTask, labelForEffort, type Role } from "./tasks";
import { refreshSession } from "./transcript";
import { broadcast } from "./agents";
import { spawnForTask, buildBrief, type SpawnBody } from "./taskSpawn";
import { startQueue, cancelQueue, getQueue } from "./taskQueue";
import type { User } from "./auth";

type Env = { Variables: { user: User } };
export const tasksApi = new Hono<Env>();

interface TaskRow {
  id: number; ident: string; title: string; description: string; status: string; done: number; done_at: number | null;
  labels: string; effort: string | null; area: string | null; blocked_by: string; assignees: string;
  priority: number | null; due_at: number | null; created_at: number | null; updated_at: number | null;
}

export type SessionState = "waiting" | "running" | "terminal" | "idle" | "archived";
const RANK: Record<SessionState, number> = { waiting: 5, running: 4, terminal: 3, idle: 2, archived: 1 };
const ORPHAN_MS = 24 * 3600_000;

interface LinkedSession {
  id: string; name: string; machine: string | null; role: Role; state: SessionState;
  last_at: number | null; archived_at: number | null; summary: string | null;
}

function sessionState(id: string, status: string, running: Map<string, { machine: string; status: string }>): { state: SessionState; machine: string | null } {
  const h = getHosted(id);
  if (h && h.state !== "stopped" && h.state !== "error") {
    if (h.pending) return { state: "waiting", machine: h.machine };
    if (h.state === "running" || h.state === "starting" || h.state === "stopping") return { state: "running", machine: h.machine };
  }
  const run = running.get(id);
  if (run) return { state: "terminal", machine: run.machine };
  return { state: status === "archived" ? "archived" : "idle", machine: null };
}

const linkedStmt = db.prepare(`
  SELECT ts.ident, ts.role, s.id, COALESCE(s.name, s.ai_title, substr(s.first_prompt, 1, 80), substr(s.id, 1, 8)) AS name,
         s.machine, s.status, s.last_at, s.archived_at, s.summary
  FROM task_sessions ts JOIN sessions s ON s.id = ts.session_id
  WHERE ts.removed = 0 AND (? IS NULL OR ts.ident = ?)
  ORDER BY s.last_at DESC
`);

function linkedSessions(ident: string | null) {
  const running = runningMap();
  const by = new Map<string, LinkedSession[]>();
  for (const r of linkedStmt.all(ident, ident) as (Omit<LinkedSession, "state"> & { ident: string; status: string })[]) {
    const st = sessionState(r.id, r.status, running);
    const s: LinkedSession = { id: r.id, name: r.name, machine: st.machine ?? r.machine, role: r.role, state: st.state, last_at: r.last_at, archived_at: r.archived_at, summary: r.summary };
    by.set(r.ident, [...(by.get(r.ident) ?? []), s]);
  }
  return by;
}

function best(list: LinkedSession[] | undefined): LinkedSession | null {
  if (!list?.length) return null;
  return [...list].sort((a, b) => RANK[b.state] - RANK[a.state] || (b.last_at ?? 0) - (a.last_at ?? 0))[0];
}

const commitCountStmt = db.prepare(`SELECT COUNT(*) n FROM commits c WHERE EXISTS (SELECT 1 FROM json_each(c.tasks) WHERE value = ?)`);

function shapeTask(t: TaskRow, sessions: LinkedSession[] | undefined) {
  const labels = json<string[]>(t.labels, []);
  const blocked = json<string[]>(t.blocked_by, []);
  const plain = labels.map((l) => l.replace(/^veans:/, ""));
  const parked = plain.includes("parked");
  const needsHuman = plain.includes(config.vikunja.needsLabel);
  const b = best(sessions);
  const liveSession = (sessions ?? []).some((s) => s.state !== "archived");
  return {
    id: t.id, ident: t.ident, title: t.title, status: t.status, done: !!t.done, done_at: t.done_at,
    labels, effort: t.effort, area: t.area, blocked_by: blocked, assignees: json<string[]>(t.assignees, []),
    priority: t.priority, due_at: t.due_at, created_at: t.created_at, updated_at: t.updated_at,
    parked, needs_human: needsHuman,
    ready: t.status === "todo" && !t.done && !blocked.length && !parked && !needsHuman,
    orphan: t.status === "in-progress" && !liveSession && nowMs() - (t.updated_at ?? 0) > ORPHAN_MS,
    sessions: sessions?.length ?? 0,
    best: b ? { id: b.id, name: b.name, machine: b.machine, state: b.state, last_at: b.last_at } : null,
    url: `${config.vikunja.frontendUrl}/tasks/${t.id}`,
  };
}

const STATUS_ORDER: Record<string, number> = { "in-progress": 0, "in-review": 1, todo: 2, completed: 3, scrapped: 4 };

tasksApi.get("/", (c) => {
  if (!tasksEnabled() && !(db.prepare(`SELECT COUNT(*) n FROM tasks`).get() as { n: number }).n) return c.json({ enabled: false, tasks: [] });
  const q = (c.req.query("q") ?? "").trim().toLowerCase();
  const effort = c.req.query("effort");
  const filter = c.req.query("filter") ?? "open"; // open | ready | in-progress | needs-human | done | all
  const parked = c.req.query("parked") === "1";
  const rows = db.prepare(`SELECT * FROM tasks ORDER BY updated_at DESC`).all() as TaskRow[];
  const links = linkedSessions(null);
  let out = rows.map((t) => shapeTask(t, links.get(t.ident)));
  out = out.filter((t) => {
    const open = t.status !== "completed" && t.status !== "scrapped";
    if (filter === "open" && !open) return false;
    if (filter === "ready" && !t.ready) return false;
    if (filter === "in-progress" && t.status !== "in-progress") return false;
    if (filter === "needs-human" && !(open && t.needs_human)) return false;
    if (filter === "done" && open) return false;
    if (!parked && t.parked && filter !== "done" && filter !== "all") return false;
    if (effort && (t.effort ?? t.area ?? "") !== effort) return false;
    if (q && !(`${t.ident} ${t.title} ${t.labels.join(" ")}`.toLowerCase().includes(q))) return false;
    return true;
  });
  out.sort((a, b) => {
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    return (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || (b.priority ?? 0) - (a.priority ?? 0) || (b.updated_at ?? 0) - (a.updated_at ?? 0);
  });
  const groups = new Map<string, number>();
  for (const t of rows) {
    const g = t.effort ?? t.area ?? "Other";
    if (t.status !== "completed" && t.status !== "scrapped") groups.set(g, (groups.get(g) ?? 0) + 1);
  }
  return c.json({
    enabled: tasksEnabled(),
    ...webhookStats(),
    tasks: out.slice(0, 500),
    efforts: [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([name, open]) => ({ name, open })),
  });
});

tasksApi.post("/refresh", async (c) => {
  if (!tasksEnabled()) return c.json({ error: "tasks integration is off (no AIHOME_VIKUNJA_TOKEN)" }, 409);
  return c.json({ changed: await reconcile() });
});

// ── K4: the unattended queue (the design notes) ────────────────────────────
tasksApi.get("/queue", (c) => c.json({ queue: getQueue() }));
tasksApi.post("/queue", async (c) => {
  const r = startQueue((await c.req.json().catch(() => ({}))) as Record<string, never>);
  return "error" in r ? c.json(r, 409) : c.json({ queue: r });
});
tasksApi.delete("/queue", (c) => c.json({ queue: cancelQueue() }));

/** Tasks linked to one session, for the header chip. */
tasksApi.get("/by-session/:sid", (c) => {
  const rows = db.prepare(`
    SELECT ts.ident, ts.role, t.id, t.title, t.status, t.done, t.labels FROM task_sessions ts LEFT JOIN tasks t ON t.ident = ts.ident
    WHERE ts.session_id = ? AND ts.removed = 0`).all(c.req.param("sid")) as { ident: string; role: Role; id: number | null; title: string | null; status: string | null; done: number | null; labels: string | null }[];
  return c.json({ tasks: rows.map((r) => ({ ident: r.ident, role: r.role, id: r.id, title: r.title, status: r.status, done: !!r.done, labels: json<string[]>(r.labels, []) })) });
});

tasksApi.get("/:ident", async (c) => {
  const ident = normIdent(c.req.param("ident"));
  if (!ident) return c.json({ error: "bad task id" }, 400);
  const t = db.prepare(`SELECT * FROM tasks WHERE ident = ?`).get(ident) as TaskRow | null;
  if (!t) return c.json({ error: `${ident} is not in the cache` }, 404);
  const sessions = linkedSessions(ident).get(ident) ?? [];
  const commits = db.prepare(`
    SELECT c.repo, c.sha, c.short, c.subject, c.date, c.claude,
      (SELECT json_group_array(sc.session_id) FROM session_commits sc WHERE sc.repo = c.repo AND sc.sha = c.sha) AS sessions
    FROM commits c WHERE EXISTS (SELECT 1 FROM json_each(c.tasks) WHERE value = ?) ORDER BY c.date DESC LIMIT 50`).all(ident) as Record<string, unknown>[];
  const ids = sessions.map((s) => s.id);
  const artifacts = ids.length
    ? (db.prepare(`SELECT COUNT(*) n FROM artifacts WHERE session_id IN (${ids.map(() => "?").join(",")})`).get(...ids) as { n: number }).n
    : 0;
  let comments: { id: number; author: string; html: string; created: number | null }[] = [];
  let commentsError: string | null = null;
  if (tasksEnabled()) {
    try {
      const res = await fetch(`${config.vikunja.url}/api/v2/tasks/${t.id}/comments?per_page=50`, {
        headers: { Authorization: `Bearer ${config.vikunja.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = (await res.json()) as { items: { id: number; comment: string; author?: { username?: string; name?: string }; created: string }[] | null };
      comments = (d.items ?? []).map((x) => ({ id: x.id, author: x.author?.name || x.author?.username || "?", html: x.comment, created: Date.parse(x.created) || null }));
    } catch (e) {
      commentsError = (e as Error).message;
    }
  }
  return c.json({
    task: { ...shapeTask(t, sessions), description: t.description, commits: (commitCountStmt.get(ident) as { n: number }).n },
    sessions,
    commits: commits.map((r) => ({ ...r, claude: !!r.claude, sessions: json<string[]>(r.sessions as string, []), deploy: commitDeploy(String(r.repo), String(r.sha)) })),
    artifacts,
    comments,
    comments_error: commentsError,
  });
});

/** Resolve: start a session briefed on this task (the design notes). */
tasksApi.post("/:ident/spawn", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as SpawnBody;
  const r = await spawnForTask(c.req.param("ident"), body);
  if ("error" in r) return c.json(r, r.status as 400 | 404 | 409);
  return c.json(r);
});

/** The brief Resolve would send, for the sheet's preview. */
tasksApi.get("/:ident/brief", async (c) => {
  const ident = normIdent(c.req.param("ident"));
  const t = ident ? db.prepare(`SELECT * FROM tasks WHERE ident = ?`).get(ident) : null;
  if (!t) return c.json({ error: "not in the cache" }, 404);
  return c.json({ brief: await buildBrief(t as Parameters<typeof buildBrief>[0], c.req.query("note") ?? "") });
});

// ── K3: links and writes (the design notes and 8) ───────────────────────
type Ctx = Context<Env>;
async function withTask(c: Ctx, fn: (id: number, ident: string, body: Record<string, unknown>) => Promise<unknown>) {
  if (!tasksEnabled()) return c.json({ error: "tasks integration is off (no AIHOME_VIKUNJA_TOKEN)" }, 409);
  const ident = normIdent(c.req.param("ident") ?? "");
  const id = ident ? taskIdOf(ident) : null;
  if (!ident || !id) return c.json({ error: "task not in the cache" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    return c.json((await fn(id, ident, body)) ?? { ok: true });
  } catch (e) {
    return c.json({ error: (e as Error).message }, e instanceof BadInput ? 400 : 502);
  }
}
class BadInput extends Error {}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** the owner's plain text from the UI as Vikunja HTML: paragraphs, nothing else. */
function textToHtml(s: string): string {
  return s
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** Relink a session's denormalised tasks after a manual link change. */
function resyncSession(sessionId: string) {
  const s = db.prepare(`SELECT set_fields, tasks FROM sessions WHERE id = ?`).get(sessionId) as { set_fields: string; tasks: string } | null;
  if (!s) return;
  if (json<string[]>(s.set_fields, []).includes("tasks")) {
    const live = (db.prepare(`SELECT ident FROM task_sessions WHERE session_id = ? AND removed = 0`).all(sessionId) as { ident: string }[]).map((r) => r.ident);
    db.prepare(`UPDATE sessions SET tasks = ? WHERE id = ?`).run(JSON.stringify(live), sessionId);
  } else refreshSession(sessionId);
  broadcast("session", { id: sessionId });
  broadcast("sessions", { ids: [sessionId] });
}

tasksApi.post("/:ident/links", async (c) => {
  const ident = normIdent(c.req.param("ident"));
  const { sessionId } = (await c.req.json().catch(() => ({}))) as { sessionId?: string };
  if (!ident || !sessionId || !db.prepare(`SELECT 1 FROM sessions WHERE id = ?`).get(sessionId)) return c.json({ error: "task and session required" }, 400);
  link(ident, sessionId, "manual", true);
  resyncSession(sessionId);
  broadcast("tasks", { idents: [ident] });
  return c.json({ ok: true });
});

tasksApi.delete("/:ident/links/:sid", (c) => {
  const ident = normIdent(c.req.param("ident"));
  const sid = c.req.param("sid");
  if (!ident) return c.json({ error: "bad task id" }, 400);
  unlink(ident, sid);
  resyncSession(sid);
  broadcast("tasks", { idents: [ident] });
  return c.json({ ok: true });
});

tasksApi.post("/:ident/comment", (c) =>
  withTask(c, async (id, _i, b) => {
    const text = String(b.text ?? "").trim();
    if (!text) throw new BadInput("empty comment");
    await commentTask(id, textToHtml(text));
  }),
);

tasksApi.post("/:ident/close", (c) =>
  withTask(c, async (id, _i, b) => {
    const text = String(b.text ?? "").trim();
    if (!text) throw new BadInput("say what finished it");
    await closeTask(id, textToHtml(text));
  }),
);

tasksApi.post("/:ident/scrap", (c) =>
  withTask(c, async (id, _i, b) => {
    const reason = String(b.reason ?? "").trim();
    if (!reason) throw new BadInput("a reason is required");
    await moveToBucket(id, "scrapped", `<p>Scrapped: ${esc(reason)}</p>`);
  }),
);

tasksApi.post("/:ident/todo", (c) =>
  withTask(c, async (id, _i, b) => {
    const why = String(b.reason ?? "").trim() || "no session is working on it";
    await moveToBucket(id, "todo", `<p>Moved back to Todo from AI Home: ${esc(why)}</p>`);
  }),
);

/** Create a task, optionally from a session (linked as created). */
tasksApi.post("/", async (c) => {
  if (!tasksEnabled()) return c.json({ error: "tasks integration is off (no AIHOME_VIKUNJA_TOKEN)" }, 409);
  const b = (await c.req.json().catch(() => ({}))) as { title?: string; text?: string; effort?: string | null; fromSession?: string };
  const title = String(b.title ?? "").trim().slice(0, 250);
  if (!title) return c.json({ error: "a title is required" }, 400);
  let html = textToHtml(String(b.text ?? ""));
  if (b.fromSession) html += `<p>From AI Home session <a href="${config.origin}/s/${b.fromSession}">${b.fromSession.slice(0, 8)}</a>.</p>`;
  const label = labelForEffort(b.effort ?? null);
  try {
    const ident = await createTask(title, html, label ? [label] : []);
    if (b.fromSession) {
      link(ident, b.fromSession, "created", true);
      resyncSession(b.fromSession);
    }
    return c.json({ ident });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});
