import { useEffect, useRef, useState } from "react";
import { live, type LiveEvent, type LiveStatus } from "./live";

export type { LiveEvent };

/** Subscribe to the hub's UI feed (shared socket; see live.ts). */
export function useLive(onEvent: (e: LiveEvent) => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    live.start();
    const off = live.on((e) => cb.current(e));
    return () => {
      off();
    };
  }, []);
}

/** "down" only after it has stayed down a moment, so a quick reconnect never flashes a banner. */
export function useLiveDown(graceMs = 2500): boolean {
  const [down, setDown] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = (s: LiveStatus) => {
      clearTimeout(t);
      if (s === "down") t = setTimeout(() => setDown(true), graceMs);
      else if (s === "open") setDown(false);
    };
    on(live.status);
    const off = live.onStatus(on);
    return () => {
      clearTimeout(t);
      off();
    };
  }, [graceMs]);
  return down;
}
