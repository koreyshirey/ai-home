// The hub has no API key (section 6): a summary is one Haiku call made by an
// agent on its machine's Max login. Request/response over the agent socket.
import { randomUUID } from "node:crypto";
import { sendToMachine, connectedMachines, machineCaps } from "./agents";

interface Pending {
  resolve: (s: string) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  machine: string;
}
const pending = new Map<string, Pending>();

/** An online machine whose agent can summarize, or null. */
export function summarizer(): string | null {
  return connectedMachines().find((m) => machineCaps(m).includes("summarize")) ?? null;
}

export function summarizeViaAgent(machine: string, text: string, timeoutMs = 180_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`${machine} did not summarize in time`));
    }, timeoutMs);
    pending.set(reqId, { resolve, reject, timer, machine });
    try {
      sendToMachine(machine, { t: "summarize", reqId, text });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(e as Error);
    }
  });
}

export function agentSummaryMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "summary") return false;
  const p = pending.get(String(m.reqId ?? ""));
  if (!p || p.machine !== machine) return true;
  pending.delete(String(m.reqId));
  clearTimeout(p.timer);
  if (m.ok) p.resolve(String(m.text ?? ""));
  else p.reject(new Error(String(m.error ?? "summary failed")));
  return true;
}

export function agentGoneSummaries(machine: string) {
  for (const [id, p] of pending) {
    if (p.machine !== machine) continue;
    pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`${machine} disconnected`));
  }
}
