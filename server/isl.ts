// Sapling's Interactive Smartlog in the pane: the agent runs `sl web` on its
// machine (one server per machine, --persist, cwd chosen per connection) and
// the hub serves it on its own vhost through the tunnel. A grant ties that
// vhost's cookie to the machine; ISL's own token guards its websocket.
import { randomUUID } from "node:crypto";
import { sendToMachine } from "./agents";

export interface IslInfo {
  port: number;
  token: string;
  at: number;
}

const info = new Map<string, IslInfo>();
interface Pending {
  resolve: (r: IslInfo & { reused: boolean }) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  machine: string;
}
const pending = new Map<string, Pending>();

/** Ask the machine for its ISL server (started or reused), for this repo. */
export function ensureIsl(machine: string, cwd: string | null): Promise<IslInfo & { reused: boolean }> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`${machine} did not start ISL in time`));
    }, 75_000);
    pending.set(reqId, { resolve, reject, timer, machine });
    try {
      sendToMachine(machine, { t: "isl.start", reqId, cwd });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(e as Error);
    }
  });
}

export function islInfo(machine: string): IslInfo | null {
  return info.get(machine) ?? null;
}

export function agentIslMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "isl.info") return false;
  const p = pending.get(String(m.reqId ?? ""));
  if (!p || p.machine !== machine) return true;
  pending.delete(String(m.reqId));
  clearTimeout(p.timer);
  if (!m.ok) {
    p.reject(new Error(String(m.error ?? "ISL did not start")));
    return true;
  }
  const i: IslInfo = { port: Number(m.port), token: String(m.token ?? ""), at: Date.now() };
  info.set(machine, i);
  p.resolve({ ...i, reused: !!m.reused });
  return true;
}

export function agentGoneIsl(machine: string) {
  info.delete(machine);
  for (const [id, p] of pending) {
    if (p.machine !== machine) continue;
    pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`${machine} disconnected`));
  }
}

// ── grants: the ISL vhost's cookie → machine ──────────────────────────────
const GRANT_TTL = 12 * 3600_000;
const grants = new Map<string, { machine: string; exp: number }>();

export function newGrant(machine: string): string {
  for (const [g, v] of grants) if (v.exp < Date.now()) grants.delete(g);
  const g = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  grants.set(g, { machine, exp: Date.now() + GRANT_TTL });
  return g;
}

export function grantMachine(g: string | undefined): string | null {
  if (!g) return null;
  const v = grants.get(g);
  if (!v) return null;
  if (v.exp < Date.now()) {
    grants.delete(g);
    return null;
  }
  return v.machine;
}
