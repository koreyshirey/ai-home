import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Session } from "./types";
import { cfg } from "./config";
import { machineSlot } from "./tokens";

/** Claude is mid-turn in this session (hosted or in a terminal). */
export function isWorking(s: Session) {
  return s.runtime_status === "busy" || s.runtime_status === "running" || s.runtime_status === "waiting";
}

/** Turn over, but a background job it started (watcher, command, subagent) is still running. */
export function onBackground(s: Session) {
  return !s.pending && !isWorking(s) && s.background > 0;
}

/** Needs you: a question/approval is pending, or a finished reply not read yet. */
export function needsYou(s: Session) {
  return s.pending || (s.unread && !isWorking(s) && !onBackground(s));
}

/**
 * Status dot, one language everywhere, each state different in colour AND
 * shape so they read apart at 8 px:
 *   amber solid        = Claude is asking you (a question or an approval)
 *   sky with a ripple  = Claude working
 *   sky dashed spinner = turn over, waiting on its own background job (not you)
 *   emerald solid      = Claude finished and you have not read it
 *   emerald hollow ring = live, read, nothing to do
 *   grey               = off
 */
export function Dot({ on, busy, wait, unread, bg, label }: { on: boolean; busy?: boolean; wait?: boolean; unread?: boolean; bg?: boolean; label?: string }) {
  const a11y = { role: label ? "img" : undefined, "aria-label": label, title: label };
  if (on && bg && !busy && !wait) {
    return <span className="inline-block w-2.5 h-2.5 rounded-full shrink-0 border-2 border-dashed border-run-400 animate-spin [animation-duration:2.5s]" {...a11y} />;
  }
  if (on && busy && !wait) {
    return (
      <span className="relative inline-flex w-2 h-2 shrink-0" {...a11y}>
        <span className="absolute inline-flex h-full w-full rounded-full bg-run-400 opacity-75 animate-ping" />
        <span className="relative inline-flex w-2 h-2 rounded-full bg-run-400" />
      </span>
    );
  }
  const cls = !on ? "bg-off-600" : wait ? "bg-need-400" : unread ? "bg-work-400 shadow-[0_0_6px] shadow-work-400/70" : "border-[1.5px] border-work-500/80";
  return <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${cls}`} {...a11y} />;
}

export function Chip({ children, onClick, active, title }: { children: ReactNode; onClick?: () => void; active?: boolean; title?: string }) {
  const cls = `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-small leading-4 border ${
    active ? "bg-amber-500/20 border-amber-500/50 text-amber-200" : "bg-zinc-800/70 border-zinc-700/60 text-zinc-300"
  } ${onClick ? "hover:border-zinc-500 cursor-pointer" : ""}`;
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} title={title}>
      {children}
    </button>
  ) : (
    <span className={cls} title={title}>
      {children}
    </span>
  );
}

// Badge classes in machinePalette order (tokens.ts): sky, orange, emerald, amber.
const BADGE = [
  "text-sky-300 border-sky-500/40 bg-sky-500/10",
  "text-orange-300 border-orange-500/40 bg-orange-500/10",
  "text-emerald-300 border-emerald-500/40 bg-emerald-500/10",
  "text-amber-300 border-amber-500/40 bg-amber-500/10",
];
export function MachineBadge({ id }: { id: string }) {
  const color = BADGE[machineSlot(id, cfg.defaultMachine)];
  return <span className={`inline-block rounded px-1.5 py-px text-meta font-medium uppercase tracking-wide border ${color}`}>{id}</span>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="h-full flex items-center justify-center text-zinc-500 text-body p-8 text-center">{children}</div>;
}

export function IconButton({ children, onClick, title, className = "", pressed }: { children: ReactNode; onClick: () => void; title: string; className?: string; pressed?: boolean }) {
  return (
    <button type="button" onClick={onClick} title={title} aria-label={title} aria-pressed={pressed} className={`tap shrink-0 rounded-md p-1.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 ${className}`}>
      {children}
    </button>
  );
}

/**
 * Sessions other than the one on screen that wait on you (App provides it):
 * how many, and a jump to the next one.
 */
export const AttentionContext = createContext<{ n: number; next: (() => void) | null }>({ n: 0, next: null });

/**
 * The ☰ that opens the sessions drawer below lg. While another session waits
 * on you, an amber "⚑ n ›" beside it opens the next one directly, without
 * the drawer (on every width: on desktop it saves scanning the list).
 */
export function NavToggle({ onClick }: { onClick: () => void }) {
  const { n, next } = useContext(AttentionContext);
  return (
    <>
      <IconButton onClick={onClick} title={n ? `sessions (${n} to review)` : "sessions"} className="lg:hidden -ml-1">
        ‹
      </IconButton>
      {n > 0 && next && (
        <button
          type="button"
          onClick={next}
          title={`open the next session to review (${n} to review)`}
          aria-label={`open the next session to review, ${n} to review`}
          className="tap group shrink-0 -mx-1 px-1"
        >
          {/* 40px to the finger, a 24px pill to the eye */}
          <span className="inline-flex items-center gap-1 rounded-full border border-need-500/50 bg-need-500/15 px-2 h-6 text-ui font-medium text-need-200 group-hover:bg-need-500/25 tabular-nums">⚑ {n} ›</span>
        </button>
      )}
    </>
  );
}

/**
 * A modal sheet: bottom-anchored on phones, centred on wider screens. Escape
 * and the backdrop close it; focus moves into it on open and back on close.
 */
export function Sheet({ title, onClose, children, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const el = box.current;
    if (el && !el.contains(document.activeElement)) (el.querySelector<HTMLElement>("[autofocus],textarea,input,select,button") ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/60 p-3" onClick={onClose}>
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className={`w-full ${wide ? "max-w-2xl" : "max-w-lg"} max-h-full overflow-y-auto rounded-2xl border border-zinc-800 bg-panel p-4 space-y-3 safe-bottom outline-none`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2">
          <div className="font-medium min-w-0 truncate">{title}</div>
          <button type="button" className="tap ml-auto -mr-1 rounded-md px-1.5 text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800 text-body" onClick={onClose} aria-label="close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type Toast = { id: number; text: string; tone: "info" | "error"; action?: { label: string; run: () => void } };
const toastSubs = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];
let toastId = 0;
function emitToasts() {
  for (const s of toastSubs) s(toasts);
}
/** A short note under the header in place of alert(); errors stay longer. */
export function toast(text: string, opts: { tone?: "info" | "error"; action?: Toast["action"]; ms?: number } = {}) {
  const t: Toast = { id: ++toastId, text, tone: opts.tone ?? "info", action: opts.action };
  toasts = [...toasts.slice(-2), t];
  emitToasts();
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    emitToasts();
  }, opts.ms ?? (t.tone === "error" ? 8000 : 4000));
}

export function Toaster() {
  const [list, setList] = useState<Toast[]>(toasts);
  useEffect(() => {
    toastSubs.add(setList);
    return () => {
      toastSubs.delete(setList);
    };
  }, []);
  if (!list.length) return null;
  return (
    <div className="fixed inset-x-0 top-24 z-50 pointer-events-none flex flex-col items-center gap-2 px-3" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`pointer-events-auto max-w-md w-full sm:w-auto rounded-xl border px-3 py-2 text-body shadow-xl flex items-center gap-3 ${t.tone === "error" ? "border-red-900/70 bg-bad-wash text-red-200" : "border-zinc-700 bg-raised text-zinc-200"}`}>
          <span className="flex-1 break-words">{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="tap shrink-0 font-medium text-amber-300 hover:text-amber-200"
              onClick={() => {
                t.action!.run();
                toasts = toasts.filter((x) => x.id !== t.id);
                emitToasts();
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
