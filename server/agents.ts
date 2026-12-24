// The agent side of the hub: one outbound websocket per machine (agent/agent.mjs
// dials in), carrying transcript bytes up and, later, session commands down.
//
// Agent → hub:  hello, chunk, reset, sessions, ping
// Hub → agent:  welcome {offsets}, ack {path, bytes}, nack {path, bytes}, pong
import type { WSContext } from "hono/ws";
import { db, json, nowMs } from "./db";
import { setPresence, dropPresence } from "./presence";
import config from "./config";
import { appendFromAgent, offsetsFor, resetFromAgent } from "./ingest";
import { appForCwd, appForSession, quiet, rememberAppSession } from "./apps";
import { currentApp } from "./db";
import { agentHostMessage, agentGone, subscribe as subscribeHosted, unsubscribe as unsubscribeHosted } from "./hosted";
import { uiTermMessage, agentTermMessage, uiGone as uiGoneTerms, agentGoneTerms } from "./terms";
import { agentFileMessage } from "./files";
import { agentTunnelMessage, agentGoneTunnel } from "./tunnel";
import { agentIslMessage, agentGoneIsl } from "./isl";
import { agentFsMessage, agentGoneFs } from "./fsx";
import { agentSummaryMessage, agentGoneSummaries } from "./summarize";
import { agentWsxMessage, agentGoneWsx } from "./workspaces";
import { recordAgentCalls, recordLimits } from "./usage";
import { agentClaudeAuthMessage, agentGoneClaudeAuth, claudeAuthFor } from "./claudeAuth";
import { agentContextMessage, agentSettings, wireSettings } from "./settings";
import { agentCodexAuthMessage, agentGoneCodexAuth, codexAuthFor } from "./codexAuth";

export interface AgentConn {
  machine: string;
  ws: WSContext;
  lastSeen: number;
  chunks: number;
  bytes: number;
  hosts: boolean;
  terminals: boolean;
  slug: string | null;
  /** Optional abilities the agent announced: isl, fs, tunnel (agent ≥ 0.4). */
  caps: string[];
  /** Each provider's models for the New session picker (agent ≥ #557 "models" message). */
  models: ProviderModels[];
}

export interface ProviderModels {
  provider: string;
  label: string;
  models: { value: string; name: string; resolved: string | null }[];
}

const agents = new Map<string, AgentConn>();
const uiClients = new Set<WSContext>();

const upsertMachine = db.prepare(`
  INSERT INTO machines (id, hostname, home, os, agent_version, projects_dir, last_seen, online)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(id) DO UPDATE SET hostname=excluded.hostname, home=excluded.home, os=excluded.os,
    agent_version=excluded.agent_version, projects_dir=excluded.projects_dir, last_seen=excluded.last_seen, online=1
`);
const seenMachine = db.prepare(`UPDATE machines SET last_seen = ?, online = 1 WHERE id = ?`);
const setGit = db.prepare(`UPDATE machines SET git = ?, git_at = ? WHERE id = ?`);
const offlineMachine = db.prepare(`UPDATE machines SET online = 0 WHERE id = ?`);
const clearRunning = db.prepare(`DELETE FROM running WHERE machine = ?`);
const insertRunning = db.prepare(`
  INSERT OR REPLACE INTO running (machine, session_id, pid, entrypoint, status, name, cwd, started_at, updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

export function broadcast(type: string, payload: unknown) {
  // An app's store never reaches the owner's browsers (the design notes).
  if (quiet()) return;
  const msg = JSON.stringify({ t: type, ...(payload as object) });
  for (const ws of uiClients) {
    try {
      ws.send(msg);
    } catch {
      uiClients.delete(ws);
    }
  }
}

export function addUiClient(ws: WSContext) {
  uiClients.add(ws);
}
export function removeUiClient(ws: WSContext) {
  uiClients.delete(ws);
  dropPresence(ws);
  unsubscribeHosted(ws);
  uiGoneTerms(ws);
}

/** Browser → hub over /ws/ui: session subscriptions and terminal frames. */
export function uiMessage(ws: WSContext, raw: string) {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  if (uiTermMessage(ws, m)) return;
  if (m.t === "presence") setPresence(ws, !!m.visible, typeof m.endpoint === "string" ? m.endpoint : null, typeof m.device === "string" ? m.device.slice(0, 40) : "a browser", !!m.gone);
  else if (m.t === "sub" && typeof m.id === "string") subscribeHosted(ws, m.id);
  else if (m.t === "unsub") unsubscribeHosted(ws, typeof m.id === "string" ? m.id : undefined);
}

export function connectedMachines(): string[] {
  return [...agents.keys()];
}

export function machineHosts(machine: string): boolean {
  return !!agents.get(machine)?.hosts;
}

export function machineTerminals(machine: string): boolean {
  return !!agents.get(machine)?.terminals;
}

/** Hub → agent. Throws if the machine is offline. */
export function sendToMachine(machine: string, obj: unknown) {
  const conn = agents.get(machine);
  if (!conn) throw new Error(`${machine} is offline`);
  // In an app's scope, a frame that (re)starts a session carries the app, so
  // the agent runs it from the app's folder with only what the app declares
  // (the design notes). The session is remembered as the app's, so its
  // transcript is filed in the app's store whatever folder it lands in.
  const app = currentApp();
  const o = obj as Record<string, unknown>;
  if (app && o && SESSION_FRAMES.has(String(o.t))) {
    for (const k of ["sessionId", "forkId"]) if (typeof o[k] === "string") rememberAppSession(o[k] as string, app);
    // Rollout only: an agent from before app sessions ignores `app` and runs
    // it in the normal setup. Still stored as the app's; template 124 ends it.
    if (!conn.caps.includes("apps")) console.warn(`[apps] ${machine}'s agent has no app support (template 124): ${app} session ${String(o.sessionId ?? "").slice(0, 8)} runs without isolation`);
    obj = { ...o, app };
  }
  conn.ws.send(JSON.stringify(obj));
}
const SESSION_FRAMES = new Set(["start", "send", "materialize"]);

function send(ws: WSContext, obj: unknown) {
  ws.send(JSON.stringify(obj));
}

export function agentOpened(ws: WSContext): AgentConn {
  return { machine: "", ws, lastSeen: nowMs(), chunks: 0, bytes: 0, hosts: false, terminals: false, slug: null, caps: [], models: [] };
}

export function machineCaps(machine: string): string[] {
  return agents.get(machine)?.caps ?? [];
}

export function agentClosed(conn: AgentConn) {
  if (!conn.machine) return;
  if (agents.get(conn.machine) === conn) {
    agents.delete(conn.machine);
    offlineMachine.run(conn.machine);
    clearRunning.run(conn.machine);
    agentGone(conn.machine, broadcast);
    agentGoneTerms(conn.machine);
    agentGoneTunnel(conn.machine);
    agentGoneIsl(conn.machine);
    agentGoneFs(conn.machine);
    agentGoneSummaries(conn.machine);
    agentGoneWsx(conn.machine);
    agentGoneClaudeAuth(conn.machine);
    agentGoneCodexAuth(conn.machine);
    broadcast("machines", { machines: listMachines() });
    console.log(`[agent] ${conn.machine} disconnected after ${conn.chunks} chunks / ${conn.bytes} bytes`);
  }
}

export function agentMessage(conn: AgentConn, raw: string) {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  conn.lastSeen = nowMs();
  switch (m.t) {
    case "hello": {
      const machine = String(m.machine ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
      if (!machine) return send(conn.ws, { t: "error", error: "machine required" });
      const prev = agents.get(machine);
      if (prev && prev !== conn) {
        try {
          prev.ws.close(4000, "replaced");
        } catch {}
      }
      conn.machine = machine;
      conn.hosts = !!m.hosts;
      conn.terminals = !!m.terminals;
      conn.slug = typeof m.slug === "string" ? m.slug : null;
      conn.caps = Array.isArray(m.caps) ? m.caps.map(String) : [];
      agents.set(machine, conn);
      const str = (v: unknown) => (typeof v === "string" ? v : null);
      upsertMachine.run(machine, str(m.hostname), str(m.home), str(m.os), str(m.agentVersion), str(m.projectsDir), nowMs());
      send(conn.ws, { t: "welcome", offsets: offsetsFor(machine), chunkBytes: 512 * 1024 });
      // Base prompt, skills, MCP servers for the sessions it hosts (server/settings.ts).
      send(conn.ws, agentSettings());
      broadcast("machines", { machines: listMachines() });
      console.log(`[agent] ${machine} connected (${m.hostname}, agent ${m.agentVersion})`);
      return;
    }
    case "ping":
      if (conn.machine) seenMachine.run(nowMs(), conn.machine);
      return send(conn.ws, { t: "pong" });
  }
  if (!conn.machine) return send(conn.ws, { t: "error", error: "hello first" });
  if (m.t === "models") {
    const str = (v: unknown, max = 80) => (typeof v === "string" ? v.slice(0, max) : "");
    conn.models = (Array.isArray(m.providers) ? m.providers : []).slice(0, 8).map((p: any) => ({
      provider: str(p?.provider, 32),
      label: str(p?.label, 40),
      models: (Array.isArray(p?.models) ? p.models : []).slice(0, 40).map((x: any) => ({ value: str(x?.value), name: str(x?.name) || str(x?.value), resolved: str(x?.resolved) || null })).filter((x: any) => x.value),
    })).filter((p: ProviderModels) => p.provider);
    return;
  }
  if (agentTermMessage(conn.machine, m)) return;
  if (agentFileMessage(m)) return;
  if (agentTunnelMessage(conn.machine, m)) return;
  if (agentIslMessage(conn.machine, m)) return;
  if (agentFsMessage(conn.machine, m)) return;
  if (agentSummaryMessage(conn.machine, m)) return;
  if (agentWsxMessage(conn.machine, m)) return;
  if (agentClaudeAuthMessage(conn.machine, m)) return;
  if (agentContextMessage(conn.machine, m)) return;
  if (agentCodexAuthMessage(conn.machine, m)) return;
  if (agentHostMessage(conn.machine, m, broadcast)) return;

  switch (m.t) {
    case "chunk": {
      const path = String(m.path ?? "");
      if (!path || path.includes("..") || path.startsWith("/")) return send(conn.ws, { t: "error", error: "bad path" });
      const data = Buffer.from(String(m.data ?? ""), "base64");
      const r = appendFromAgent(conn.machine, path, Number(m.offset ?? 0), data, typeof m.mtime === "number" ? m.mtime : null);
      conn.chunks++;
      conn.bytes += data.length;
      return send(conn.ws, { t: r.ok ? "ack" : "nack", path, bytes: r.bytes });
    }
    case "reset": {
      const path = String(m.path ?? "");
      if (!path || path.includes("..") || path.startsWith("/")) return;
      resetFromAgent(conn.machine, path);
      return send(conn.ws, { t: "ack", path, bytes: 0 });
    }
    case "usage.calls":
      recordAgentCalls(conn.machine, m.rows);
      return;
    case "usage.limits":
      recordLimits(conn.machine, m.accounts);
      broadcast("usage", { limits: true });
      return;
    case "git": {
      // Uncommitted work per repo; shown before a session moves off this machine.
      setGit.run(JSON.stringify(m.repos ?? {}), nowMs(), conn.machine);
      broadcast("machines", { machines: listMachines() });
      return;
    }
    case "sessions": {
      // App sessions are not the owner's running sessions (the design notes).
      const list = (Array.isArray(m.running) ? (m.running as Record<string, unknown>[]) : []).filter(
        (r) => !appForCwd(String(r.cwd ?? "")) && !appForSession(typeof r.sessionId === "string" ? r.sessionId : null),
      );
      const tx = db.transaction(() => {
        clearRunning.run(conn.machine);
        for (const r of list) {
          if (typeof r.sessionId !== "string") continue;
          insertRunning.run(conn.machine, r.sessionId, Number(r.pid ?? 0), String(r.entrypoint ?? ""), String(r.status ?? ""), String(r.name ?? ""), String(r.cwd ?? ""), Number(r.startedAt ?? 0), nowMs());
        }
      });
      tx();
      broadcast("running", { machine: conn.machine, running: list.map((r) => r.sessionId) });
      return;
    }
  }
}

export interface MachineRow {
  id: string;
  hostname: string | null;
  home: string | null;
  os: string | null;
  agent_version: string | null;
  last_seen: number | null;
  online: number;
  git: string | null;
  git_at: number | null;
}

export interface GitRepo {
  branch: string;
  dirty: number;
  ahead: number;
  behind: number;
  files: string[];
}

export function listMachines() {
  return (db.prepare(`SELECT id, hostname, home, os, agent_version, last_seen, online, git, git_at FROM machines ORDER BY id`).all() as MachineRow[]).map((m) => ({
    ...m,
    online: agents.has(m.id) ? 1 : 0,
    hosts: !!agents.get(m.id)?.hosts,
    terminals: !!agents.get(m.id)?.terminals,
    isl: !!agents.get(m.id)?.caps.includes("isl"),
    fs: !!agents.get(m.id)?.caps.includes("fs"),
    ws: !!agents.get(m.id)?.caps.includes("ws"),
    cauth: !!agents.get(m.id)?.caps.includes("cauth"),
    // Applies Settings (base prompt, skills, MCP) to the sessions it hosts.
    settings: !!agents.get(m.id)?.caps.includes("settings"),
    // Model providers the agent can run besides Claude (agent/providers): caps "provider:<id>".
    providers: (agents.get(m.id)?.caps ?? []).filter((c) => c.startsWith("provider:")).map((c) => c.slice(9)),
    models: agents.get(m.id)?.models ?? [],
    claude: claudeAuthFor(m.id),
    // Codex sign-in from the app: cap "xauth" (agent/codex-auth.mjs).
    xauth: !!agents.get(m.id)?.caps.includes("xauth"),
    codex: codexAuthFor(m.id),
    git: json<Record<string, GitRepo>>(m.git, {}),
  }));
}

/** The machine new sessions default to: config defaultMachine, else the first hosting machine online. */
export function defaultMachine(): string {
  if (config.defaultMachine) return config.defaultMachine;
  for (const [id, conn] of agents) if (conn.hosts) return id;
  return agents.keys().next().value ?? "";
}

wireSettings((msg) => {
  for (const conn of agents.values()) send(conn.ws, msg);
}, broadcast);

// Belt and braces: a socket that stops pinging without closing goes offline too.
setInterval(() => {
  const cutoff = nowMs() - config.agentTimeoutMs;
  for (const [machine, conn] of agents) {
    if (conn.lastSeen < cutoff) {
      console.log(`[agent] ${machine} timed out`);
      try {
        conn.ws.close(4001, "timeout");
      } catch {}
      agentClosed(conn);
    }
  }
}, 10_000);
