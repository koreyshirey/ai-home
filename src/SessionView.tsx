import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAuthError, openLogin } from "./ClaudeLogin";
import { isSendKey } from "./sendKey";
import { api, ApiError, fmtDateTime, fmtTokens } from "./api";
import type { Filters, Message, Session } from "./types";
import { Conversation, fmtDur } from "./Conversation";
import { Fields, TaskDoneBanner } from "./Fields";
import { Composer, type Attachment } from "./Composer";
import { PermissionCard, type PermAnswer } from "./PermissionCard";
import { Markdown } from "./Markdown";
import { Dot, Empty, IconButton, MachineBadge, NavToggle, Sheet, toast } from "./ui";
import { pruneEphemeral, useSessionLive } from "./useSessionLive";
import type { Machine } from "./types";
import { Inspector } from "./Inspector";
import { WorkspaceChip } from "./WorkspaceChip";
import { SessionDeployChip } from "./Deploys";
import { cfg } from "./config";

/**
 * The right pane, owned by the session: a drag handle on its left edge
 * resizes it (pointer events, so mouse and finger both work). Inline next to
 * the chat when there is room; over the chat on narrow screens, where it can
 * be dragged between half and full width.
 */
function Pane({ children, containerWidth }: { children: React.ReactNode; containerWidth: number }) {
  const narrow = containerWidth > 0 && containerWidth < 900;
  const [width, setWidth] = useState<number>(() => Number(localStorage.getItem("aihome.inspector.width")) || 380);
  const dragging = useRef(false);
  const min = 280;
  // Unmeasured container (first paint): clamp to the minimum only, never to a bogus maximum.
  const max = containerWidth <= 0 ? Infinity : narrow ? containerWidth : Math.max(min, containerWidth - 320);
  // A phone: the inspector takes the whole width (swipe right closes it).
  const phone = containerWidth > 0 && containerWidth < 640;
  const w = phone ? containerWidth : containerWidth <= 0 ? Math.max(min, width) : narrow ? Math.min(containerWidth, Math.max(containerWidth * 0.5, Math.min(width, containerWidth))) : Math.min(max, Math.max(min, width));

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault(); // no text selection while dragging
    dragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.style.userSelect = "none";
  }
  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging.current) return;
    const el = e.currentTarget.parentElement?.parentElement;
    if (!el) return;
    const right = el.getBoundingClientRect().right;
    setWidth(Math.round(right - e.clientX));
  }
  function onPointerUp() {
    if (!dragging.current) return;
    dragging.current = false;
    document.body.style.userSelect = "";
    localStorage.setItem("aihome.inspector.width", String(w));
  }

  return (
    <aside
      className={`bg-panel border-l border-zinc-800/80 flex flex-col min-h-0 ${narrow ? "absolute inset-y-0 right-0 z-20 shadow-2xl" : "relative shrink-0"}`}
      style={{ width: w }}
    >
      {!phone && <div
        role="separator"
        aria-orientation="vertical"
        title="drag to resize"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="absolute inset-y-0 -left-1.5 w-3 cursor-col-resize z-10 group"
        style={{ touchAction: "none" }}
      >
        <div className="absolute inset-y-0 left-1 w-px bg-zinc-800 group-hover:bg-amber-500/60 group-active:bg-amber-400" />
        <div className="absolute top-1/2 -translate-y-1/2 left-0 w-3 h-10 rounded-full bg-zinc-700/70 group-hover:bg-amber-500/60" />
      </div>}
      <div className="flex-1 min-h-0">{children}</div>
    </aside>
  );
}

interface Props {
  id: string;
  filters: Filters | null;
  machines: Machine[];
  refreshKey: number;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onToggleNav: () => void;
  onSession: (s: Session | null) => void;
  onOpen: (id: string) => void;
  /** What the nav already knows about this session (active rows), shown while it loads. */
  seed?: Session | null;
}

/** Sessions already opened this visit: switching back shows the header at once. */
const seen = new Map<string, Session>();

/** Placeholder rows while a session's messages load, shaped like a short exchange. */
function ConversationSkeleton() {
  const bar = "rounded-md bg-zinc-800/60";
  return (
    <div className="max-w-3xl mx-auto px-3 sm:px-5 py-4 space-y-5 animate-pulse" aria-label="loading the conversation" role="status">
      <div className="flex justify-end">
        <div className="h-10 w-2/3 sm:w-1/2 rounded-2xl rounded-br-md bg-need-500/10 border border-need-500/10" />
      </div>
      <div className="space-y-2">
        <div className={`h-3 w-11/12 ${bar}`} />
        <div className={`h-3 w-4/5 ${bar}`} />
        <div className={`h-3 w-3/5 ${bar}`} />
      </div>
      <div className="space-y-2">
        <div className={`h-3 w-1/3 ${bar}`} />
        <div className={`h-3 w-2/5 ${bar}`} />
      </div>
      <div className="space-y-2">
        <div className={`h-3 w-5/6 ${bar}`} />
        <div className={`h-3 w-2/3 ${bar}`} />
      </div>
    </div>
  );
}

/** Uncommitted work the source machine holds in the repos this session touched. */
/** Below Tailwind's sm breakpoint (640 px): the phone layout. */
function useNarrow() {
  const q = "(max-width: 639px)";
  const [narrow, setNarrow] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return narrow;
}

function readHeadOpen(narrow: boolean): boolean {
  try {
    const v = localStorage.getItem(narrow ? "aihome.header.open" : "aihome.header.open.wide");
    return v === null ? !narrow : v === "1";
  } catch {
    return !narrow;
  }
}

function dirtyWarning(s: Session, machines: Machine[]): string | null {
  const src = machines.find((m) => m.id === s.machine);
  if (!src?.git) return null;
  const parts: string[] = [];
  for (const repo of s.repos) {
    const g = src.git[repo];
    if (!g) continue;
    const bits: string[] = [];
    if (g.dirty) bits.push(`${g.dirty} uncommitted`);
    if (g.ahead) bits.push(`${g.ahead} unpushed`);
    if (bits.length) parts.push(`${repo} (${bits.join(", ")})`);
  }
  return parts.length ? `${s.machine} still has work only it can see: ${parts.join("; ")}. Commit and push there before relying on it here.` : null;
}

// Claude Code permission modes, named for what they do.
const MODES: { value: string; label: string; help: string }[] = [
  { value: "default", label: "Normal · asks", help: "Runs tools; asks before anything not on the allowlist" },
  { value: "acceptEdits", label: "Accept edits", help: "File edits go through without asking; commands still ask" },
  { value: "plan", label: "Plan · read-only", help: "Reads and plans only; no edits or commands until you approve the plan" },
  { value: "auto", label: "Auto · approves", help: "Approves safe tool calls on its own; still asks for risky ones" },
  { value: "dontAsk", label: "Don't ask · denies", help: "Anything that would ask is denied instead" },
];
export function modeLabel(v: string | null | undefined) {
  return MODES.find((m) => m.value === v)?.label ?? v ?? "—";
}

export function SessionView({ id, filters, machines, refreshKey, inspectorOpen, onToggleInspector, onToggleNav, onSession, onOpen, seed }: Props) {
  const [s, setS] = useState<Session | null>(() => seen.get(id) ?? seed ?? null);
  // True from a session switch until its first page of messages is in.
  const [loading, setLoading] = useState(true);
  // The session on screen now: a slow response for the previous one is dropped.
  const current = useRef(id);
  current.current = id;
  const [messages, setMessages] = useState<Message[]>([]);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  // True from the moment you send until the agent reports back, so the
  // signal never goes dark on the hub round-trip.
  const [sending, setSending] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  // The header folds to the title row plus a one-line status, on every
  // width; the choice sticks across sessions, separately for phones (folded
  // by default) and wider screens (open by default).
  const narrow = useNarrow();
  const headKey = narrow ? "aihome.header.open" : "aihome.header.open.wide";
  const [headOpen, setHeadOpen] = useState(() => readHeadOpen(narrow));
  useEffect(() => setHeadOpen(readHeadOpen(narrow)), [narrow]);
  const toggleHead = useCallback(
    () =>
      setHeadOpen((v) => {
        try {
          localStorage.setItem(headKey, v ? "0" : "1");
        } catch {
          /* storage may be unavailable */
        }
        return !v;
      }),
    [headKey],
  );
  // Alt+H (App.tsx) folds and unfolds it from the keyboard.
  useEffect(() => {
    window.addEventListener("aihome:header", toggleHead);
    return () => window.removeEventListener("aihome:header", toggleHead);
  }, [toggleHead]);
  // Folded: the controls, details and fields all go, on every width.
  const foldDetails = headOpen ? "" : "hidden";
  // The header floats over the conversation (which scrolls under its blur);
  // the scroller is padded by its height and it stops short of the scrollbar.
  const [headH, setHeadH] = useState(0);
  const [gutter, setGutter] = useState(0);
  const headRo = useRef<ResizeObserver | null>(null);
  const headRef = useCallback((el: HTMLElement | null) => {
    headRo.current?.disconnect();
    headRo.current = null;
    if (!el) return;
    // The conversation is the header's sibling, already in the DOM when this runs.
    const sc = el.parentElement?.querySelector<HTMLElement>(".chat") ?? null;
    const measure = () => {
      setHeadH(Math.round(el.getBoundingClientRect().height));
      if (sc) setGutter(sc.offsetWidth - sc.clientWidth);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (sc) ro.observe(sc);
    headRo.current = ro;
    measure();
  }, []);
  // A phone finger dragging the conversation folds an open header out of the
  // way (not remembered: the next session opens the way you left it).
  const fingerAt = useRef<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  const firstId = useRef(0);
  const stickToBottom = useRef(true);
  // The user's own scrolling (finger down, or when their last wheel/key/drag was).
  const touching = useRef(false);
  const userAt = useRef(0);
  const [loadedAt, setLoadedAt] = useState(0);
  const { live, addLocalUser } = useSessionLive(id);
  // Callback ref: the container only exists once the session has loaded, so a
  // mount-time effect would observe nothing and the pane would stay pinned.
  const outerRo = useRef<ResizeObserver | null>(null);
  const [outerWidth, setOuterWidth] = useState(0);
  const outer = useCallback((el: HTMLDivElement | null) => {
    outerRo.current?.disconnect();
    outerRo.current = null;
    if (!el) return;
    const ro = new ResizeObserver(() => setOuterWidth(el.clientWidth));
    ro.observe(el);
    outerRo.current = ro;
    setOuterWidth(el.clientWidth);
  }, []);

  const load = useCallback(
    async (fresh: boolean) => {
      try {
        const r = await api.session(id);
        if (current.current !== id) return;
        seen.set(id, r.session);
        setS(r.session);
        onSession(r.session);
        // Fresh: the latest page, so the view opens at the end. Otherwise: new rows since the last one shown.
        const m = fresh ? await api.messages(id, { limit: 300 }) : await api.messages(id, { after: lastId.current, limit: 600 });
        if (current.current !== id) return;
        if (fresh) {
          setMessages(m.messages);
          firstId.current = m.messages[0]?.id ?? 0;
          setMore(m.more);
          setLoadedAt(Date.now());
          setLoading(false);
        } else if (m.messages.length) setMessages((prev) => [...prev, ...m.messages]);
        if (m.messages.length) lastId.current = m.messages[m.messages.length - 1].id;
        setErr("");
      } catch (e) {
        if (current.current !== id) return;
        setErr((e as Error).message);
        setLoading(false);
      }
    },
    [id, onSession],
  );

  useEffect(() => {
    lastId.current = 0;
    firstId.current = 0;
    setMessages([]);
    setMore(false);
    setS(seen.get(id) ?? seed ?? null);
    setLoading(true);
    setErr("");
    setNotice("");
    stickToBottom.current = true;
    void load(true);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // After a fresh load, land at the end (twice: once now, once after images/markdown settle).
  useEffect(() => {
    if (!loadedAt) return;
    const el = scroller.current;
    const go = () => {
      if (el) el.scrollTop = el.scrollHeight;
    };
    go();
    const t = setTimeout(go, 120);
    return () => clearTimeout(t);
  }, [loadedAt]);

  useEffect(() => {
    if (refreshKey) void load(false);
  }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (sending && (live.state === "running" || live.state === "starting" || live.state === "waiting" || live.phase)) setSending(false);
  }, [live.state, live.phase, sending]);

  // Follow the conversation while it streams, unless you scrolled up.
  const settled = !sending && (live.state === "idle" || live.state === "stopped");
  const ephemeral = useMemo(() => pruneEphemeral(live.ephemeral, messages, settled), [live.ephemeral, messages, settled]);
  const all = useMemo(() => [...messages, ...ephemeral], [messages, ephemeral]);
  // Scrolled up: a pill offers the way back down, and says so when something
  // new landed below (or a prompt is waiting there).
  const [atBottom, setAtBottom] = useState(true);
  const [unseen, setUnseen] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) pin(el);
    else if (el) setUnseen(true);
  }, [all.length, live.partial.text, live.pending, live.state]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setAtBottom(true);
    setUnseen(false);
  }, [id]);

  // The header's height pads the conversation; at the bottom, stay there when it changes.
  useEffect(() => {
    const el = scroller.current;
    if (el) pin(el);
  }, [headH]); // eslint-disable-line react-hooks/exhaustive-deps

  // The user is scrolling: a finger is down, or their last wheel/key/drag/momentum
  // frame was moments ago (each momentum frame extends the window).
  function scrolling() {
    return touching.current || Date.now() - userAt.current < 250;
  }
  function userInput() {
    userAt.current = Date.now();
    scheduleSettle();
  }
  // When his scrolling stops, follow if it left him at the bottom.
  const settleT = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function scheduleSettle() {
    clearTimeout(settleT.current);
    settleT.current = setTimeout(() => {
      const el = scroller.current;
      if (!el) return;
      if (scrolling()) return scheduleSettle();
      pin(el);
      setAtBottom(stickToBottom.current);
      if (stickToBottom.current) setUnseen(false);
    }, 260);
  }
  useEffect(() => () => clearTimeout(settleT.current), []);
  function pin(el: HTMLElement) {
    if (!stickToBottom.current || scrolling()) return;
    el.scrollTop = el.scrollHeight;
  }
  const pinRef = useRef(pin);
  pinRef.current = pin;

  function onWheel() {
    userInput();
  }

  // Anything else that changes the height while you are at the bottom keeps
  // him there: images and markdown settling, a tool block opening, the
  // composer growing, the phone keyboard shrinking the pane, the notice bar.
  // The effects above only fire on new rows and streamed text.
  const pinRo = useRef<ResizeObserver | null>(null);
  const content = useCallback((inner: HTMLDivElement | null) => {
    pinRo.current?.disconnect();
    pinRo.current = null;
    // Children's refs attach before the parent's, so scroller.current may not be set yet.
    const el = inner?.parentElement;
    if (!inner || !el) return;
    const ro = new ResizeObserver(() => pinRef.current(el));
    ro.observe(inner);
    ro.observe(el);
    pinRo.current = ro;
  }, []);

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    if (narrow && headOpen && fingerAt.current !== null && Math.abs(el.scrollTop - fingerAt.current) > 32) {
      fingerAt.current = null;
      setHeadOpen(false);
    }
    // Follow mode is decided by where the user's own scrolling leaves them, not by
    // which way the view last moved. Direction misread him: the bounce at the
    // bottom (iOS, Mac trackpads) springs back upward and the trackpad sends
    // upward wheel events, and a reply turning into the indexed message
    // clamps the view up; each of those dropped follow mode, so he had to tap
    // the pill to follow. While he scrolls (finger, wheel, key, scrollbar
    // drag and the momentum after them) nothing pins the bottom, so a flick
    // is never fought (iOS ignores scrollTop set mid-flick anyway); within
    // 48 px of the bottom he is following, further up he is not, and once he
    // stops the bottom is pinned if he is following.
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (scrolling()) {
      userAt.current = Date.now();
      stickToBottom.current = dist < 48;
      scheduleSettle();
    } else if (dist < 48) stickToBottom.current = true;
    setAtBottom(stickToBottom.current);
    if (stickToBottom.current) setUnseen(false);
  }

  function toLatest() {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  async function loadEarlier() {
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    const m = await api.messages(id, { before: firstId.current, limit: 300 });
    if (m.messages.length) {
      firstId.current = m.messages[0].id;
      setMessages((prev) => [...m.messages, ...prev]);
      // Keep what was on screen where it was.
      requestAnimationFrame(() => {
        if (el) el.scrollTop = el.scrollHeight - before;
      });
    }
    setMore(m.more);
  }

  async function patch(p: Partial<Pick<Session, "name" | "repos" | "effort" | "tasks" | "tags">>) {
    const r = await api.patchSession(id, p);
    setS(r.session);
    onSession(r.session);
  }

  async function toggleArchive() {
    if (!s) return;
    try {
      if (s.status === "active") {
        if (live.state !== "stopped") await api.stop(id).catch(() => {});
        await api.archive(id);
        toast(`Archived “${s.display_name}”`, {
          action: { label: "Undo", run: () => void api.unarchive(id).then(() => load(false)) },
          ms: 6000,
        });
      } else await api.unarchive(id);
      await load(false);
    } catch (e) {
      toast(`${s.status === "active" ? "Archive" : "Unarchive"} failed: ${(e as Error).message}`, { tone: "error" });
    }
  }

  async function send(text: string, attachments: Attachment[] = []) {
    try {
      stickToBottom.current = true;
      if (s?.runtime === "terminal") {
        // Open in a terminal elsewhere: the only way to send is a fork (a new
        // session). Never do that silently; the user decides, and Cancel keeps
        // his text in the composer.
        const ok = window.confirm(
          `This session is open in a terminal on ${s.runtime_machine}, so a message from here can't reach it.\n\nStart a separate fork (a new copy of this session) with your message?\n\nCancel keeps your text. To continue the original here, exit Claude in that terminal first.`,
        );
        if (!ok) {
          setNotice(`Not sent: open in a terminal on ${s.runtime_machine}. Exit it there to continue here, or send again and choose fork.`);
          throw new Error("fork declined");
        }
        const r = await api.fork(id, text || "(see attachments)");
        setNotice("");
        onOpen(r.id);
        return;
      }
      // The echo shows the pictures in the bubble until the real prompt is indexed.
      // afterId on every send lets a lost one (interrupted before Claude Code
      // wrote it) be dropped once the conversation has moved past it.
      const local = {
        images: attachments.flatMap((a) => (a.preview ? [a.preview] : [])),
        files: attachments.filter((a) => !a.preview).map((a) => a.name),
        afterId: messages.reduce((mx, m) => Math.max(mx, m.id), 0),
      };
      addLocalUser(text, local);
      setSending(true);
      await api.send(id, text, attachments);
      setNotice("");
      setTimeout(() => setSending(false), 30_000);
    } catch (e) {
      setSending(false);
      setNotice(e instanceof ApiError ? e.message : "send failed");
      throw e;
    }
  }

  const [forking, setForking] = useState(false);

  // The card folds to a one-line receipt the moment you answer, without
  // waiting for the hub's round trip; a failed POST brings the card back.
  const [answered, setAnswered] = useState<{ reqId: string; label: string } | null>(null);
  useEffect(() => {
    if (answered && live.pending?.reqId !== answered.reqId) setAnswered(null);
  }, [live.pending, answered]);

  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || live.state === "waiting") return;
    refocus.current = false;
    document.querySelector<HTMLTextAreaElement>("main textarea")?.focus();
  }, [live.state]);

  async function answer(a: PermAnswer) {
    if (!live.pending) return;
    const reqId = live.pending.reqId;
    const tool = live.pending.toolName;
    const label =
      a.behavior === "deny"
        ? tool === "ExitPlanMode"
          ? "Revision sent"
          : tool === "AskUserQuestion"
            ? "Skipped"
            : "Denied"
        : tool === "AskUserQuestion"
          ? "Answered"
          : tool === "ExitPlanMode"
            ? "Plan approved"
            : a.always
              ? "Allowed always"
              : "Allowed";
    setAnswered({ reqId, label });
    try {
      await api.permission(id, { reqId, ...a });
      // With a keyboard, carry on typing once the composer unlocks; on a phone, don't pop the keyboard up.
      refocus.current = matchMedia("(pointer: fine)").matches;
    } catch (e) {
      setAnswered(null);
      toast(`Answer not sent (${e instanceof ApiError ? e.message : "network error"}). The prompt is back; try again.`, { tone: "error" });
    }
  }

  // Hooks stay above the early returns: React needs the same hooks on every render.
  const running = live.state === "running" || live.state === "waiting" || live.state === "starting" || sending;
  // How long this turn has been going: counts from the moment it started running.
  const turnStart = useRef<number | null>(null);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) {
      turnStart.current = null;
      return;
    }
    turnStart.current ??= Date.now();
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  // Loading and error keep a way out: on a phone the home-screen app has no
  // address bar, so a dead link (or a session that will not load) without the
  // ☰ left nothing to tap. No hooks below this point.
  if (err || !s)
    return (
      <div className="h-full flex flex-col min-w-0">
        <header className="px-3 sm:px-4 py-1 sm:py-1.5 flex items-center gap-2">
          <NavToggle onClick={onToggleNav} />
          {/* The header's shape while it loads: title and status line. */}
          {!err && (
            <div className="flex-1 min-w-0 py-0.5 space-y-1.5 animate-pulse" aria-hidden="true">
              <div className="h-4 w-48 max-w-[60%] rounded bg-zinc-800/70" />
              <div className="h-2.5 w-32 max-w-[40%] rounded bg-zinc-800/50" />
            </div>
          )}
          <div className="tap shrink-0" />
        </header>
        {err ? (
          <Empty>
            <div className="space-y-3">
              <div className="text-zinc-300">This session did not load</div>
              <div className="text-ui break-words">{err}</div>
              <button type="button" className="btn" onClick={() => void load(true)}>
                Try again
              </button>
            </div>
          </Empty>
        ) : (
          <div className="flex-1 min-h-0">
            <ConversationSkeleton />
          </div>
        )}
      </div>
    );

  const hosted = live.state !== "stopped";
  const elapsed = running && turnStart.current ? fmtDur(Date.now() - turnStart.current) : null;
  const activity = live.pending ? "asking you" : sending && !live.phase ? "sending" : live.phase ?? (running ? "working" : null);
  const terminal = s.runtime === "terminal";
  // The folded header's one line: is it still going, and is it waiting on me?
  const sentAnswer = !!live.pending && answered?.reqId === live.pending.reqId;
  const on = live.machine ? ` · ${live.machine}` : "";
  const status: { text: string; tone: string } =
    live.pending && !sentAnswer
      ? { tone: "text-need-300", text: `⚑ Asking you · ${live.pending.toolName === "AskUserQuestion" ? "a question" : live.pending.toolName === "ExitPlanMode" ? "plan approval" : live.pending.toolName}${on}` }
      : running || sentAnswer
        ? { tone: "text-run-300", text: `${sentAnswer ? "Sending your answer" : activity ? activity[0].toUpperCase() + activity.slice(1) : "Working"}${elapsed ? ` · ${elapsed}` : ""}${on}` }
        : hosted && s.background > 0
          ? { tone: "text-run-300", text: `Waiting on a background job${s.background_label ? ` · ${s.background_label}` : ""} · not on you${on}` }
          : hosted
          ? { tone: "text-zinc-400", text: `Idle${on} · ${modeLabel(live.mode ?? "default")}` }
          : terminal
            ? { tone: "text-work-400", text: `Live in a terminal on ${s.runtime_machine} · read-only here` }
            : { tone: "text-zinc-500", text: `${s.status === "archived" ? "Archived · " : ""}${s.turns} turns · ${fmtDateTime(s.last_at ?? s.started_at)}` };
  const warning = dirtyWarning(s, machines);
  const moving = !hosted && s.can_host_on.length === 0 && s.can_move_to.length > 0;
  const anyHost = hosted || s.can_host_on.length > 0 || moving;
  const canChat = anyHost;
  const target = live.machine ?? s.can_host_on[0] ?? s.can_move_to[0] ?? null;
  // Short placeholder (one line on a phone); what sending will do goes in the hint above it.
  const placeholder = hosted && live.state === "waiting" ? "Answer the prompt ↑" : terminal ? "Open in a terminal: sending asks to fork…" : "Message…";
  const hint = terminal
    ? `Open in a terminal on ${s.runtime_machine}. Sending asks before it forks a new copy on ${target}; exit Claude in the terminal to continue the original here.`
    : hosted
      ? null
      : moving
        ? `Sending copies the transcript to ${target} and continues there.`
        : s.status === "archived"
          ? `Archived · sending continues it on ${target}.`
          : `Idle · sending resumes it on ${target}.`;

  return (
    <div ref={outer} className="h-full flex min-w-0 overflow-hidden relative">
    <div className="h-full flex-1 flex flex-col min-w-0 overflow-hidden">

      <div className="flex-1 min-h-0 relative">
      <header ref={headRef} className="absolute top-0 left-0 z-10 min-w-0" style={{ right: gutter }}>
        {/* Glass: blurred and nearly opaque behind the header, fading out over
            the 24px below it, so the conversation slides under without a seam. */}
        <div className="head-glass" aria-hidden="true" />
        <div className={`relative px-3 sm:px-4 space-y-1.5 ${headOpen ? "py-2" : "py-1 sm:py-1.5"}`}>
        <div className="flex items-center gap-2 min-w-0 flex-wrap sm:flex-nowrap">
          <NavToggle onClick={onToggleNav} />
          {(hosted || terminal) && <Dot on busy={running} wait={!!live.pending} bg={!running && !live.pending && s.background > 0} label={live.pending ? "asking you: a question or approval" : running ? "working" : s.background > 0 ? "waiting on a background job, not on you" : terminal ? "open in a terminal" : "idle"} />}
          <div className="flex-1 min-w-0 flex flex-col">
          {editingName ? (
            <input
              autoFocus
              className="inp !py-0.5 text-title font-medium min-w-0"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => {
                setEditingName(false);
                if (nameDraft.trim() !== (s.name ?? "")) void patch({ name: nameDraft.trim() });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") setEditingName(false);
              }}
            />
          ) : (
            <h1
              className="text-title !leading-5 font-medium truncate min-w-0 cursor-text"
              title="click to rename"
              onClick={() => {
                setNameDraft(s.name ?? s.display_name);
                setEditingName(true);
              }}
            >
              {s.display_name}
            </h1>
          )}
          {!headOpen && !editingName && (
            <button type="button" onClick={toggleHead} className={`text-left text-small leading-4 truncate min-w-0 ${status.tone}`} title="show session details">
              {status.text}
            </button>
          )}
          </div>
          <div className={headOpen ? "flex flex-wrap items-center gap-2 max-sm:order-last max-sm:basis-full sm:contents" : "hidden"}>
          {s.machines.map((m) => (
            <span key={m}>
              <MachineBadge id={m} />
            </span>
          ))}
          {/* An existing workspace keeps its land/save controls even with the git plugin off. */}
          {s.workspace && <WorkspaceChip ws={s.workspace} onNotice={setNotice} />}
          {hosted && (
            <select aria-label="permission mode" className="inp !py-0.5 !px-1.5 !w-auto text-small" value={live.mode ?? "default"} onChange={(e) => api.setMode(id, e.target.value).catch((er) => setNotice(er.message))} title={MODES.find((m) => m.value === (live.mode ?? "default"))?.help ?? "permission mode"}>
              {MODES.map((m) => (
                <option key={m.value} value={m.value} title={m.help}>
                  {m.label}
                </option>
              ))}
            </select>
          )}
          {(hosted || s.can_host_on.length > 0 || s.can_move_to.length > 0) && !terminal && (
            <select
              aria-label="model"
              className="inp !py-0.5 !px-1.5 !w-auto text-small max-w-[9rem]"
              value={live.model ?? s.model_pref ?? ""}
              onChange={(e) => api.setModel(id, e.target.value).then((r) => setNotice(r.live ? "" : `Model set to ${e.target.value}; applies when the session next starts.`)).catch((er) => setNotice(er.message))}
              title="model (applies now when the session is running, otherwise at the next start)"
            >
              {(() => {
                const cur = live.model ?? s.model_pref ?? "";
                const list = live.models.length ? live.models : [];
                const opts = list.map((m) => ({ value: m.value, label: m.name + (m.resolved && m.resolved !== m.value ? ` (${m.resolved.replace(/^claude-/, "")})` : "") }));
                if (cur && !opts.some((o) => o.value === cur)) opts.unshift({ value: cur, label: cur.replace(/^claude-/, "") });
                if (!cur) opts.unshift({ value: "", label: "model: default" });
                return opts.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ));
              })()}
            </select>
          )}
          {anyHost && (
            <button type="button" onClick={() => setForking(true)} className="btn !py-0.5 !px-2 text-ui shrink-0" title="Start a new session from this conversation">
              Fork
            </button>
          )}
          </div>
          {/* Archive stays on the title row: folded away it was gone on a phone (2026-12-21). */}
          {!editingName && (
            <button type="button" onClick={toggleArchive} className="btn !py-0.5 !px-2 text-ui shrink-0">
              {s.status === "active" ? "Archive" : "Unarchive"}
            </button>
          )}
          <IconButton onClick={toggleHead} title={headOpen ? "hide session details" : "show session details"} pressed={headOpen}>
            <span className={`inline-block transition-transform ${headOpen ? "rotate-180" : ""}`}>⌄</span>
          </IconButton>
          <IconButton onClick={onToggleInspector} title="artifacts, files, terminal" pressed={inspectorOpen} className={inspectorOpen ? "text-amber-300" : ""}>
            🗂
          </IconButton>
        </div>
        <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-small text-zinc-500 ${foldDetails}`}>
          {/* The deploy lives only in the part that folds: the title owns the top row. */}
          {headOpen && <SessionDeployChip sessionId={id} />}
          <span title={`started → last activity (${cfg.timeZone})`}>
            {fmtDateTime(s.started_at)}
            {s.last_at && s.last_at !== s.started_at ? ` → ${fmtDateTime(s.last_at)}` : ""}
          </span>
          <span>{s.turns} turns</span>
          <span>{s.tool_calls} tool calls</span>
          <span title="input / output tokens (cache reads not counted)">
            {fmtTokens(s.input_tokens + s.cache_create)} in · {fmtTokens(s.output_tokens)} out
          </span>
          {(live.model || s.models.length > 0) && <span className="font-mono">{(live.model ? [live.model] : s.models).map((m) => m.replace(/^claude-/, "")).join(", ")}</span>}
          {(hosted || sending) && (
            <span className={`inline-flex items-center gap-1.5 ${live.pending ? "text-amber-300" : running ? "text-emerald-300" : "text-zinc-400"}`}>
              {running && <span className="inline-block w-1.5 h-1.5 rounded-full bg-current animate-pulse" />}
              {activity ?? "idle"}
              {live.machine ? ` on ${live.machine}` : ""}
            </span>
          )}
          {hosted && live.mode && <span className="text-zinc-400">mode: {modeLabel(live.mode)}</span>}
          {terminal && <span className="text-emerald-400">live in a terminal on {s.runtime_machine} · read-only here (sending asks to fork)</span>}
          {s.forked_from && (
            <button type="button" className="hover:text-zinc-200" onClick={() => onOpen(s.forked_from!)} title="open the original">
              ⑂ fork of {s.forked_from_name ?? s.forked_from.slice(0, 8)}
            </button>
          )}
          {s.forks > 0 && <span title="sessions forked from this one">{s.forks} fork{s.forks > 1 ? "s" : ""}</span>}
          {s.continued_from && s.continued_from !== s.machine && <span>moved {s.continued_from} → {s.machine}</span>}
          {s.status === "archived" && <span>archived</span>}
        </div>
        <div className={foldDetails}>
          <Fields s={s} filters={filters} onPatch={patch} />
        </div>
        </div>
      </header>
      <div
        ref={scroller}
        onScroll={onScroll}
        onWheel={onWheel}
        onTouchStart={() => {
          touching.current = true;
          fingerAt.current = scroller.current?.scrollTop ?? null;
        }}
        onTouchEnd={() => {
          touching.current = false;
          userInput();
          fingerAt.current = null;
        }}
        onTouchCancel={() => {
          touching.current = false;
          userInput();
        }}
        onKeyDown={userInput}
        // A mouse on the scrollbar (the scroller itself, not a message in it).
        onPointerDown={(e) => {
          if (e.pointerType !== "mouse" || e.target !== e.currentTarget) return;
          touching.current = true;
          window.addEventListener(
            "pointerup",
            () => {
              touching.current = false;
              userInput();
            },
            { once: true },
          );
        }}
        className="chat h-full overflow-y-auto scroll-thin"
        style={{ paddingTop: headH + 4, scrollPaddingTop: headH }}
      >
        <div ref={content}>
        {s && <TaskDoneBanner s={s} />}
        {more && (
          <div className="text-center py-3">
            <button type="button" className="btn text-ui" onClick={loadEarlier}>
              Load earlier
            </button>
          </div>
        )}
        {loading && messages.length === 0 ? (
          <ConversationSkeleton />
        ) : all.length === 0 && !live.partial.text ? (
          <Empty>{hosted ? "Starting…" : "No messages yet."}</Empty>
        ) : (
          <div className="fade-in">
            <Conversation messages={all} sessionId={id} />
          </div>
        )}
        {(live.partial.text || live.partial.tool) && (
          <div className="max-w-3xl mx-auto px-3 sm:px-5 pb-2">
            {live.partial.text && <Markdown text={live.partial.text} />}
            {live.partial.tool && (
              <div className="text-ui text-zinc-500 animate-pulse mt-1">
                ⚙ {live.partial.tool}…{elapsed && <span className="text-zinc-600 tabular-nums"> · {elapsed}</span>}
              </div>
            )}
          </div>
        )}
        {running && !live.partial.text && !live.pending && (
          <div className="max-w-3xl mx-auto px-3 sm:px-5 pb-3 flex items-center gap-2 text-ui text-zinc-400">
            <span className="flex gap-0.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce [animation-delay:-0.3s]" />
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce [animation-delay:-0.15s]" />
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-bounce" />
            </span>
            <span>{live.state === "starting" ? `Starting Claude on ${live.machine ?? target}… (about 10 s)` : activity ? activity[0].toUpperCase() + activity.slice(1) + "…" : "Working…"}</span>
            {elapsed && <span className="text-zinc-600 tabular-nums">· {elapsed}</span>}
          </div>
        )}
        {live.pending && answered?.reqId === live.pending.reqId && (
          <div className="max-w-3xl mx-auto px-3 sm:px-5 pb-3">
            <div className={`rounded-xl border px-3 py-2 text-ui flex items-center gap-2 ${answered.label === "Denied" ? "border-red-900/50 text-red-200" : "border-zinc-800 text-zinc-300"}`} role="status">
              <span className={`inline-block w-1.5 h-1.5 rounded-full animate-pulse ${answered.label === "Denied" ? "bg-red-400" : "bg-emerald-400"}`} />
              {answered.label} · {live.pending.toolName === "AskUserQuestion" || live.pending.toolName === "ExitPlanMode" ? "" : `${live.pending.toolName} · `}sending to {live.machine ?? "the machine"}…
            </div>
          </div>
        )}
        {/* Stays mounted while the answer is in flight, so a failed POST brings back what was typed (deny reason, question picks). */}
        {live.pending && (
          <div className={answered?.reqId === live.pending.reqId ? "hidden" : undefined}>
            <PermissionCard req={live.pending} onAnswer={answer} />
          </div>
        )}
        {live.error && (
          <div className="max-w-3xl mx-auto px-3 sm:px-5 pb-2 text-ui text-red-300">
            {live.error}
            {/* A lapsed model login: sign in again from here, no terminal needed. */}
            {isAuthError(live.error) && (
              <button
                type="button"
                className="btn-primary !py-0.5 !px-2 ml-2 text-small"
                onClick={() => openLogin(s.machine, /codex/i.test(`${live.model ?? s.model_pref ?? ""} ${s.models.join(" ")}`) ? "codex" : "claude")}
              >
                Sign in on {s.machine}
              </button>
            )}
          </div>
        )}
        </div>
      </div>
      {!atBottom && (
        <button
          type="button"
          onClick={toLatest}
          className={`tap absolute bottom-3 left-1/2 -translate-x-1/2 z-10 rounded-full border px-3 py-1 text-ui shadow-lg backdrop-blur ${
            live.pending && answered?.reqId !== live.pending.reqId ? "border-amber-500/60 bg-amber-500/20 text-amber-100" : "border-zinc-700 bg-zinc-900/90 text-zinc-200 hover:bg-zinc-800"
          }`}
        >
          {live.pending && answered?.reqId !== live.pending.reqId ? "⚑ Asking you ↓" : running ? `${activity ? activity[0].toUpperCase() + activity.slice(1) : "Working"}${elapsed ? ` · ${elapsed}` : ""} ↓` : unseen ? "New messages ↓" : "Latest ↓"}
        </button>
      )}
      </div>

      {notice && <div className="px-4 py-1 text-ui text-amber-300 border-t border-zinc-800/80 bg-amber-500/5">{notice}</div>}
      {warning && (moving || (hosted && live.machine !== s.machine) || (s.continued_from && s.continued_from !== s.machine)) && (
        <div className="px-4 py-1 text-ui text-amber-200/90 border-t border-amber-900/50 bg-amber-500/5">⚠ {warning}</div>
      )}
      {canChat ? (
        <Composer draftKey={id} placeholder={placeholder} hint={hint} running={running} slash={live.slash} disabled={live.state === "waiting"} onSend={send} onStop={() => api.interrupt(id).catch((e) => setNotice(e.message))} />
      ) : (
        <footer className="kb-inset border-t border-zinc-800/80 px-3 sm:px-4 py-2 text-ui text-zinc-500 flex items-center gap-2 flex-wrap">
          <span>No machine that can run sessions is online right now (transcript on {s.machines.join(", ") || "none"}).</span>
          <code className="font-mono text-zinc-300 select-all bg-zinc-800/70 rounded px-1.5 py-0.5">claude --resume {s.id}</code>
        </footer>
      )}
    </div>
    {forking && <ForkSheet s={s} machines={machines} prefer={live.machine} onClose={() => setForking(false)} onForked={(fid) => { setForking(false); onOpen(fid); }} />}
    {inspectorOpen && (
      <Pane containerWidth={outerWidth}>
        {/* keyed by session: switching sessions never carries an artifact over */}
        <Inspector key={s.id} s={s} machines={machines} onClose={onToggleInspector} onOpenSession={onOpen} />
      </Pane>
    )}
    </div>
  );
}

/** Fork: a new session that starts from this conversation, on a machine of the user's choosing. */
function ForkSheet({ s, machines, prefer, onClose, onForked }: { s: Session; machines: Machine[]; prefer: string | null; onClose: () => void; onForked: (id: string) => void }) {
  const hosts = machines.filter((m) => m.online && m.hosts).map((m) => m.id);
  const [machine, setMachine] = useState(() => (prefer && hosts.includes(prefer) ? prefer : hosts.includes(s.machine) ? s.machine : hosts[0] ?? ""));
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function go() {
    if (!text.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.fork(s.id, text.trim(), machine || undefined);
      onForked(r.id);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "fork failed");
      setBusy(false);
    }
  }
  return (
    <Sheet title={<>Fork “{s.display_name}”</>} onClose={onClose}>
      <div className="text-ui text-zinc-400">A new session that starts from this conversation. This one stays as it is.</div>
      {hosts.length > 1 && (
        <label className="flex items-center gap-1.5 text-ui">
          <span className="text-zinc-500">on</span>
          <select className="inp !py-1 !w-auto" value={machine} onChange={(e) => setMachine(e.target.value)}>
            {hosts.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
      )}
      <textarea
        autoFocus
        className="inp resize-none"
        rows={4}
        placeholder="First message for the fork…"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (isSendKey(e)) { e.preventDefault(); void go(); } }}
      />
      {err && <div className="text-ui text-red-400">{err}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="tap btn text-body" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="tap btn-primary text-body" disabled={busy || !text.trim() || !hosts.length} onClick={() => void go()}>
          {busy ? "Forking…" : hosts.length ? `Fork on ${machine}` : "No machine online"}
        </button>
      </div>
    </Sheet>
  );
}
