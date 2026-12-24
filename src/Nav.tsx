import React, { useEffect, useMemo, useRef, useState } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { api, fmtAgo } from "./api";
import { announcePresence } from "./live";
import type { Filters, Overview, Session } from "./types";
import { Chip, Dot, MachineBadge, isWorking, needsYou, onBackground, toast } from "./ui";
import { Snippet } from "./Markdown";
import { claudeLoginBroken } from "./ClaudeLogin";
import { useDeploysActive } from "./Deploys";
import { cfg } from "./config";

interface Props {
  overview: Overview | null;
  current: string | null;
  onOpen: (id: string) => void;
  onNew: (machine: string) => void;
  onClaudeLogin: (machine: string) => void;
  onGallery: () => void;
  onCommits: () => void;
  onUsage: () => void;
  onApps: () => void;
  onSettings: () => void;
  onTasks: () => void;
  onDeploys: () => void;
  onSchedules: () => void;
  /** Desktop: fold the panel away to give the chat the width (App remembers it). */
  onCollapse?: () => void;
  /** Phone: the list is a full screen over the open session or page; this goes back to it. */
  onClose?: () => void;
  refreshKey: number;
}

interface Query {
  q: string;
  machine?: string;
  repo?: string;
  effort?: string;
  tag?: string;
}

export function Nav({ overview, current, onOpen, onNew, onClaudeLogin, onGallery, onCommits, onUsage, onApps, onSettings, onTasks, onDeploys, onSchedules, onCollapse, onClose, refreshKey }: Props) {
  const [query, setQuery] = useState<Query>({ q: "" });
  const deploying = useDeploysActive();
  const [debounced, setDebounced] = useState("");
  const [archive, setArchive] = useState<Session[]>([]);
  const [filters, setFilters] = useState<Filters | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  // Tags hidden on this device: their sessions drop out of the machines list and the archive.
  const [hidden, setHidden] = useHiddenTags();
  const hiddenKey = hidden.join(",");
  const [showHide, setShowHide] = useState(false);
  const [loading, setLoading] = useState(false);
  // The Archive section folds away; remembered per device like the nav panel.
  const [archiveOpen, setArchiveOpen] = useState(() => localStorage.getItem("aihome.archive") !== "collapsed");
  function toggleArchive() {
    setArchiveOpen((v) => {
      localStorage.setItem("aihome.archive", v ? "collapsed" : "open");
      return !v;
    });
  }

  // ⌘K / Ctrl+K (App): open the archive and put the cursor in its search.
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const on = () => {
      setArchiveOpen(true);
      localStorage.setItem("aihome.archive", "open");
      setTimeout(() => search.current?.focus(), 30);
    };
    window.addEventListener("aihome:search", on);
    return () => window.removeEventListener("aihome:search", on);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.q), 250);
    return () => clearTimeout(t);
  }, [query.q]);

  useEffect(() => {
    if (!archiveOpen) return;
    let dead = false;
    setLoading(true);
    api
      .sessions({ status: "archived", q: debounced, machine: query.machine, repo: query.repo, effort: query.effort, tag: query.tag, hide: hiddenKey, limit: 150 })
      .then((r) => !dead && setArchive(r.sessions))
      .finally(() => !dead && setLoading(false));
    return () => {
      dead = true;
    };
  }, [archiveOpen, debounced, query.machine, query.repo, query.effort, query.tag, hiddenKey, refreshKey]);

  useEffect(() => {
    api.filters().then(setFilters).catch(() => {});
  }, [refreshKey]);

  const [held, holdHandlers] = useHold();
  const fresh = useMemo(() => activeByMachine(overview, hidden), [overview, hidden]);
  const byMachine = useHeldOrder(fresh, held);
  const hiddenActive = (overview?.active ?? []).filter((s) => isHidden(s, hidden)).length;
  const tagOptions = [...(filters?.tags ?? []), ...hidden.filter((t) => !filters?.tags.some((f) => f.v === t)).map((v) => ({ v, n: 0 }))];
  const toggleHidden = (t: string) => setHidden(hidden.includes(t) ? hidden.filter((x) => x !== t) : [...hidden, t]);

  // Select mode: tick active sessions and archive them together. "select" by
  // Machines, or long-press a row (a phone has no hover Archive button).
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const shownActive = [...byMachine.values()].flat();
  const startSelect = (sid?: string) => {
    setSelecting(true);
    setPicked(new Set(sid ? [sid] : []));
  };
  const endSelect = () => {
    setSelecting(false);
    setPicked(new Set());
  };
  const togglePick = (sid: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(sid)) n.delete(sid);
      else n.add(sid);
      return n;
    });
  const pickedShown = shownActive.filter((s) => picked.has(s.id));
  const allPicked = shownActive.length > 0 && pickedShown.length === shownActive.length;
  async function archivePicked() {
    if (!pickedShown.length || bulkBusy) return;
    setBulkBusy(true);
    let failed = 0;
    for (const s of pickedShown) {
      try {
        if (s.runtime !== "none") await api.stop(s.id).catch(() => {});
        await api.archive(s.id);
      } catch {
        failed++;
      }
    }
    const done = pickedShown.length - failed;
    setBulkBusy(false);
    endSelect();
    toast(failed ? `Archived ${done}; ${failed} failed` : `Archived ${done} session${done === 1 ? "" : "s"}`, failed ? { tone: "error" } : undefined);
  }
  const rowSelect = (s: Session) => ({ on: selecting, picked: picked.has(s.id), toggle: () => togglePick(s.id), start: () => startSelect(s.id) });

  const machines = overview?.machines ?? [];
  const activeFilters = [query.machine, query.repo, query.effort, query.tag].filter(Boolean).length;
  // Header "+ New": the open session's machine when it can host, else the first that can.
  const hosting = machines.filter((m) => m.online && m.hosts);
  const curMachine = overview?.active.find((s) => s.id === current)?.machine;
  const newOn = hosting.find((m) => m.id === curMachine)?.id ?? hosting[0]?.id;

  return (
    <div className="h-full flex flex-col">
      <div className="px-3 pt-2.5 pb-2 flex items-center gap-2 border-b border-zinc-800/80">
        <img src="/icon.svg" alt="" className="w-6 h-6 rounded-md" />
        <span className="font-semibold tracking-tight">AI Home</span>
        {newOn && (
          <button type="button" onClick={() => onNew(newOn)} title={`new session (${newOn}; the machine can be changed in the sheet)`} className="ml-auto tap px-2 h-7 rounded text-ui text-amber-300/90 hover:text-amber-200 hover:bg-zinc-800 [@media(pointer:coarse)]:h-9">
            + New
          </button>
        )}
        {onClose && (
          <button type="button" onClick={onClose} title="back to where you were" aria-label="close the sessions list" className={`${newOn ? "" : "ml-auto"} lg:hidden tap inline-flex items-center justify-center w-9 h-9 rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800`}>
            ✕
          </button>
        )}
        {onCollapse && (
          <button type="button" onClick={onCollapse} title="collapse the sessions panel" className={`${newOn ? "" : "ml-auto"} hidden lg:inline-flex items-center justify-center w-7 h-7 rounded text-zinc-500 hover:text-zinc-100 hover:bg-zinc-800`}>
            ◂
          </button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin" {...holdHandlers}>
        {/* Machines */}
        <div className="px-3 pt-3 pb-1 flex items-center text-small uppercase tracking-wider text-zinc-500">
          <span>Machines</span>
          {shownActive.length > 0 && (
            <button type="button" className={`ml-auto mr-3 tap normal-case tracking-normal ${selecting ? "text-amber-300" : "text-zinc-500 hover:text-zinc-300"}`} onClick={() => (selecting ? endSelect() : startSelect())} title="Select sessions to archive (or long-press one)">
              {selecting ? "done" : "select"}
            </button>
          )}
          <button
            type="button"
            className={`${shownActive.length > 0 ? "" : "ml-auto"} tap normal-case tracking-normal ${hidden.length ? "text-amber-300" : "text-zinc-500 hover:text-zinc-300"}`}
            onClick={() => setShowHide((v) => !v)}
            aria-expanded={showHide}
            title="Hide sessions by tag, here and in the archive (this device)"
          >
            {hidden.length ? `hiding ${hidden.join(", ")}${hiddenActive ? ` · ${hiddenActive}` : ""}` : "hide tags"}
          </button>
        </div>
        {showHide && (
          <div className="px-3 pb-2 flex flex-wrap gap-1 items-center">
            {tagOptions.length === 0 && <span className="text-ui text-zinc-500">No session has a tag yet. Add one in a session's details (⌄ → tags); new sessions a tool starts carry its name.</span>}
            {tagOptions.slice(0, 24).map((t) => (
              <Chip key={t.v} active={hidden.includes(t.v)} onClick={() => toggleHidden(t.v)} title={hidden.includes(t.v) ? `hidden: tap to show${t.n ? ` (${t.n} sessions)` : ""}` : `tap to hide${t.n ? ` ${t.n} sessions` : ""}`}>
                {hidden.includes(t.v) ? <s>{t.v}</s> : t.v}
              </Chip>
            ))}
          </div>
        )}
        {machines.length === 0 && <div className="px-3 py-2 text-ui text-zinc-500">No agent has connected yet.</div>}
        {machines.map((m) => {
          const list = byMachine.get(m.id) ?? [];
          return (
            <div key={m.id} className="mb-2">
              <div className="px-3 py-1.5 flex items-center gap-2 text-body">
                <Dot on={!!m.online} />
                <span className="font-medium">{m.id}</span>
                {!!m.online && m.cauth && (
                  <button
                    type="button"
                    onClick={() => onClaudeLogin(m.id)}
                    title="Claude Code login on this machine"
                    className={`tap ${claudeLoginBroken(m) ? "text-small px-1.5 rounded bg-red-500/20 text-red-300 hover:bg-red-500/30" : "text-small text-zinc-500 hover:text-zinc-300"}`}
                  >
                    {!claudeLoginBroken(m) ? "login" : m.claude?.authMethod === "none" && !m.claude?.broken ? "sign in to Claude" : "login expired"}
                  </button>
                )}
                <span className="text-small text-zinc-500 ml-auto">{m.online ? "online" : m.last_seen ? `seen ${fmtAgo(m.last_seen)}` : "never seen"}</span>
              </div>
              {list.length === 0 && <div className="px-3 pl-7 py-1 text-ui text-zinc-500">no active sessions</div>}
              {list.map((s) => (
                <SessionRow key={s.id} s={s} active={s.id === current} onOpen={onOpen} showMachine={false} select={rowSelect(s)} />
              ))}
              {!!m.online && !!m.hosts && (
                <button type="button" onClick={() => onNew(m.id)} className="w-full text-left px-3 pl-7 py-1.5 text-ui text-amber-300/90 hover:bg-zinc-800/60 [@media(pointer:coarse)]:py-2.5">
                  + New session
                </button>
              )}
            </div>
          );
        })}
        {/* Active sessions on machines the hub has not heard from (should be rare) */}
        {[...byMachine.keys()]
          .filter((k) => !machines.some((m) => m.id === k))
          .map((k) => (
            <div key={k} className="mb-2">
              <div className="px-3 py-1.5 flex items-center gap-2 text-body">
                <Dot on={false} />
                <span className="font-medium">{k}</span>
              </div>
              {byMachine.get(k)!.map((s) => (
                <SessionRow key={s.id} s={s} active={s.id === current} onOpen={onOpen} showMachine={false} select={rowSelect(s)} />
              ))}
            </div>
          ))}

        {/* Archive */}
        <div className="px-3 pt-4 pb-1 flex items-center text-small uppercase tracking-wider text-zinc-500">
          <button type="button" onClick={toggleArchive} aria-expanded={archiveOpen} title={archiveOpen ? "Collapse the archive" : "Expand the archive"} className="flex items-center gap-1 uppercase tracking-wider hover:text-zinc-300">
            <span className={`inline-block w-2.5 text-meta transition-transform ${archiveOpen ? "rotate-90" : ""}`}>▸</span>
            <span>Archive</span>
            <span className="text-zinc-600">{overview?.counts.archived ?? ""}</span>
          </button>
          {archiveOpen && (
            <button type="button" className={`ml-auto normal-case tracking-normal ${activeFilters ? "text-amber-300" : "text-zinc-500 hover:text-zinc-300"}`} onClick={() => setShowFilters((v) => !v)}>
              filters{activeFilters ? ` · ${activeFilters}` : ""}
            </button>
          )}
        </div>
        {archiveOpen && (
          <>
            <div className="px-3 pb-2">
              <input
                ref={search}
                aria-label="Search every session"
                className="inp text-body"
                placeholder="Search every session…"
                value={query.q}
                onChange={(e) => setQuery({ ...query, q: e.target.value })}
                type="search"
              />
            </div>
            {showFilters && filters && (
              <div className="px-3 pb-2 space-y-2">
                <FilterRow label="machine" items={filters.machines.map((m) => ({ v: m, n: 0 }))} value={query.machine} onChange={(v) => setQuery({ ...query, machine: v })} />
                <FilterRow label="effort" items={filters.efforts} value={query.effort} onChange={(v) => setQuery({ ...query, effort: v })} />
                <FilterRow label="repo" items={filters.repos} value={query.repo} onChange={(v) => setQuery({ ...query, repo: v })} />
                {filters.tags.length > 0 && <FilterRow label="tag" items={filters.tags} value={query.tag} onChange={(v) => setQuery({ ...query, tag: v })} />}
              </div>
            )}
            {loading && archive.length === 0 && <div className="px-3 py-2 text-ui text-zinc-500">Loading…</div>}
            {!loading && archive.length === 0 && <div className="px-3 py-2 text-ui text-zinc-500">{debounced || activeFilters ? "No matches." : "Nothing archived yet."}</div>}
            {archive.map((s) => (
              <SessionRow key={s.id} s={s} active={s.id === current} onOpen={onOpen} showMachine />
            ))}
          </>
        )}
      </div>
      {selecting && (
        <div className="border-t border-zinc-800/80 px-3 py-2 flex items-center gap-2 text-ui bg-panel">
          <span className="text-zinc-300">{pickedShown.length} selected</span>
          <button type="button" className="tap px-2 text-zinc-400 hover:text-zinc-100" onClick={() => setPicked(new Set(allPicked ? [] : shownActive.map((s) => s.id)))}>
            {allPicked ? "none" : "all"}
          </button>
          <button type="button" className="ml-auto btn !py-1 !px-3" onClick={endSelect} disabled={bulkBusy}>
            Cancel
          </button>
          <button type="button" className="btn-primary !py-1 !px-3" onClick={() => void archivePicked()} disabled={!pickedShown.length || bulkBusy}>
            {bulkBusy ? "Archiving…" : `Archive${pickedShown.length ? ` ${pickedShown.length}` : ""}`}
          </button>
        </div>
      )}
      <div className={`border-t border-zinc-800/80 px-3 py-1.5 text-small text-zinc-500 space-y-1 ${selecting ? "hidden" : ""}`}>
        <div className="flex items-center gap-x-3 gap-y-0.5 flex-wrap [&>button]:whitespace-nowrap [&>button]:tap [&>button]:!justify-start">
          {cfg.features.tasks && (
            <button type="button" className="hover:text-zinc-300" onClick={onTasks}>
              tasks
            </button>
          )}
          <button type="button" className="hover:text-zinc-300" onClick={onGallery}>
            artifacts
          </button>
          {cfg.features.git && (
            <button type="button" className="hover:text-zinc-300" onClick={onCommits}>
              commits
            </button>
          )}
          {cfg.features.deploys && (
            <button type="button" className="hover:text-zinc-300" onClick={onDeploys} title="deploys (d)">
              deploys{deploying && <span className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse align-middle" />}
            </button>
          )}
          {cfg.features.schedules && (
            <button type="button" className="hover:text-zinc-300" onClick={onSchedules} title="when agents may not run templates">
              schedules
            </button>
          )}
          <button type="button" className="hover:text-zinc-300" onClick={onUsage}>
            usage
          </button>
          <button type="button" className="hover:text-zinc-300" onClick={onApps} title="sessions other tools run through AI Home (admin)">
            apps
          </button>
          <button type="button" className="hover:text-zinc-300" onClick={onSettings} title="base prompt, skills, MCP servers, plugins (,)">
            settings
          </button>
          {/* keyboards only: a phone has no use for the list */}
          <button type="button" className="hover:text-zinc-300 [@media(pointer:coarse)]:hidden" title="keyboard shortcuts (?)" onClick={() => window.dispatchEvent(new CustomEvent("aihome:keys"))}>
            keys
          </button>
          <PushToggle />
          <button type="button" className="hover:text-zinc-300" title="Register this device's passkey (Face ID / Touch ID)" onClick={addPasskey}>
            add passkey
          </button>
          <button type="button" className="hover:text-zinc-300" onClick={() => api.logout().then(() => location.reload())}>
            sign out
          </button>
        </div>
        <div className="text-meta text-zinc-500 truncate">AI Home · build {__COMMIT__} · {__BUILD__}</div>
      </div>
    </div>
  );
}

function b64ToBytes(b64: string) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
}

/** Notifications toggle: a turn finished, or a session waits on you. iOS needs the home-screen app. */
function PushToggle() {
  const [state, setState] = useState<"checking" | "unsupported" | "off" | "on" | "denied">("checking");
  useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return setState("unsupported");
    if (Notification.permission === "denied") return setState("denied");
    navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then((sub) => setState(sub ? "on" : "off")).catch(() => setState("off"));
  }, []);
  async function toggle() {
    try {
      const reg = await navigator.serviceWorker.ready;
      if (state === "on") {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api.pushUnsubscribe(sub.endpoint);
          await sub.unsubscribe();
        }
        setState("off");
        void announcePresence();
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return setState(perm === "denied" ? "denied" : "off");
      const { publicKey } = await api.pushVapid();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      await api.pushSubscribe(sub.toJSON());
      setState("on");
      void announcePresence();
      await api.pushTest();
    } catch (e) {
      toast(`Notifications: ${(e as Error).message}`, { tone: "error" });
    }
  }
  if (state === "unsupported") return null;
  return (
    <button type="button" className={`hover:text-zinc-300 ${state === "on" ? "text-emerald-400/90" : ""}`} onClick={toggle} title={state === "denied" ? "Notifications are blocked for this site in the browser settings" : state === "on" ? "Notifications on: tap to turn off" : "Notify me when a turn finishes or a session waits on me (on iPhone: from the home-screen app)"}>
      {state === "on" ? "notifications on" : state === "denied" ? "notifications blocked" : "notifications off"}
    </button>
  );
}

async function addPasskey() {
  try {
    const { ceremonyId, options } = await api.passkeyRegisterOptions();
    const response = await startRegistration({ optionsJSON: options as never });
    await api.passkeyRegisterVerify({ ceremonyId, response });
    toast("Passkey added. Next sign-in offers it automatically.");
  } catch (e) {
    if ((e as Error).name !== "NotAllowedError") toast(`Passkey not added: ${(e as Error).message}`, { tone: "error" });
  }
}

function FilterRow({ label, items, value, onChange }: { label: string; items: { v: string; n: number }[]; value?: string; onChange: (v?: string) => void }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-1 items-center">
      <span className="text-meta uppercase tracking-wider text-zinc-600 w-12">{label}</span>
      {items.slice(0, 12).map((it) => (
        <Chip key={it.v} active={value === it.v} onClick={() => onChange(value === it.v ? undefined : it.v)} title={it.n ? `${it.n} sessions` : undefined}>
          {it.v}
        </Chip>
      ))}
    </div>
  );
}

interface RowSelect {
  on: boolean;
  picked: boolean;
  toggle: () => void;
  /** Long-press: enter select mode with this row ticked. */
  start: () => void;
}

const LONG_PRESS_MS = 450;
const SWIPE_COMMIT = 0.4; // share of the row's width a left swipe must pass to archive
const SWIPE_FLICK = 0.5; // px/ms leftward: a flick this fast archives on its own

function SessionRow({ s, active, onOpen, showMachine, select }: { s: Session; active: boolean; onOpen: (id: string) => void; showMachine: boolean; select?: RowSelect }) {
  const live = s.runtime !== "none";
  // Long-press (touch or pen) starts select mode; the click that follows the press is swallowed.
  const press = useRef<{ t: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const longFired = useRef(false);
  useEffect(() => () => clearTimeout(press.current?.t), []);
  const cancelPress = () => {
    clearTimeout(press.current?.t);
    press.current = null;
  };
  const busy = isWorking(s);
  const bg = onBackground(s);
  const unread = s.unread && !busy && !s.pending && !bg;
  const [archiving, setArchiving] = useState(false);
  // One-click archive on hover, same as the session header's Archive: stop a
  // live runtime first. Mouse only: on a touch screen an opacity-0 button
  // still takes taps, so a tap on the row's "2h ago" archived the session;
  // phones archive by swiping the row left, long-press (select mode) or the session header. The server's `session` broadcast refreshes the lists.
  async function archive(undo = false) {
    setArchiving(true);
    try {
      if (live) await api.stop(s.id).catch(() => {});
      await api.archive(s.id);
      if (undo) toast(`Archived “${s.display_name}”`, { action: { label: "Undo", run: () => void api.unarchive(s.id) }, ms: 6000 });
    } catch (e) {
      toast(`Archive failed: ${(e as Error).message}`, { tone: "error" });
      setArchiving(false);
      setSwipeX(0);
    }
  }
  // Swipe left to archive (touch/pen, active rows, not in select mode). The row
  // follows the finger over an "Archive" panel; past SWIPE_COMMIT of the width,
  // or a fast flick, it slides out and archives with an Undo toast. The row is
  // touch-action: pan-y and data-noswipe, so vertical scrolling stays the
  // browser's and the drawer gesture leaves rows alone.
  const canSwipe = s.status === "active" && !!select && !select.on;
  const [swipeX, setSwipeX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ id: number; x: number; y: number; mode: null | "x" | "none"; lastX: number; lastT: number; vx: number } | null>(null);
  const swiped = useRef(false);
  function swipeEnd(cancel: boolean) {
    const st = swipe.current;
    swipe.current = null;
    setDragging(false);
    if (!st || st.mode !== "x") return;
    const w = rowRef.current?.offsetWidth || 320;
    if (!cancel && (swipeX < -w * SWIPE_COMMIT || (st.vx < -SWIPE_FLICK && swipeX < -40))) {
      navigator.vibrate?.(10);
      setSwipeX(-w);
      void archive(true);
    } else setSwipeX(0);
  }
  return (
    <div
      ref={rowRef}
      className="group relative overflow-hidden"
      data-noswipe={canSwipe ? "" : undefined}
      style={canSwipe ? { touchAction: "pan-y" } : undefined}
      onPointerDown={(e) => {
        if (!canSwipe || archiving || e.pointerType === "mouse") return;
        swiped.current = false;
        swipe.current = { id: e.pointerId, x: e.clientX, y: e.clientY, mode: null, lastX: e.clientX, lastT: e.timeStamp, vx: 0 };
      }}
      onPointerMove={(e) => {
        const st = swipe.current;
        if (!st || st.id !== e.pointerId || st.mode === "none") return;
        const dx = e.clientX - st.x;
        const dy = e.clientY - st.y;
        const dt = e.timeStamp - st.lastT;
        if (dt > 0) st.vx = 0.6 * ((e.clientX - st.lastX) / dt) + 0.4 * st.vx;
        st.lastX = e.clientX;
        st.lastT = e.timeStamp;
        if (st.mode === null) {
          if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
          if (dx > 0 || Math.abs(dx) < Math.abs(dy) * 1.5) {
            st.mode = "none";
            return;
          }
          st.mode = "x";
          st.x = e.clientX; // no jump by the lock distance
          swiped.current = true;
          cancelPress();
          setDragging(true);
          (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        }
        setSwipeX(Math.min(0, e.clientX - st.x));
      }}
      onPointerUp={() => swipeEnd(false)}
      onPointerCancel={() => swipeEnd(true)}
    >
      {canSwipe && swipeX < 0 && (
        <div aria-hidden="true" className={`absolute inset-0 flex items-center justify-end pr-4 text-ui font-medium ${swipeX < -(rowRef.current?.offsetWidth || 320) * SWIPE_COMMIT ? "bg-amber-500 text-zinc-900" : "bg-zinc-700 text-zinc-200"}`}>
          {archiving ? "Archiving…" : "Archive"}
        </div>
      )}
      <button
        type="button"
        style={swipeX ? { transform: `translateX(${swipeX}px)`, transition: dragging ? "none" : "transform 180ms ease-out" } : { transition: "transform 180ms ease-out" }}
        onClick={() => {
          if (swiped.current) {
            swiped.current = false;
            return;
          }
          if (longFired.current) {
            longFired.current = false;
            return;
          }
          if (select?.on) select.toggle();
          else onOpen(s.id);
        }}
        onPointerDown={(e) => {
          if (!select || select.on || e.pointerType === "mouse") return;
          longFired.current = false;
          const x = e.clientX;
          const y = e.clientY;
          press.current = {
            x,
            y,
            t: setTimeout(() => {
              press.current = null;
              longFired.current = true;
              navigator.vibrate?.(10);
              select.start();
            }, LONG_PRESS_MS),
          };
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 8) cancelPress();
        }}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onContextMenu={(e) => {
          // Android opens a context menu on long-press; ours is select mode.
          if (select && matchMedia("(pointer: coarse)").matches) e.preventDefault();
        }}
        aria-pressed={select?.on ? select.picked : undefined}
        className={`relative w-full text-left px-3 py-1.5 ${showMachine ? "" : "pl-7"} select-none [-webkit-touch-callout:none] hover:bg-zinc-800/60 group-hover:bg-zinc-800/60 ${swipeX ? "bg-panel" : select?.on && select.picked ? "bg-amber-500/10" : active ? "bg-zinc-800/80" : ""}`}
      >
        <div className="flex items-center gap-1.5">
          {select?.on && (
            <span aria-hidden="true" className={`shrink-0 -ml-5 mr-0.5 w-3.5 h-3.5 rounded border flex items-center justify-center text-[10px] leading-none ${select.picked ? "bg-amber-400 border-amber-400 text-zinc-900" : "border-zinc-500"}`}>
              {select.picked ? "✓" : ""}
            </span>
          )}
          {s.pending ? (
            <span className="text-amber-300 text-small" title="asking you: a question or approval" aria-label="asking you">⚑</span>
          ) : busy ? (
            <Dot on busy label="working" />
          ) : bg ? (
            <Dot on bg label={`waiting on a background job${s.background_label ? `: ${s.background_label}` : ""} (not on you)`} />
          ) : unread ? (
            <Dot on unread label="new reply, not read yet" />
          ) : (
            live && <Dot on label={s.runtime === "terminal" ? "open in a terminal, read" : "live, read"} />
          )}
          {s.forked_from && (
            <span className="text-zinc-500 text-small" title={`fork of ${s.forked_from_name ?? s.forked_from.slice(0, 8)}`}>
              ⑂
            </span>
          )}
          {s.continued_from && s.continued_from !== s.machine && (
            <span className="text-zinc-500 text-small" title={`moved ${s.continued_from} → ${s.machine}`}>
              →
            </span>
          )}
          <span className={`text-body truncate flex-1 ${unread ? "font-semibold text-zinc-50" : ""}`}>{s.display_name}</span>
          <span className={`text-meta shrink-0 ${unread ? "text-work-400 font-medium" : "text-zinc-500"}`}>{fmtAgo(s.last_at)}</span>
        </div>
        <div className="flex items-center gap-1.5 mt-0.5 text-small text-zinc-500 truncate">
          {showMachine && s.machines.map((m) => <MachineBadge key={m} id={m} />)}
          {s.effort && <span className="truncate">{s.effort}</span>}
          {s.repos.slice(0, 2).map((r) => (
            <span key={r} className="font-mono text-zinc-500 truncate">
              {r}
            </span>
          ))}
          {s.tasks.slice(0, 2).map((t) => (
            <span key={t} className="text-zinc-500">
              {t}
            </span>
          ))}
          {(s.tags ?? []).slice(0, 2).map((t) => (
            <span key={`tag:${t}`} className="text-zinc-500 truncate">
              ·{t}
            </span>
          ))}
        </div>
        {s.snippet && (
          <div className="mt-0.5 text-small text-zinc-400 line-clamp-2">
            <Snippet text={s.snippet} />
          </div>
        )}
      </button>
      {s.status === "active" && !select?.on && !active && !unread && !busy && !bg && !s.pending && (
        <button
          type="button"
          onClick={() => void api.seen(s.id, true).catch((e) => toast(`Not marked: ${(e as Error).message}`, { tone: "error" }))}
          title="Mark unread: keep it on your review list"
          aria-label={`Mark ${s.display_name} unread`}
          className="absolute right-[4.5rem] top-1 px-1.5 py-0.5 rounded text-small bg-zinc-900 border border-zinc-700 text-zinc-300 hover:text-zinc-50 hover:border-zinc-500 transition-opacity [@media(hover:none)]:hidden opacity-0 group-hover:opacity-100 focus:opacity-100"
        >
          Unread
        </button>
      )}
      {s.status === "active" && !select?.on && (
        <button
          type="button"
          onClick={() => void archive()}
          disabled={archiving}
          title="Archive this session"
          aria-label={`Archive ${s.display_name}`}
          className={`absolute right-2 top-1 px-1.5 py-0.5 rounded text-small bg-zinc-900 border border-zinc-700 text-zinc-300 hover:text-zinc-50 hover:border-zinc-500 transition-opacity [@media(hover:none)]:hidden ${archiving ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100"}`}
        >
          {archiving ? "…" : "Archive"}
        </button>
      )}
    </div>
  );
}

/**
 * Active sessions under their machine, what needs you first: asking
 * you, then unread replies, then working, then the rest in the hub's order
 * (last_at, newest first: an idle session's last_at holds still).
 * Inside the first three groups the order is by start time, not last_at:
 * a working session's last_at moves on every message, so ordering by it
 * swapped working rows under the cursor several times a minute.
 */
export function activeByMachine(overview: Overview | null, hidden: string[] = []): Map<string, Session[]> {
  const m = new Map<string, Session[]>();
  for (const s of overview?.active ?? []) {
    if (isHidden(s, hidden)) continue;
    const key = s.runtime_machine ?? s.machine;
    if (!m.has(key)) m.set(key, []);
    m.get(key)!.push(s);
  }
  const rank = (s: Session) => (s.pending ? 0 : needsYou(s) ? 1 : isWorking(s) || onBackground(s) ? 2 : 3);
  for (const list of m.values()) list.sort((a, b) => rank(a) - rank(b) || (rank(a) < 3 ? (b.started_at ?? 0) - (a.started_at ?? 0) : 0));
  return m;
}

/*
 * Hidden tags, per device (localStorage, like the archive fold): you hide
 * the trading desk's sessions, or a test's, without archiving them. Sessions
 * started by a service carry its name as a tag (server/api.ts /sessions/new).
 */
const HIDE_KEY = "aihome.hideTags";
const HIDE_EVENT = "aihome:hidetags";

function isHidden(s: Session, hidden: string[]): boolean {
  return hidden.length > 0 && (s.tags ?? []).some((t) => hidden.includes(t));
}

function readHiddenTags(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(HIDE_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

function useHiddenTags(): [string[], (tags: string[]) => void] {
  const [tags, setTags] = useState(readHiddenTags);
  useEffect(() => {
    const on = () => setTags(readHiddenTags());
    window.addEventListener(HIDE_EVENT, on);
    return () => window.removeEventListener(HIDE_EVENT, on);
  }, []);
  const set = (next: string[]) => {
    try {
      localStorage.setItem(HIDE_KEY, JSON.stringify(next));
    } catch {
      /* private mode: this page only */
    }
    setTags(next);
    window.dispatchEvent(new Event(HIDE_EVENT));
  };
  return [tags, set];
}

/**
 * While you are pointing at or touching the list, keep the rows where they
 * are: a session that finishes or gets read changes group, and a row that
 * moves between seeing it and tapping it opens the wrong session. Rows keep
 * their place (live data, held position), new sessions go at the end of
 * their machine, gone ones drop out; the real order lands once he lets go.
 */
function useHeldOrder(fresh: Map<string, Session[]>, held: boolean): Map<string, Session[]> {
  const shown = useRef<Map<string, string[]>>(new Map());
  const out = useMemo(() => {
    if (!held) return fresh;
    const m = new Map<string, Session[]>();
    for (const [k, list] of fresh) {
      const prev = shown.current.get(k) ?? [];
      const pos = new Map(prev.map((id, i) => [id, i]));
      m.set(k, [...list].sort((a, b) => (pos.get(a.id) ?? Infinity) - (pos.get(b.id) ?? Infinity)));
    }
    return m;
  }, [fresh, held]);
  useEffect(() => {
    shown.current = new Map([...out].map(([k, list]) => [k, list.map((s) => s.id)]));
  }, [out]);
  return out;
}

/**
 * True while the pointer is over the list (mouse) or for a moment after the
 * last touch or scroll (phone, where there is no hover to go on).
 */
function useHold() {
  const [hover, setHover] = useState(false);
  const [touch, setTouch] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const poke = () => {
    setTouch(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setTouch(false), 2500);
  };
  return [
    hover || touch,
    {
      // mouse only: a touch fires enter/leave around every tap
      onPointerEnter: (e: React.PointerEvent) => e.pointerType === "mouse" && setHover(true),
      onPointerLeave: () => setHover(false),
      onTouchStart: poke,
      onTouchEnd: poke,
      onScroll: poke,
    },
  ] as const;
}

/** The active sessions in the order the nav lists them (Alt+↑/↓ walks this). */
export function navOrder(overview: Overview | null): Session[] {
  const by = activeByMachine(overview, readHiddenTags());
  const ids = overview?.machines.map((m) => m.id) ?? [];
  return [...ids, ...[...by.keys()].filter((k) => !ids.includes(k))].flatMap((k) => by.get(k) ?? []);
}

