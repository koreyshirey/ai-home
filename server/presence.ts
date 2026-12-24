// Which devices have a live AI Home connection, so a push never goes to
// another device while the owner is on one. Rules (their):
//  - AI Home on screen on any device: no push at all. He is in the app; the
//    unread dot and the amber "asking you" carry it. (2026-11-18: pushing
//    the device in use buzzed the phone he was holding.)
//  - Otherwise, while any device has an active connection (e.g. the Mac's
//    window behind Terminal), only connected devices are pushed.
//  - None connected: every device.
//
// "Active" = the client keeps checking in (every 20 s, visible or not; a
// background tab is throttled to about once a minute). A phone app in the
// background is frozen by iOS within seconds, so it stops checking in and
// drops out; a sleeping laptop likewise. A closed tab says so on pagehide.
import type { WSContext } from "hono/ws";

const STALE_MS = 150_000;
// A visible client re-reports every 20 s. "On screen" must be this fresh: a
// phone that backgrounded without its hidden report getting out must not
// mute pushes for the full STALE_MS.
const VISIBLE_FRESH_MS = 45_000;
type Client = { visible: boolean; endpoint: string | null; device: string; at: number };
const clients = new Map<WSContext, Client>();

export function setPresence(ws: WSContext, visible: boolean, endpoint: string | null, device: string, gone = false) {
  const prev = clients.get(ws);
  if (gone) {
    if (prev) console.log(`[presence] ${prev.device} closed AI Home`);
    clients.delete(ws);
    return;
  }
  if (!prev || prev.visible !== visible) console.log(`[presence] ${device} ${prev ? "" : "connected, "}${visible ? "on screen" : "in background"}`);
  clients.set(ws, { visible, endpoint, device, at: Date.now() });
}

export function dropPresence(ws: WSContext) {
  const prev = clients.get(ws);
  if (prev) console.log(`[presence] ${prev.device} disconnected`);
  clients.delete(ws);
}

function live() {
  const now = Date.now();
  return [...clients.values()].filter((c) => now - c.at < STALE_MS);
}

/** The device showing AI Home right now, if any: then nothing is pushed. */
export function onScreenDevice(): string | null {
  const now = Date.now();
  return live().find((c) => c.visible && now - c.at < VISIBLE_FRESH_MS)?.device ?? null;
}

/** Endpoints a push may go to (empty = none), or null for all of them. */
export function pushTargets(): Set<string> | null {
  if (onScreenDevice()) return new Set();
  const on = live();
  if (!on.length) return null;
  return new Set(on.map((c) => c.endpoint).filter((e): e is string => !!e));
}

/** One line for the push log: who counts as connected right now. */
export function presenceLine() {
  const on = live();
  return `connected: ${on.map((c) => `${c.device}${c.visible ? "" : " (bg)"}${c.endpoint ? " +push" : ""}`).join(", ") || "none"}`;
}

/** For /api/presence. */
export function presenceSnapshot() {
  const now = Date.now();
  const t = pushTargets();
  return {
    clients: [...clients.values()].map((c) => ({ device: c.device, visible: c.visible, live: now - c.at < STALE_MS, push: !!c.endpoint, ageSec: Math.round((now - c.at) / 1000) })),
    targets: t ? t.size : "all",
  };
}
