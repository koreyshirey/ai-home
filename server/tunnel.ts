// Hub side of the agent tunnel (agent/tunnel.mjs): HTTP requests and browser
// websockets relayed to a local server on a machine, through its agent socket.
// Used for Sapling's ISL; the agent only serves ports it opened itself.
import { randomUUID } from "node:crypto";
import type { WSContext } from "hono/ws";
import { sendToMachine } from "./agents";

export interface TunnelResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface HttpPending {
  resolve: (r: TunnelResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  machine: string;
}
const httpPending = new Map<string, HttpPending>();

export function httpViaAgent(machine: string, port: number, req: { method: string; path: string; headers: Record<string, string>; body?: Buffer }, timeoutMs = 30_000): Promise<TunnelResponse> {
  return new Promise((resolve, reject) => {
    const reqId = randomUUID();
    const timer = setTimeout(() => {
      httpPending.delete(reqId);
      reject(new Error(`${machine} did not answer in time`));
    }, timeoutMs);
    httpPending.set(reqId, { resolve, reject, timer, machine });
    try {
      sendToMachine(machine, { t: "http.req", reqId, port, method: req.method, path: req.path, headers: req.headers, body: req.body ? req.body.toString("base64") : undefined });
    } catch (e) {
      clearTimeout(timer);
      httpPending.delete(reqId);
      reject(e as Error);
    }
  });
}

interface Relay {
  ws: WSContext;
  machine: string;
  opened: boolean;
  queue: (string | Uint8Array)[];
}
const relays = new Map<string, Relay>();

/** Browser socket arrived: open the matching socket on the machine. */
export function openWsViaAgent(machine: string, port: number, path: string, ws: WSContext): string {
  const wsId = randomUUID();
  relays.set(wsId, { ws, machine, opened: false, queue: [] });
  try {
    sendToMachine(machine, { t: "ws.open", wsId, port, path });
  } catch (e) {
    relays.delete(wsId);
    try {
      ws.close(1011, (e as Error).message);
    } catch {}
  }
  return wsId;
}

export function uiWsData(wsId: string, data: string | ArrayBuffer | Uint8Array) {
  const r = relays.get(wsId);
  if (!r) return;
  const frame = typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer);
  if (!r.opened) return void r.queue.push(frame);
  forward(r, frame);
}

function forward(r: Relay, frame: string | Uint8Array) {
  const binary = typeof frame !== "string";
  const data = binary ? Buffer.from(frame as Uint8Array).toString("base64") : Buffer.from(frame as string, "utf8").toString("base64");
  const wsId = [...relays.entries()].find(([, v]) => v === r)?.[0];
  if (!wsId) return;
  try {
    sendToMachine(r.machine, { t: "ws.data", wsId, data, binary });
  } catch {
    relays.delete(wsId);
    try {
      r.ws.close(1011, `${r.machine} offline`);
    } catch {}
  }
}

export function uiWsClosed(wsId: string) {
  const r = relays.get(wsId);
  if (!r) return;
  relays.delete(wsId);
  try {
    sendToMachine(r.machine, { t: "ws.close", wsId, code: 1000, reason: "browser closed" });
  } catch {}
}

/** Agent → hub. Returns true if handled. */
export function agentTunnelMessage(machine: string, m: Record<string, unknown>): boolean {
  const t = String(m.t ?? "");
  if (t === "http.res" || t === "http.err") {
    const p = httpPending.get(String(m.reqId ?? ""));
    if (!p || p.machine !== machine) return true;
    httpPending.delete(String(m.reqId));
    clearTimeout(p.timer);
    if (t === "http.err") p.reject(new Error(String(m.error ?? "tunnel error")));
    else p.resolve({ status: Number(m.status ?? 502), headers: (m.headers as Record<string, string>) ?? {}, body: Buffer.from(String(m.body ?? ""), "base64") });
    return true;
  }
  if (!t.startsWith("ws.")) return false;
  const wsId = String(m.wsId ?? "");
  const r = relays.get(wsId);
  if (!r || r.machine !== machine) return true;
  if (t === "ws.opened") {
    r.opened = true;
    for (const f of r.queue.splice(0)) forward(r, f);
  } else if (t === "ws.data") {
    const buf = Buffer.from(String(m.data ?? ""), "base64");
    try {
      r.ws.send(m.binary ? new Uint8Array(buf) : buf.toString("utf8"));
    } catch {
      uiWsClosed(wsId);
    }
  } else if (t === "ws.closed") {
    relays.delete(wsId);
    try {
      r.ws.close(Number(m.code) || 1000, String(m.reason ?? ""));
    } catch {}
  }
  return true;
}

/** An agent went away: fail its requests and drop its relays. */
export function agentGoneTunnel(machine: string) {
  for (const [id, p] of httpPending) {
    if (p.machine !== machine) continue;
    httpPending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(`${machine} disconnected`));
  }
  for (const [id, r] of relays) {
    if (r.machine !== machine) continue;
    relays.delete(id);
    try {
      r.ws.close(1001, `${machine} disconnected`);
    } catch {}
  }
}
