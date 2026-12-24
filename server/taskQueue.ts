// The unattended queue (the design notes): work one effort's ready
// tasks a few at a time, in the daytime, each ending done, scrapped or
// the needs label (config tasks.needsLabel). In memory only: a hub restart drops it, by design.
import { db, json, nowMs } from "./db";
import config from "./config";
import { ownerName } from "./auth";
import { broadcast } from "./agents";
import { getHosted } from "./hosted";
import { spawnForTask } from "./taskSpawn";
import { refreshTaskById, addLabel, commentTask, taskIdOf, tasksEnabled } from "./tasks";
import { unattendedHold } from "./schedules";

const IDLE_GIVEUP_MS = config.queueIdleMinutes * 60_000;
const TICK_MS = 30_000;

type ItemState = "running" | "done" | "scrapped" | "needs-human" | "failed";
interface Item {
  ident: string;
  title: string;
  sessionId: string | null;
  state: ItemState;
  startedAt: number;
  idleSince: number | null;
  note?: string;
}
export interface Queue {
  effort: string;
  machine: string;
  limit: number;
  mode: string;
  startedAt: number;
  items: Item[];
  state: "running" | "paused" | "finished" | "cancelled";
  reason: string | null;
}

let q: Queue | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function emit() {
  broadcast("taskqueue", { queue: q });
}

export function getQueue() {
  return q;
}

interface ReadyRow { ident: string; title: string; labels: string; blocked_by: string; priority: number | null; updated_at: number | null; effort: string | null; area: string | null }

function readyTasks(effort: string): ReadyRow[] {
  const rows = db.prepare(`SELECT ident, title, labels, blocked_by, priority, updated_at, effort, area FROM tasks WHERE done = 0 AND status = 'todo'`).all() as ReadyRow[];
  return rows
    .filter((t) => (t.effort ?? t.area) === effort)
    .filter((t) => {
      const l = json<string[]>(t.labels, []).map((x) => x.replace(/^veans:/, ""));
      return !l.includes("parked") && !l.includes(config.vikunja.needsLabel) && !json<string[]>(t.blocked_by, []).length;
    })
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.updated_at ?? 0) - (b.updated_at ?? 0));
}

export function startQueue(b: { effort?: string; machine?: string; limit?: number; mode?: string }): Queue | { error: string } {
  if (!tasksEnabled()) return { error: "tasks integration is off" };
  if (q && (q.state === "running" || q.state === "paused")) return { error: `a queue is already working ${q.effort}; cancel it first` };
  const effort = String(b.effort ?? "").trim();
  const machine = String(b.machine ?? "").trim();
  if (!effort || !machine) return { error: "effort and machine are required" };
  const mode = String(b.mode ?? "auto");
  // Never a bypass mode (memory feedback_no_dangerous_flags); plan would never finish anything.
  if (!["auto", "default", "acceptEdits"].includes(mode)) return { error: `mode ${mode} is not allowed for the queue` };
  if (!readyTasks(effort).length) return { error: `no ready tasks in ${effort}` };
  q = { effort, machine, limit: Math.min(2, Math.max(1, Number(b.limit ?? 1) || 1)), mode, startedAt: nowMs(), items: [], state: "running", reason: null };
  if (!timer) timer = setInterval(() => void tick(), TICK_MS);
  void tick();
  return q;
}

export function cancelQueue(): Queue | null {
  if (q && (q.state === "running" || q.state === "paused")) {
    q.state = "cancelled";
    q.reason = "cancelled; running sessions keep going";
    emit();
  }
  return q;
}

let ticking = false;
/** One pass: settle running items, then start what the limit and the clock allow. */
export async function tick() {
  if (!q || ticking || q.state === "finished" || q.state === "cancelled") return;
  ticking = true;
  try {
    for (const it of q.items.filter((i) => i.state === "running")) await settle(it);
    const running = q.items.filter((i) => i.state === "running").length;
    // The schedule rules for "unattended" (the schedules policy file, #559;
    // e.g. a night-time rule). Unreadable = paused: fail closed.
    const hold = await unattendedHold();
    if (hold) {
      q.state = "paused";
      q.reason = hold;
      return;
    }
    if (q.state === "paused") {
      q.state = "running";
      q.reason = null;
    }
    const tried = new Set(q.items.map((i) => i.ident));
    let free = q.limit - running;
    for (const t of readyTasks(q.effort)) {
      if (free <= 0) break;
      if (tried.has(t.ident)) continue;
      const r = await spawnForTask(t.ident, { machine: q.machine, mode: q.mode, workspace: true, unattended: true, note: `Started by the AI Home queue: ${ownerName()} is not watching. Finish with the task closed or labelled ${config.vikunja.needsLabel} with a proposal.` });
      if ("error" in r) q.items.push({ ident: t.ident, title: t.title, sessionId: null, state: "failed", startedAt: nowMs(), idleSince: null, note: r.error });
      else {
        q.items.push({ ident: t.ident, title: t.title, sessionId: r.id, state: "running", startedAt: nowMs(), idleSince: null });
        free--;
      }
      // A machine that went away fails every spawn; stop rather than mark the whole effort failed.
      if ("error" in r && /not online/.test(r.error)) {
        q.state = "paused";
        q.reason = r.error;
        break;
      }
    }
    if (!q.items.some((i) => i.state === "running") && free === q.limit && !readyTasks(q.effort).some((t) => !tried.has(t.ident))) {
      q.state = "finished";
      q.reason = "no ready tasks left";
    }
  } finally {
    ticking = false;
    emit();
  }
}

/** Has this item reached an outcome? Idle queueIdleMinutes with none labels it needsLabel. */
async function settle(it: Item) {
  const id = taskIdOf(it.ident);
  if (!id) return;
  await refreshTaskById(id);
  const t = db.prepare(`SELECT status, labels FROM tasks WHERE id = ?`).get(id) as { status: string; labels: string } | null;
  if (!t) return;
  if (t.status === "completed") return void (it.state = "done");
  if (t.status === "scrapped") return void (it.state = "scrapped");
  if (json<string[]>(t.labels, []).includes(`veans:${config.vikunja.needsLabel}`)) return void (it.state = "needs-human");
  const h = it.sessionId ? getHosted(it.sessionId) : null;
  const busy = h && (h.state === "running" || h.state === "starting" || h.state === "waiting");
  if (busy) {
    it.idleSince = null;
    return;
  }
  it.idleSince ??= nowMs();
  if (nowMs() - it.idleSince < IDLE_GIVEUP_MS) return;
  await commentTask(id, `<p>AI Home queue: the session stopped without an outcome (idle ${config.queueIdleMinutes} min, task still open). Needs ${ownerName()}.</p>`).catch(() => {});
  await addLabel(id, `veans:${config.vikunja.needsLabel}`).catch((e) => console.error("[queue] label:", (e as Error).message));
  it.state = "needs-human";
  it.note = `idle ${config.queueIdleMinutes} min with no outcome`;
}

/** A queued session's turn ended: settle soon rather than at the next tick. */
export function queueTurnEnd(sessionId: string) {
  if (q?.items.some((i) => i.sessionId === sessionId && i.state === "running")) setTimeout(() => void tick(), 2_000);
}
