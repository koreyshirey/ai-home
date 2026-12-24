// Tasks integration (the design notes): a read cache of the Vikunja project the
// veans bot works in, kept current by events rather than a poll, and the
// session ↔ task links with how each was made.
//
// Events: Vikunja's project webhook (POST /hooks/vikunja, HMAC-signed), the
// veans calls the hub sees in live transcripts (noteVeansCall), and the hub's
// own writes. Vikunja delivers once and never retries, so a full reconcile
// runs on boot and every 15 minutes as the backstop.
import { createHmac, timingSafeEqual, createHash } from "node:crypto";
import { db, json, nowMs, getMeta, setMeta, sharedSchema } from "./db";
import config from "./config";

sharedSchema((db) => {
  db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY,            -- Vikunja numeric id (PATCH /tasks/<id>)
    ident TEXT UNIQUE NOT NULL,        -- '#502', what transcripts and commits cite
    title TEXT, description TEXT,      -- description is Vikunja HTML
    status TEXT,                       -- todo | in-progress | in-review | completed | scrapped
    done INTEGER DEFAULT 0, done_at INTEGER,
    labels TEXT DEFAULT '[]',
    effort TEXT,                       -- effort named by a veans:<slug> label, if any
    area TEXT,                         -- that label's slug (grouping when no effort matches)
    blocked_by TEXT DEFAULT '[]',      -- idents of incomplete "blocked" relations
    assignees TEXT DEFAULT '[]',
    priority INTEGER, due_at INTEGER,
    created_at INTEGER, updated_at INTEGER, synced_at INTEGER,
    fingerprint TEXT                   -- what the last sync saw; a change broadcasts
  );
  CREATE INDEX IF NOT EXISTS tasks_status ON tasks(done, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS task_sessions (
    ident TEXT NOT NULL, session_id TEXT NOT NULL,
    role TEXT NOT NULL,                -- spawned | claimed | created | referenced | manual
    at INTEGER,
    removed INTEGER DEFAULT 0,         -- unlinked by hand: derivation never re-adds it
    PRIMARY KEY (ident, session_id)
  );
  CREATE INDEX IF NOT EXISTS task_sessions_session ON task_sessions(session_id);
  `);
});

export const ROLES = ["spawned", "claimed", "created", "referenced", "manual"] as const;
export type Role = (typeof ROLES)[number];
// Strength for "a link keeps its strongest role". manual sits between created
// and referenced: the owner said so, but it is not evidence of work.
const STRENGTH: Record<Role, number> = { spawned: 5, claimed: 4, created: 3, manual: 2, referenced: 1 };

const v = config.vikunja;
export function tasksEnabled() {
  return !!(config.pluginsOn.tasks && v.url && v.token);
}

let changedHandler: (idents: string[]) => void = () => {};
/** Called with the idents whose cached row changed (index.ts broadcasts). */
export function setTasksChangedHandler(fn: (idents: string[]) => void) {
  changedHandler = fn;
}

// ── Vikunja client ─────────────────────────────────────────────────────────
export async function vk<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${v.url}/api/v2${path}`, {
    method,
    headers: { Authorization: `Bearer ${v.token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`vikunja ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : null) as T;
}

interface VkLabel { title: string }
interface VkRel { id: number; index?: number; identifier?: string; done?: boolean; project_id?: number }
export interface VkTask {
  id: number; index: number; identifier?: string; project_id: number;
  title: string; description: string; done: boolean; done_at: string;
  labels: VkLabel[] | null; buckets: { id: number }[] | null; bucket_id?: number;
  related_tasks: Record<string, VkRel[] | null> | null;
  assignees: { username: string }[] | null;
  priority: number; due_date: string; created: string; updated: string;
}

const ZERO = "0001-01-01";
function ts(s: string | null | undefined): number | null {
  if (!s || s.startsWith(ZERO)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// ── Effort from labels ─────────────────────────────────────────────────────
const NOT_EFFORT = new Set(["parked", "blocked", "bug", "chore", config.vikunja.needsLabel]);
function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
let effortNames: { at: number; bySlug: Map<string, string> } | null = null;
function effortBySlug(): Map<string, string> {
  if (effortNames && nowMs() - effortNames.at < 600_000) return effortNames.bySlug;
  const names = new Set<string>([...Object.values(config.repoEfforts), ...Object.values(config.labelEfforts)]);
  for (const r of db.prepare(`SELECT DISTINCT effort FROM sessions WHERE effort IS NOT NULL`).all() as { effort: string }[]) names.add(r.effort);
  const bySlug = new Map<string, string>();
  for (const n of names) bySlug.set(slugify(n), n);
  for (const [slug, n] of Object.entries(config.labelEfforts)) bySlug.set(slug, n);
  effortNames = { at: nowMs(), bySlug };
  return bySlug;
}
export function areaOf(labels: string[]): { area: string | null; effort: string | null } {
  const slugs = labels
    .map((l) => l.replace(/^veans:/, ""))
    .filter((s) => s && !s.startsWith("branch:") && !NOT_EFFORT.has(s));
  const map = effortBySlug();
  for (const s of slugs) if (map.has(s)) return { area: s, effort: map.get(s)! };
  return { area: slugs[0] ?? null, effort: null };
}

function statusOf(t: VkTask): string {
  const ids = new Set([...(t.buckets ?? []).map((b) => b.id), t.bucket_id ?? 0]);
  const b = v.buckets;
  if (ids.has(b.scrapped)) return "scrapped";
  if (t.done || ids.has(b.done)) return "completed";
  if (ids.has(b.in_review)) return "in-review";
  if (ids.has(b.in_progress)) return "in-progress";
  return "todo";
}

const upsertStmt = db.prepare(`
  INSERT INTO tasks (id, ident, title, description, status, done, done_at, labels, effort, area, blocked_by, assignees, priority, due_at, created_at, updated_at, synced_at, fingerprint)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET ident=excluded.ident, title=excluded.title, description=excluded.description,
    status=excluded.status, done=excluded.done, done_at=excluded.done_at, labels=excluded.labels, effort=excluded.effort,
    area=excluded.area, blocked_by=excluded.blocked_by, assignees=excluded.assignees, priority=excluded.priority,
    due_at=excluded.due_at, created_at=excluded.created_at, updated_at=excluded.updated_at, synced_at=excluded.synced_at,
    fingerprint=excluded.fingerprint
`);
const fpStmt = db.prepare(`SELECT fingerprint FROM tasks WHERE id = ?`);

/** Store one task; returns its ident if the row changed. */
export function storeTask(t: VkTask): string | null {
  if (t.project_id && t.project_id !== v.project) return null;
  const ident = t.identifier || `#${t.index}`;
  const labels = (t.labels ?? []).map((l) => l.title);
  const { area, effort } = areaOf(labels);
  const blocked = (t.related_tasks?.blocked ?? []).filter((r) => !r.done).map((r) => r.identifier || `#${r.index ?? r.id}`);
  const assignees = (t.assignees ?? []).map((a) => a.username);
  const status = statusOf(t);
  const row = [t.title, t.description ?? "", status, t.done ? 1 : 0, ts(t.done_at), JSON.stringify(labels), effort, area, JSON.stringify(blocked), JSON.stringify(assignees), t.priority || null, ts(t.due_date)];
  const fingerprint = createHash("sha1").update(JSON.stringify([ident, ...row, t.updated])).digest("hex");
  const prev = (fpStmt.get(t.id) as { fingerprint: string } | null)?.fingerprint;
  upsertStmt.run(t.id, ident, t.title, t.description ?? "", status, t.done ? 1 : 0, ts(t.done_at), JSON.stringify(labels), effort, area, JSON.stringify(blocked), JSON.stringify(assignees), t.priority || null, ts(t.due_date), ts(t.created), ts(t.updated), nowMs(), fingerprint);
  return prev === fingerprint ? null : ident;
}

export async function refreshTaskById(id: number): Promise<string | null> {
  try {
    const t = await vk<VkTask>("GET", `/tasks/${id}?expand=buckets`);
    const changed = storeTask(t);
    if (changed) changedHandler([changed]);
    return changed;
  } catch (e) {
    const msg = (e as Error).message;
    if (/HTTP 404/.test(msg)) {
      const r = db.prepare(`SELECT ident FROM tasks WHERE id = ?`).get(id) as { ident: string } | null;
      db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
      if (r) changedHandler([r.ident]);
      return r?.ident ?? null;
    }
    console.error("[tasks]", msg);
    return null;
  }
}

/** Refresh a task by its project index (#N), the form transcripts cite. */
export async function refreshTaskByIndex(n: number): Promise<string | null> {
  try {
    const t = await vk<VkTask>("GET", `/projects/${v.project}/tasks/by-index/${n}?expand=buckets`);
    const changed = storeTask(t);
    if (changed) changedHandler([changed]);
    return changed;
  } catch (e) {
    console.error("[tasks]", (e as Error).message);
    return null;
  }
}

let reconciling: Promise<number> | null = null;
/** Full pass over the project. Returns how many rows changed. */
export function reconcile(): Promise<number> {
  if (!tasksEnabled()) return Promise.resolve(0);
  if (reconciling) return reconciling;
  reconciling = (async () => {
    const seen = new Set<number>();
    const changed: string[] = [];
    for (let page = 1; page < 200; page++) {
      const r = await vk<{ items: VkTask[] | null; total_pages: number }>("GET", `/projects/${v.project}/tasks?per_page=50&page=${page}&expand=buckets`);
      for (const t of r.items ?? []) {
        seen.add(t.id);
        const c = storeTask(t);
        if (c) changed.push(c);
      }
      if (page >= (r.total_pages || 1)) break;
    }
    if (seen.size) {
      const gone = (db.prepare(`SELECT id, ident FROM tasks`).all() as { id: number; ident: string }[]).filter((r) => !seen.has(r.id));
      for (const g of gone) {
        db.prepare(`DELETE FROM tasks WHERE id = ?`).run(g.id);
        changed.push(g.ident);
      }
    }
    setMeta("tasks_reconciled_at", String(nowMs()));
    if (changed.length) changedHandler(changed);
    return changed.length;
  })()
    .catch((e) => {
      console.error("[tasks] reconcile failed:", (e as Error).message);
      return 0;
    })
    .finally(() => {
      reconciling = null;
    });
  return reconciling;
}

// ── Transcript trigger ─────────────────────────────────────────────────────
const pendingIdx = new Set<number>();
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
/** A session just ran a veans command naming these tasks: refresh them soon. */
export function noteVeansCall(idents: string[]) {
  if (!tasksEnabled()) return;
  for (const i of idents) {
    const n = Number(String(i).replace(/^#/, ""));
    if (Number.isInteger(n) && n > 0) pendingIdx.add(n);
  }
  if (!pendingIdx.size || pendingTimer) return;
  pendingTimer = setTimeout(async () => {
    pendingTimer = null;
    const batch = [...pendingIdx].slice(0, 20);
    for (const n of batch) pendingIdx.delete(n);
    for (const n of batch) await refreshTaskByIndex(n);
  }, 1_500);
}

// ── Webhook ────────────────────────────────────────────────────────────────
const WANTED_EVENTS = [
  "task.created", "task.updated", "task.deleted",
  "task.comment.created", "task.comment.edited", "task.comment.deleted",
  "task.assignee.created", "task.assignee.deleted",
  "task.relation.created", "task.relation.deleted",
  "task.positions.recalculated",
];

/** Make sure project 1 has our webhook with the current secret and events. */
export async function ensureWebhook(): Promise<string> {
  if (!tasksEnabled() || !v.webhookUrl || !v.webhookSecret) return "webhook not configured";
  const available = new Set(await vk<string[]>("GET", `/webhooks/events`).catch(() => WANTED_EVENTS));
  const events = WANTED_EVENTS.filter((e) => available.has(e));
  const list = await vk<{ items: { id: number; target_url: string; events: string[] }[] | null }>("GET", `/projects/${v.project}/webhooks?per_page=50`);
  const mine = (list.items ?? []).filter((w) => w.target_url === v.webhookUrl);
  const secretHash = createHash("sha256").update(v.webhookSecret).digest("hex");
  // The secret is write-only in Vikunja; a rotated one means delete and recreate.
  if (mine.length && getMeta("vikunja_webhook_secret") === secretHash) {
    const w = mine[0];
    for (const extra of mine.slice(1)) await vk("DELETE", `/projects/${v.project}/webhooks/${extra.id}`);
    if ([...events].sort().join() !== [...(w.events ?? [])].sort().join()) {
      await vk("PUT", `/projects/${v.project}/webhooks/${w.id}`, { events });
      return `webhook ${w.id} events updated`;
    }
    return `webhook ${w.id} ok`;
  }
  for (const w of mine) await vk("DELETE", `/projects/${v.project}/webhooks/${w.id}`);
  const w = await vk<{ id: number }>("POST", `/projects/${v.project}/webhooks`, { target_url: v.webhookUrl, events, secret: v.webhookSecret });
  setMeta("vikunja_webhook_secret", secretHash);
  return `webhook ${w.id} created`;
}

export function verifySignature(raw: string, sig: string | undefined): boolean {
  if (!v.webhookSecret || !sig) return false;
  const want = createHmac("sha256", v.webhookSecret).update(raw).digest("hex");
  const a = Buffer.from(want);
  const b = Buffer.from(sig.trim().toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

let lastDelivery = 0;
export function webhookStats() {
  return { lastDelivery: lastDelivery || null, reconciledAt: Number(getMeta("tasks_reconciled_at")) || null };
}

let positionsTimer: ReturnType<typeof setTimeout> | null = null;
/** Handle one verified delivery. Never trusts the payload as the row. */
export function handleWebhook(body: { event_name?: string; data?: Record<string, unknown> }) {
  lastDelivery = nowMs();
  const ev = String(body.event_name ?? "");
  const d = (body.data ?? {}) as Record<string, unknown>;
  // A kanban drag may only recalculate positions; refresh the project soon.
  if (ev === "task.positions.recalculated") {
    if (!positionsTimer) positionsTimer = setTimeout(() => { positionsTimer = null; void reconcile(); }, 3_000);
    return;
  }
  const task = (d.task ?? null) as { id?: number } | null;
  const id = Number(task?.id ?? d.task_id ?? 0);
  if (id > 0) void refreshTaskById(id);
  // A relation change alters the other task's "blocked" list too.
  const other = (d.relation ?? null) as { other_task_id?: number } | null;
  if (other?.other_task_id) void refreshTaskById(Number(other.other_task_id));
}

// ── Session links ──────────────────────────────────────────────────────────
const linkGet = db.prepare(`SELECT role, removed FROM task_sessions WHERE ident = ? AND session_id = ?`);
const linkPut = db.prepare(`INSERT INTO task_sessions (ident, session_id, role, at, removed) VALUES (?, ?, ?, ?, 0)
  ON CONFLICT(ident, session_id) DO UPDATE SET role = excluded.role`);
const linksOf = db.prepare(`SELECT ident, role, at FROM task_sessions WHERE session_id = ? AND removed = 0`);
const commitTasksStmt = db.prepare(`SELECT c.tasks FROM session_commits sc JOIN commits c ON c.repo = sc.repo AND c.sha = sc.sha WHERE sc.session_id = ?`);

/** Record a link, keeping the strongest role; a removed link stays removed unless `force`. */
export function link(ident: string, sessionId: string, role: Role, force = false) {
  const cur = linkGet.get(ident, sessionId) as { role: Role; removed: number } | null;
  if (cur?.removed && !force) return;
  if (cur && !cur.removed && STRENGTH[cur.role] >= STRENGTH[role]) return;
  if (cur?.removed && force) db.prepare(`UPDATE task_sessions SET removed = 0, role = ? WHERE ident = ? AND session_id = ?`).run(role, ident, sessionId);
  else linkPut.run(ident, sessionId, role, nowMs());
}

export function unlink(ident: string, sessionId: string) {
  db.prepare(`INSERT INTO task_sessions (ident, session_id, role, at, removed) VALUES (?, ?, 'manual', ?, 1)
    ON CONFLICT(ident, session_id) DO UPDATE SET removed = 1`).run(ident, sessionId, nowMs());
}

/** the owner set a session's task list by hand: new entries are manual links, dropped ones removed. */
export function setManualTasks(sessionId: string, idents: string[]) {
  const want = new Set(idents.map(normIdent).filter(Boolean) as string[]);
  for (const l of linksOf.all(sessionId) as { ident: string }[]) if (!want.has(l.ident)) unlink(l.ident, sessionId);
  for (const i of want) link(i, sessionId, "manual", true);
}

export function normIdent(s: string): string | null {
  const m = String(s).trim().match(/^#?(\d+)$/);
  return m ? `#${m[1]}` : null;
}

/**
 * Derive links from what the transcript showed (session_refs kinds task_claim,
 * task_create, task) and from the session's commits' Refs: lines. Returns the
 * session's live links, strongest first. Once the owner has edited the session's
 * tasks only claim-strength evidence adds links.
 */
export function deriveLinks(sessionId: string, refs: { kind: string; value: string }[], handSet: boolean): { ident: string; role: Role }[] {
  const add = (n: string, role: Role) => {
    if (handSet && STRENGTH[role] < STRENGTH.claimed) return;
    link(`#${n.replace(/^#/, "")}`, sessionId, role);
  };
  for (const r of refs) {
    if (r.kind === "task_claim") add(r.value, "claimed");
    else if (r.kind === "task_create") add(r.value, "created");
    else if (r.kind === "task") add(r.value, "referenced");
  }
  for (const c of commitTasksStmt.all(sessionId) as { tasks: string }[]) for (const t of json<string[]>(c.tasks, [])) add(t, "referenced");
  return (linksOf.all(sessionId) as { ident: string; role: Role; at: number }[])
    .sort((a, b) => STRENGTH[b.role] - STRENGTH[a.role] || a.at - b.at)
    .map(({ ident, role }) => ({ ident, role }));
}

const effortStmt = db.prepare(`SELECT effort FROM tasks WHERE ident = ?`);
/** The effort a session's links suggest: strong links first, then any. */
export function effortFromLinks(links: { ident: string; role: Role }[], strongOnly: boolean): string | null {
  for (const l of links) {
    if (strongOnly && STRENGTH[l.role] < STRENGTH.created) continue;
    const e = (effortStmt.get(l.ident) as { effort: string | null } | null)?.effort;
    if (e) return e;
  }
  return null;
}

// ── Lifecycle ──────────────────────────────────────────────────────────────
let tasksStarted = false;
/** Idempotent: called at boot and whenever the tasks plugin is saved. */
export function startTasks() {
  if (!tasksEnabled()) {
    console.log("[tasks] tasks plugin off");
    return;
  }
  if (tasksStarted) return;
  tasksStarted = true;
  setTimeout(async () => {
    const n = await reconcile();
    console.log(`[tasks] reconciled, ${n} changed`);
    try {
      console.log(`[tasks] ${await ensureWebhook()}`);
    } catch (e) {
      console.error("[tasks] webhook:", (e as Error).message);
    }
  }, 5_000);
  setInterval(() => void (tasksEnabled() && reconcile()), 15 * 60_000);
}

// ── Writes (K3) ─────────────────────────────────────────────────────────────
// Everything goes through Vikunja's API as the veans bot; the row is refreshed
// from Vikunja's answer, never written locally first.
const taskIdStmt = db.prepare(`SELECT id FROM tasks WHERE ident = ?`);
export function taskIdOf(ident: string): number | null {
  return (taskIdStmt.get(ident) as { id: number } | null)?.id ?? null;
}

export async function commentTask(id: number, html: string) {
  await vk("POST", `/tasks/${id}/comments`, { comment: html });
  await refreshTaskById(id);
}

export async function closeTask(id: number, html: string) {
  if (html.trim()) await vk("POST", `/tasks/${id}/comments`, { comment: html });
  // "subscription": null: a PATCH that echoes the bot's subscription 422s (a Vikunja quirk).
  await vk("PATCH", `/tasks/${id}`, { done: true, subscription: null });
  await refreshTaskById(id);
}

export async function moveToBucket(id: number, bucket: "todo" | "scrapped", html: string) {
  if (html.trim()) await vk("POST", `/tasks/${id}/comments`, { comment: html });
  await vk("PUT", `/projects/${v.project}/views/${v.view}/buckets/${v.buckets[bucket]}/tasks`, { task_id: id });
  await refreshTaskById(id);
}

const labelIds = new Map<string, number>();
/** A label's id, created if missing (the needs label on first use). */
export async function ensureLabel(title: string): Promise<number> {
  if (labelIds.has(title)) return labelIds.get(title)!;
  const found = await vk<{ items: { id: number; title: string }[] | null }>("GET", `/labels?q=${encodeURIComponent(title)}&per_page=50`);
  let id = (found.items ?? []).find((l) => l.title === title)?.id;
  if (!id) id = (await vk<{ id: number }>("POST", `/labels`, { title })).id;
  labelIds.set(title, id);
  return id;
}

export async function addLabel(id: number, title: string) {
  const labelId = await ensureLabel(title);
  await vk("POST", `/tasks/${id}/labels`, { label_id: labelId }).catch((e) => {
    if (!/already|exists|HTTP 409/i.test((e as Error).message)) throw e;
  });
  await refreshTaskById(id);
}

export async function createTask(title: string, html: string, labels: string[]): Promise<string> {
  const t = await vk<VkTask>("POST", `/projects/${v.project}/tasks`, { title, description: html });
  for (const l of labels) await vk("POST", `/tasks/${t.id}/labels`, { label_id: await ensureLabel(l) });
  storeTask(t);
  const ident = (await refreshTaskById(t.id)) ?? (t.identifier || `#${t.index}`);
  changedHandler([ident]);
  return ident;
}

/** veans:<slug> for an effort name: the reverse of areaOf. */
export function labelForEffort(effort: string | null): string | null {
  if (!effort) return null;
  for (const [slug, name] of effortBySlug()) if (name === effort) return `veans:${slug}`;
  return `veans:${slugify(effort)}`;
}
