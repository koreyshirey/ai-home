// On-demand file fetch from a machine through its agent, cached as a blob.
import { randomUUID } from "node:crypto";
import { sendToMachine } from "./agents";
import { storeBlob } from "./artifacts";

interface Pending {
  resolve: (r: { data: Buffer; mtime: number | null }) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, Pending>();

export function fetchFile(machine: string, path: string, timeoutMs = 20_000): Promise<{ sha: string; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      reject(new Error(`${machine} did not answer in time`));
    }, timeoutMs);
    pending.set(reqId, {
      resolve: ({ data, mtime }) => resolve({ sha: storeBlob(data, path, machine, mtime), data }),
      reject,
      timer,
    });
    try {
      sendToMachine(machine, { t: "file.read", reqId, path });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(reqId);
      reject(e as Error);
    }
  });
}

/** Agent → hub. Returns true if handled. */
export function agentFileMessage(m: Record<string, unknown>): boolean {
  if (m.t !== "file.data" && m.t !== "file.error") return false;
  const p = pending.get(String(m.reqId ?? ""));
  if (!p) return true;
  pending.delete(String(m.reqId));
  clearTimeout(p.timer);
  if (m.t === "file.error") p.reject(new Error(String(m.error ?? "read failed")));
  else p.resolve({ data: Buffer.from(String(m.data ?? ""), "base64"), mtime: typeof m.mtime === "number" ? m.mtime : null });
  return true;
}
