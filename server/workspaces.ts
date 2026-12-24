// Workspaces (the design notes, optional): per-session git
// worktrees under <session folder>/.ws/<id>/<repo> on a machine, managed by
// that machine's `ws` tool. The hub never touches the files; it asks the agent
// to run `ws <args>` and relays the result. Request/response over the agent
// socket, the same shape as summarize.ts.
import { randomUUID } from "node:crypto";
import { sendToMachine, machineCaps } from "./agents";

export interface WsxResult {
  code: number;
  stdout: string;
  stderr: string;
}
interface Pending {
  resolve: (r: WsxResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  machine: string;
}
const pending = new Map<string, Pending>();

export const WS_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function machineHasWs(machine: string): boolean {
  return machineCaps(machine).includes("ws");
}

/** Run `ws <args>` on `machine`. Land can take minutes (lint + pre-receive), hence the long default. */
export function wsx(machine: string, args: string[], timeoutMs = 15 * 60_000): Promise<WsxResult> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`${machine}: ws ${args[0]} timed out`));
    }, timeoutMs);
    pending.set(reqId, { resolve, reject, timer, machine });
    try {
      sendToMachine(machine, { t: "wsx", reqId, args });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(e as Error);
    }
  });
}

export function agentWsxMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "wsx.res") return false;
  const p = pending.get(String(m.reqId ?? ""));
  if (!p || p.machine !== machine) return true;
  pending.delete(String(m.reqId));
  clearTimeout(p.timer);
  p.resolve({ code: Number(m.code ?? 1), stdout: String(m.stdout ?? ""), stderr: String(m.stderr ?? "") });
  return true;
}

export function agentGoneWsx(machine: string) {
  for (const [id, p] of pending) {
    if (p.machine !== machine) continue;
    pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`${machine} disconnected`));
  }
}

/** A workspace id for a new session: slug of the title plus 4 random chars, so two machines never collide. */
export function newWorkspaceId(title: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 34).replace(/-+$/, "") || "ws";
  return `${base}-${randomUUID().replace(/-/g, "").slice(0, 4)}`;
}

export interface SessionWorkspace {
  id: string;
  title: string;
  machine: string;
}

export function parseWorkspace(raw: string | null | undefined): SessionWorkspace | null {
  if (!raw) return null;
  try {
    const w = JSON.parse(raw);
    return w && typeof w.id === "string" && WS_ID_RE.test(w.id) ? { id: w.id, title: String(w.title ?? w.id), machine: String(w.machine ?? "") } : null;
  } catch {
    return null;
  }
}
