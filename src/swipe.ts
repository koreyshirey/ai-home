import { useEffect, useRef, type RefObject } from "react";

/**
 * Phone gestures for the two drawers (below lg only):
 *   sessions drawer closed: swipe right opens it, following the finger
 *   sessions drawer open:   swipe left closes it, following the finger
 *   inspector open:         swipe right closes it
 *   nothing open:           swipe left opens the inspector (session page only)
 *
 * A swipe never starts in a field, the terminal, an open sheet, over a text
 * selection, or inside something that can still scroll sideways in that
 * direction (code blocks, tables): those keep their own horizontal gesture.
 */
interface Opts {
  navOpen: boolean;
  setNavOpen: (v: boolean) => void;
  /** The sessions list is the screen itself (phone, nothing open): no gesture moves it. */
  navPinned?: boolean;
  aside: RefObject<HTMLElement | null>;
  backdrop: RefObject<HTMLElement | null>;
  inspectorOpen: boolean;
  /** null when no session is open (no inspector to show). */
  setInspector: ((open: boolean) => void) | null;
}

const LOCK = 10; // px of travel before the axis is decided
const FLICK = 0.35; // px/ms: a flick this fast decides on its own
const INSPECTOR_MIN = 70; // px of travel for the (non-following) inspector swipe

type Mode = null | "none" | "nav" | "inspector";

export function useDrawerSwipe(opts: Opts) {
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    const wide = matchMedia("(min-width: 1024px)");
    let st: { x: number; y: number; target: Element; mode: Mode; opening: boolean; width: number; tr: number; lastX: number; lastT: number; vx: number } | null = null;

    const reset = () => {
      const a = ref.current.aside.current;
      const b = ref.current.backdrop.current;
      if (a) {
        a.style.transition = "";
        a.style.transform = "";
      }
      if (b) {
        b.style.transition = "";
        b.style.opacity = "";
        b.style.pointerEvents = "";
      }
    };

    const onStart = (e: TouchEvent) => {
      st = null;
      if (wide.matches || e.touches.length !== 1) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const target = e.target as Element | null;
      if (!target || target.closest?.("input, textarea, select, [contenteditable=true], .xterm, [data-noswipe]")) return;
      const sel = getSelection();
      if (sel && !sel.isCollapsed) return;
      if (ref.current.navPinned) return;
      const p = e.touches[0];
      st = { x: p.clientX, y: p.clientY, target, mode: null, opening: false, width: 300, tr: 0, lastX: p.clientX, lastT: e.timeStamp, vx: 0 };
    };

    const onMove = (e: TouchEvent) => {
      if (!st || st.mode === "none") return;
      const p = e.touches[0];
      const dx = p.clientX - st.x;
      const dy = p.clientY - st.y;
      const dt = e.timeStamp - st.lastT;
      if (dt > 0) st.vx = 0.6 * ((p.clientX - st.lastX) / dt) + 0.4 * st.vx;
      st.lastX = p.clientX;
      st.lastT = e.timeStamp;

      if (st.mode === null) {
        if (Math.abs(dx) < LOCK && Math.abs(dy) < LOCK) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.5 || canScrollX(st.target, dx)) {
          st.mode = "none";
          return;
        }
        const o = ref.current;
        if (o.navOpen) st.mode = dx < 0 ? "nav" : "none";
        else if (o.inspectorOpen) st.mode = dx > 0 && o.setInspector ? "inspector" : "none";
        else if (dx > 0) st.mode = "nav";
        else st.mode = o.setInspector ? "inspector" : "none";
        if (st.mode === "nav") {
          const a = o.aside.current;
          st.opening = !o.navOpen;
          st.width = a?.offsetWidth || 300;
          if (a) a.style.transition = "none";
          if (o.backdrop.current) {
            o.backdrop.current.style.transition = "none";
            o.backdrop.current.style.pointerEvents = "none";
          }
          // Measure from here so the drawer does not jump by the lock distance.
          st.x = p.clientX;
        }
        if (st.mode === "none") return;
      }

      if (e.cancelable) e.preventDefault();
      if (st.mode !== "nav") return;
      const move = p.clientX - st.x;
      st.tr = st.opening ? Math.min(0, Math.max(-st.width, -st.width + move)) : Math.min(0, Math.max(-st.width, move));
      const a = ref.current.aside.current;
      const b = ref.current.backdrop.current;
      if (a) a.style.transform = `translateX(${st.tr}px)`;
      if (b) b.style.opacity = String((st.width + st.tr) / st.width);
    };

    const onEnd = (e: TouchEvent) => {
      const s = st;
      st = null;
      if (!s || !s.mode || s.mode === "none") return;
      const o = ref.current;
      if (e.type === "touchcancel") {
        reset();
        return;
      }
      if (s.mode === "nav") {
        const progress = (s.width + s.tr) / s.width;
        const open = s.vx > FLICK ? true : s.vx < -FLICK ? false : progress > 0.5;
        reset();
        if (open !== o.navOpen) o.setNavOpen(open);
        return;
      }
      const dx = (e.changedTouches[0]?.clientX ?? s.lastX) - s.x;
      if (Math.abs(dx) > INSPECTOR_MIN || Math.abs(s.vx) > FLICK) o.setInspector?.(dx < 0);
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
      reset();
    };
  }, []);
}

/** Whether something between the touch and the page can still scroll sideways the way the finger is going. */
function canScrollX(el: Element | null, dx: number): boolean {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    if (n.scrollWidth <= n.clientWidth + 1) continue;
    const ox = getComputedStyle(n).overflowX;
    if (ox !== "auto" && ox !== "scroll") continue;
    // Finger right = content moves right = needs room on the left.
    if (dx > 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1) return true;
  }
  return false;
}
