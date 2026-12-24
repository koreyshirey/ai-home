// Live state of sessions the machine agents are hosting for the web chat.
//
// The agent relays every SDK message; the hub keeps a short replay buffer per
// session so a browser that (re)subscribes mid-turn catches up, tracks the one
// pending permission request, and fans everything out to subscribed UI
// sockets. Durable history still comes from the shipped transcript — the
// browser renders indexed messages plus whatever is in flight here.
import type { WSContext } from "hono/ws";
import { db, nowMs, setMeta } from "./db";
import { sendToAll } from "./push";
import { pushTargets, presenceLine, onScreenDevice } from "./presence";
import { backgroundOf } from "./background";
import { appForSession, quiet, withApp } from "./apps";

const sessionName = db.prepare(`SELECT COALESCE(name, ai_title, substr(first_prompt, 1, 60), substr(id, 1, 8)) AS n FROM sessions WHERE id = ?`);
function nameOf(id: string) {
  return (sessionName.get(id) as { n: string } | null)?.n ?? id.slice(0, 8);
}

// Push when a turn ends or a session waits on the owner. The service worker
// drops the notification when that session is on screen, so this fires
// freely; a small gap keeps a flurry of permission prompts to one note.
// While AI Home is on screen on any device nothing is pushed; while it is only
// connected in the background, only those devices are (presence.ts).
const lastPush = new Map<string, number>();
function notify(id: string, kind: "done" | "waiting" | "error", body: string) {
  if (quiet()) return; // an app's session never pushes to the owner's phone
  const key = `${id}:${kind}`;
  const t = nowMs();
  if (kind === "waiting" && t - (lastPush.get(key) ?? 0) < 15_000) return;
  lastPush.set(key, t);
  const shown = onScreenDevice();
  if (shown) {
    console.log(`[push] ${kind} ${id.slice(0, 8)}: held, AI Home on screen on ${shown}; ${presenceLine()}`);
    return;
  }
  const only = pushTargets();
  sendToAll({ title: nameOf(id), body, tag: `${kind}:${id}`, url: `/s/${id}`, sessionId: id, kind }, { only })
    .then((n) => console.log(`[push] ${kind} ${id.slice(0, 8)}: sent to ${n} device(s); ${presenceLine()}${only ? "" : " (no device connected: all)"}`))
    .catch(() => {});
}

// Tasks integration (the design notes): the hub wants to know when a
// session it spawned for a task has started and when a turn ends.
let hooks: { onInit: (id: string) => void; onTurnEnd: (id: string) => void } = { onInit: () => {}, onTurnEnd: () => {} };
export function setHostedHooks(h: typeof hooks) {
  hooks = h;
}

export type HostState = "starting" | "idle" | "running" | "waiting" | "stopping" | "stopped" | "error";

export interface PermRequest {
  reqId: string;
  toolName: string;
  input: Record<string, unknown>;
  ctx: Record<string, unknown>;
}

export interface Hosted {
  id: string;
  machine: string;
  state: HostState;
  model: string | null;
  mode: string | null;
  slash: unknown[];
  models: unknown[];
  pending: PermRequest | null;
  buffer: unknown[];
  lastEvent: number;
  error: string | null;
}

const BUFFER_MAX = 400;
const hosted = new Map<string, Hosted>();
// The last permission request seen per session. Survives agentGone so a card
// still waiting when the agent's socket blips can be restored on reconnect.
const lastPending = new Map<string, PermRequest>();
const subs = new Map<string, Set<WSContext>>();

function ensure(id: string, machine: string): Hosted {
  let h = hosted.get(id);
  if (!h) {
    h = { id, machine, state: "starting", model: null, mode: null, slash: [], models: [], pending: null, buffer: [], lastEvent: nowMs(), error: null };
    hosted.set(id, h);
  }
  return h;
}

function fanout(id: string, obj: unknown) {
  const set = subs.get(id);
  if (!set?.size) return;
  const msg = JSON.stringify(obj);
  for (const ws of set) {
    try {
      ws.send(msg);
    } catch {
      set.delete(ws);
    }
  }
}

export function getHosted(id: string) {
  return hosted.get(id) ?? null;
}

export function allHosted() {
  return [...hosted.values()];
}

export function hostedByMachine(machine: string) {
  return [...hosted.values()].filter((h) => h.machine === machine);
}

export function hostedRuntime(id: string): "hosted-running" | "hosted-idle" | null {
  const h = hosted.get(id);
  if (!h || h.state === "stopped") return null;
  return h.state === "running" || h.state === "waiting" ? "hosted-running" : "hosted-idle";
}

export function subscribe(ws: WSContext, id: string) {
  if (!subs.has(id)) subs.set(id, new Set());
  subs.get(id)!.add(ws);
  const h = hosted.get(id);
  ws.send(
    JSON.stringify({
      t: "snapshot",
      id,
      state: h?.state ?? "stopped",
      machine: h?.machine ?? null,
      model: h?.model ?? null,
      mode: h?.mode ?? null,
      slash: h?.slash ?? [],
      models: h?.models ?? [],
      pending: h?.pending ?? null,
      error: h?.error ?? null,
      buffer: h?.buffer ?? [],
    }),
  );
}

export function unsubscribe(ws: WSContext, id?: string) {
  if (id) subs.get(id)?.delete(ws);
  else for (const set of subs.values()) set.delete(ws);
}

const touchLast = db.prepare(`UPDATE sessions SET last_at = MAX(COALESCE(last_at, 0), ?), status = 'active' WHERE id = ?`);

/**
 * Messages from an agent about hosted sessions. Returns true if handled.
 * A frame about an app's session is handled in that app's scope: its writes
 * go to the app's store and nothing reaches the owner's browsers or phone.
 */
export function agentHostMessage(machine: string, m: Record<string, unknown>, broadcast: (type: string, payload: unknown) => void): boolean {
  if (m.t === "hosted") return hostedList(machine, m, broadcast);
  if (m.t !== "ev" && m.t !== "perm" && m.t !== "hstate") return false;
  return withApp(appForSession(String(m.sessionId ?? "")), () => hostFrame(machine, m, broadcast));
}

/** A session's app, for UI sockets that want only the owner's (null) or one app's. */
export function hostedApp(id: string): string | null {
  return appForSession(id);
}

function hostFrame(machine: string, m: Record<string, unknown>, broadcast: (type: string, payload: unknown) => void): boolean {
  const lifecycle = quiet() ? { onInit: () => {}, onTurnEnd: () => {} } : hooks;
  switch (m.t) {
    case "ev": {
      const id = String(m.sessionId ?? "");
      if (!id) return true;
      const h = ensure(id, machine);
      const ev = m.ev as Record<string, unknown>;
      h.lastEvent = nowMs();
      // Partial deltas are not worth replaying; keep message-level events.
      if (ev?.type !== "stream_event") {
        h.buffer.push(ev);
        if (h.buffer.length > BUFFER_MAX) h.buffer.splice(0, h.buffer.length - BUFFER_MAX);
      }
      if (ev?.type === "system" && ev.subtype === "init") {
        h.model = typeof ev.model === "string" ? ev.model : h.model;
        h.mode = typeof ev.permissionMode === "string" ? ev.permissionMode : h.mode;
        h.slash = Array.isArray(ev.slash_commands) ? ev.slash_commands : h.slash;
        lifecycle.onInit(id);
      }
      if (ev?.type === "result") touchLast.run(nowMs(), id);
      fanout(id, { t: "ev", id, ev });
      return true;
    }
    case "perm": {
      const id = String(m.sessionId ?? "");
      const h = ensure(id, machine);
      h.pending = (m.req as PermRequest | null) ?? null;
      if (h.pending) lastPending.set(id, h.pending);
      else lastPending.delete(id);
      h.state = h.pending ? "waiting" : h.state === "waiting" ? "running" : h.state;
      fanout(id, { t: "perm", id, req: h.pending });
      if (h.pending) {
        const req = h.pending;
        const what = req.toolName === "AskUserQuestion" ? "has a question for you" : req.toolName === "ExitPlanMode" ? "wants the plan approved" : `wants to run ${String((req.ctx as { displayName?: string }).displayName ?? req.toolName)}`;
        notify(id, "waiting", `Claude ${what}`);
      }
      broadcast("hstate", { id, machine, state: h.state, pending: !!h.pending });
      return true;
    }
    case "hstate": {
      const id = String(m.sessionId ?? "");
      const state = String(m.state ?? "idle") as HostState;
      if (state === "stopped") {
        const h = hosted.get(id);
        hosted.delete(id);
        fanout(id, { t: "hstate", id, state, machine, model: h?.model ?? null, mode: h?.mode ?? null });
        broadcast("hstate", { id, machine, state, pending: false });
        return true;
      }
      // What an app session was started with (prompt, skills, MCP servers,
      // tools), kept in the app's store for the admin view.
      if (quiet() && m.spawn && typeof m.spawn === "object") setMeta(`spawn:${id}`, JSON.stringify(m.spawn).slice(0, 20_000));
      const h = ensure(id, machine);
      const prev = h.state;
      h.state = state;
      if (state === "idle" && (prev === "running" || prev === "waiting") && m.result) {
        const r = m.result as { subtype?: string };
        // Not "done" while a background job it started is still running: the
        // job's completion wakes Claude, and that turn's end pushes instead.
        // The check waits a few seconds for the turn's tail to be ingested.
        const body = r.subtype === "success" ? "Finished the turn" : `Turn ended: ${r.subtype ?? "stopped"}`;
        setTimeout(() => {
          if (hosted.get(id)?.state !== "idle") return; // woke up again: that turn reports
          if (backgroundOf(id, true).n > 0) return;
          notify(id, "done", body);
        }, 5_000);
        lifecycle.onTurnEnd(id);
      }
      if (state === "error") notify(id, "error", String(m.error ?? "the session hit an error"));
      if (typeof m.model === "string") h.model = m.model;
      if (typeof m.mode === "string") h.mode = m.mode;
      if (Array.isArray(m.slash)) h.slash = m.slash;
      if (Array.isArray(m.models)) h.models = m.models;
      h.error = state === "error" ? String(m.error ?? "unknown error") : null;
      if (state === "running") touchLast.run(nowMs(), id);
      fanout(id, { t: "hstate", id, state, machine, model: h.model, mode: h.mode, slash: h.slash, models: h.models, error: h.error, result: m.result ?? null });
      broadcast("hstate", { id, machine, state, pending: !!h.pending });
      return true;
    }
  }
  return false;
}

function hostedList(machine: string, m: Record<string, unknown>, broadcast: (type: string, payload: unknown) => void): boolean {
  // Authoritative list from the agent (on connect and on every change):
  // drop anything we think is hosted there that the agent no longer runs.
  const list = Array.isArray(m.sessions) ? (m.sessions as { id: string; state: HostState; model: string | null; mode: string | null; pending: string | null; pendingReq?: PermRequest | null }[]) : [];
  const live = new Set(list.map((s) => s.id));
  for (const [id, h] of hosted) {
    if (h.machine === machine && !live.has(id)) {
      hosted.delete(id);
      fanout(id, { t: "hstate", id, state: "stopped", machine });
    }
  }
  for (const s of list) {
    const h = ensure(s.id, machine);
    h.state = s.state;
    h.model = s.model ?? h.model;
    h.mode = s.mode ?? h.mode;
    if (!s.pending) h.pending = null;
    else if (!h.pending || h.pending.reqId !== s.pending) {
      // A prompt still waiting across an agent reconnect: agentGone
      // dropped the record, and a `perm` frame sent while the socket was
      // down never arrived. Restore the card from the agent's copy (agent
      // ≥ #557: `pendingReq`) or the one this hub last saw, and show it.
      const req = s.pendingReq?.reqId === s.pending ? s.pendingReq : lastPending.get(s.id)?.reqId === s.pending ? lastPending.get(s.id)! : null;
      if (req) {
        h.pending = req;
        h.state = "waiting";
        fanout(s.id, { t: "perm", id: s.id, req });
      }
    }
  }
  // the owner's browsers get their sessions only (the design notes).
  const mine = list.filter((s) => !appForSession(s.id));
  broadcast("hosted", { machine, sessions: mine.map((s) => ({ id: s.id, state: s.state, pending: !!s.pending })) });
  return true;
}

/** The agent for `machine` went away: everything it hosted is gone. */
export function agentGone(machine: string, broadcast: (type: string, payload: unknown) => void) {
  for (const [id, h] of hosted) {
    if (h.machine !== machine) continue;
    hosted.delete(id);
    fanout(id, { t: "hstate", id, state: "stopped", machine });
    if (!appForSession(id)) broadcast("hstate", { id, machine, state: "stopped", pending: false });
  }
}
