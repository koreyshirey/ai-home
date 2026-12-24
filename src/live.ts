// One websocket to the hub for the whole app: machine/session broadcasts plus
// per-session live event subscriptions. Reconnects with backoff and
// re-subscribes to whatever the UI was watching.
//
// Coming back (a reconnect, or the app returning to the foreground) emits
// {t:"resync"}: whatever happened while the socket was down or the phone was
// asleep never arrived, so listeners refetch over REST, and every watched
// session is re-subscribed for a fresh snapshot (pending prompt included).

import type { TaskQueue } from "./types";

export type LiveEvent =
  | { t: "machines"; machines: unknown[] }
  | { t: "running"; machine: string; running: string[] }
  | { t: "sessions"; ids: string[] }
  | { t: "session"; id: string }
  | { t: "tasks"; idents: string[] }
  | { t: "deploys"; runs: string[] }
  | { t: "taskqueue"; queue: TaskQueue | null }
  | { t: "hstate"; id: string; machine: string; state: string; pending?: boolean; model?: string | null; mode?: string | null; slash?: unknown[]; models?: ModelInfo[]; error?: string | null; result?: unknown }
  | { t: "hosted"; machine: string; sessions: { id: string; state: string; pending: boolean }[] }
  | { t: "ev"; id: string; ev: Record<string, unknown> }
  | { t: "perm"; id: string; req: PermRequest | null }
  | { t: "snapshot"; id: string; state: string; machine: string | null; model: string | null; mode: string | null; slash: unknown[]; models?: ModelInfo[]; pending: PermRequest | null; error: string | null; buffer: Record<string, unknown>[] }
  | { t: "term.data"; termId: string; data: string }
  | { t: "term.exit"; termId: string; code: number; error?: string }
  | { t: "usage"; limits?: boolean }
  | { t: "settings"; machine?: string }
  | { t: "config" }
  | { t: "resync" };

export type LiveStatus = "connecting" | "open" | "down";

export interface ModelInfo {
  value: string;
  name: string;
  resolved?: string | null;
}

export interface PermRequest {
  reqId: string;
  toolName: string;
  input: Record<string, unknown>;
  ctx: {
    suggestions?: unknown[];
    blockedPath?: string | null;
    decisionReason?: string | null;
    title?: string | null;
    displayName?: string | null;
    description?: string | null;
    toolUseID?: string | null;
    agentID?: string | null;
    requiresUserInteraction?: boolean;
    defaultToNo?: boolean;
  };
}

type Handler = (e: LiveEvent) => void;

class Live {
  private ws: WebSocket | null = null;
  private handlers = new Set<Handler>();
  private statusHandlers = new Set<(s: LiveStatus) => void>();
  private subs = new Set<string>();
  private backoff = 1000;
  private closed = false;
  private started = false;
  private everOpen = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private hiddenAt = 0;
  status: LiveStatus = "connecting";

  start() {
    if (this.started) return;
    this.started = true;
    this.open();
    // iOS freezes a backgrounded home-screen app: its socket may be dead
    // without a close event yet, and the backoff timer may be minutes out.
    // On return, reconnect at once if it is down, and resync either way.
    const back = () => {
      if (document.visibilityState !== "visible") {
        this.hiddenAt = Date.now();
        return;
      }
      const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
      this.hiddenAt = 0;
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) this.reconnectNow();
      else if (away > 5000) this.resync();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", () => this.reconnectNow());
  }

  private setStatus(s: LiveStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const h of this.statusHandlers) h(s);
  }

  private reconnectNow() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(this.retry);
    this.backoff = 1000;
    this.open();
  }

  /** Refresh subscriptions (fresh snapshots) and tell listeners to refetch. */
  private resync() {
    if (this.ws?.readyState === WebSocket.OPEN) for (const id of this.subs) this.ws.send(JSON.stringify({ t: "sub", id }));
    for (const h of this.handlers) h({ t: "resync" });
  }

  private open() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/ui`);
    this.ws = ws;
    if (this.status !== "down") this.setStatus("connecting");
    ws.onopen = () => {
      this.backoff = 1000;
      this.setStatus("open");
      for (const id of this.subs) ws.send(JSON.stringify({ t: "sub", id }));
      if (this.everOpen) for (const h of this.handlers) h({ t: "resync" });
      this.everOpen = true;
    };
    ws.onmessage = (ev) => {
      let m: LiveEvent;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      for (const h of this.handlers) h(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closed) return;
      this.setStatus("down");
      this.retry = setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30_000);
    };
  }

  onStatus(h: (s: LiveStatus) => void) {
    this.statusHandlers.add(h);
    return () => this.statusHandlers.delete(h);
  }

  on(h: Handler) {
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }

  sub(id: string) {
    this.subs.add(id);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: "sub", id }));
  }

  unsub(id: string) {
    this.subs.delete(id);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: "unsub", id }));
  }

  /** Fire-and-forget frame to the hub (terminals). False if the socket is down. */
  send(obj: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }
}

export const live = new Live();

// Presence (server/presence.ts): while this device has AI Home connected,
// pushes go only to connected devices. Check in on (re)connect, on every
// visibility change and every 20 s, visible or not (iOS freezes a background
// app, which is how the phone drops out). Sent synchronously with a cached
// endpoint: an awaited lookup first never left a backgrounding phone.
let endpoint: string | null = null;
const device = /iPhone|iPad|iPod/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : /Mac/.test(navigator.userAgent) ? "Mac" : "a computer";
async function refreshEndpoint() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    endpoint = (await reg?.pushManager.getSubscription())?.endpoint ?? null;
  } catch {
    /* no service worker or push here */
  }
}
function sendPresence() {
  live.send({ t: "presence", visible: document.visibilityState === "visible", endpoint, device });
}
/** After notifications are turned on or off here. */
export async function announcePresence() {
  await refreshEndpoint();
  sendPresence();
}
if (typeof window !== "undefined") {
  void refreshEndpoint().then(sendPresence);
  document.addEventListener("visibilitychange", sendPresence);
  window.addEventListener("pagehide", () => live.send({ t: "presence", gone: true, device }));
  live.onStatus((st) => {
    if (st === "open") sendPresence();
  });
  setInterval(sendPresence, 20_000);
}
