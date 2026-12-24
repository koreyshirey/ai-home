// Directory listings from a machine through its agent, for the pane's file
// explorer. The agent stays inside the home directory.
import { randomUUID } from "node:crypto";
import { sendToMachine } from "./agents";

export interface FsEntry {
  name: string;
  type: "dir" | "file" | "link";
  size: number | null;
  mtime: number | null;
}

interface Pending {
  resolve: (r: { path: string; entries: FsEntry[] }) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  machine: string;
}
const pending = new Map<string, Pending>();

export function listDir(machine: string, path: string): Promise<{ path: string; entries: FsEntry[] }> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`${machine} did not answer in time`));
    }, 15_000);
    pending.set(reqId, { resolve, reject, timer, machine });
    try {
      sendToMachine(machine, { t: "fs.list", reqId, path });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(e as Error);
    }
  });
}

export function agentFsMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "fs.entries" && m.t !== "fs.error") return false;
  const p = pending.get(String(m.reqId ?? ""));
  if (!p || p.machine !== machine) return true;
  pending.delete(String(m.reqId));
  clearTimeout(p.timer);
  if (m.t === "fs.error") p.reject(new Error(String(m.error ?? "listing failed")));
  else p.resolve({ path: String(m.path ?? ""), entries: (m.entries as FsEntry[]) ?? [] });
  return true;
}

export function agentGoneFs(machine: string) {
  for (const [id, p] of pending) {
    if (p.machine !== machine) continue;
    pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`${machine} disconnected`));
  }
}
