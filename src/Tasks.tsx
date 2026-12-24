import { useEffect, useMemo, useRef, useState } from "react";
import { isSendKey } from "./sendKey";
import DOMPurify from "dompurify";
import { api, ApiError, fmtAgo, fmtDateTime } from "./api";
import type { Machine, SessionState, Task, TaskDetail, TaskQueue, TaskStatus } from "./types";
import { Resolve } from "./Resolve";
import { Chip, NavToggle, Sheet, toast } from "./ui";
import { useLive } from "./useLive";
import { DeployGlyph } from "./Deploys";
import { cfg } from "./config";

/** In-app navigation: App.tsx re-reads the URL on popstate. */
export function navigate(url: string) {
  if (location.pathname + location.search !== url) history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function taskFromPath(): string | null {
  const m = location.pathname.match(/^\/t\/(\d+)/);
  return m ? `#${m[1]}` : null;
}

const FILTERS: { key: string; label: string; title: string }[] = [
  { key: "open", label: "open", title: "Todo, in progress and in review" },
  { key: "ready", label: "ready", title: "Todo, no open blocker, not parked, not waiting on you" },
  { key: "in-progress", label: "in progress", title: "Claimed and being worked" },
  { key: "needs-human", label: "needs you", title: "Labelled with the needs-you label: a session stopped with a proposal" },
  { key: "done", label: "done", title: "Completed or scrapped" },
];

export const STATUS_STYLE: Record<TaskStatus, string> = {
  todo: "text-zinc-400 border-zinc-700",
  "in-progress": "text-sky-300 border-sky-800",
  "in-review": "text-violet-300 border-violet-800",
  completed: "text-emerald-300 border-emerald-900",
  scrapped: "text-zinc-500 border-zinc-800 line-through",
};
export const STATUS_LABEL: Record<TaskStatus, string> = { todo: "todo", "in-progress": "in progress", "in-review": "in review", completed: "done", scrapped: "scrapped" };

const STATE_STYLE: Record<SessionState, { dot: string; label: string }> = {
  waiting: { dot: "bg-amber-400", label: "asking you" },
  running: { dot: "bg-sky-400 animate-pulse", label: "running" },
  terminal: { dot: "bg-sky-600", label: "in a terminal" },
  idle: { dot: "bg-emerald-500", label: "idle" },
  archived: { dot: "bg-zinc-600", label: "archived" },
};

export function StatusBadge({ status }: { status: TaskStatus }) {
  return <span className={`inline-block shrink-0 rounded-full border px-1.5 text-small leading-4 ${STATUS_STYLE[status]}`}>{STATUS_LABEL[status]}</span>;
}

function SessionBadge({ s }: { s: NonNullable<Task["best"]> }) {
  const st = STATE_STYLE[s.state];
  return (
    <span className="inline-flex items-center gap-1 text-small text-zinc-400 whitespace-nowrap" title={`${s.name} · ${st.label}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
      {s.state === "waiting" ? "⚑ " : ""}
      {s.machine ?? ""} {s.state === "archived" ? `archived ${fmtAgo(s.last_at)}` : st.label}
    </span>
  );
}

/**
 * /tasks: the Vikunja queue next to the sessions (the design notes), and
 * /t/<n>: one task with its sessions, commits and comments. Read-only in K1.
 */
export function Tasks({ onOpenSession, onToggleNav, machines }: { onOpenSession: (id: string) => void; onToggleNav: () => void; machines: Machine[] }) {
  const [filter, setFilter] = useState(() => (localStorage.getItem("aihome.tasks.filter") || "open").replace(/^needs-[a-z]+$/, "needs-human"));
  const [effort, setEffort] = useState<string>(() => localStorage.getItem("aihome.tasks.effort") || "");
  const [parked, setParked] = useState(false);
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [data, setData] = useState<{ enabled: boolean; tasks: Task[]; efforts: { name: string; open: number }[]; lastDelivery?: number | null; reconciledAt?: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(taskFromPath());
  const [tick, setTick] = useState(0);
  const [queue, setQueue] = useState<TaskQueue | null>(null);
  const [queueing, setQueueing] = useState(false);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    localStorage.setItem("aihome.tasks.filter", filter);
    if (effort) localStorage.setItem("aihome.tasks.effort", effort);
    else localStorage.removeItem("aihome.tasks.effort");
  }, [filter, effort]);
  useEffect(() => {
    let off = false;
    api
      .tasks({ filter, effort, q: debounced, parked })
      .then((r) => {
        if (off) return;
        setData(r);
        setError(null);
      })
      .catch((e) => !off && setError((e as Error).message));
    return () => {
      off = true;
    };
  }, [filter, effort, debounced, parked, tick]);
  useEffect(() => {
    const onPop = () => setSel(taskFromPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // Task rows and session states both move the list; coalesce bursts.
  useEffect(() => {
    api
      .taskQueue()
      .then((r) => setQueue(r.queue))
      .catch(() => {});
  }, []);
  useLive((e) => {
    if (e.t === "taskqueue") setQueue(e.queue);
    if (e.t === "tasks" || e.t === "sessions" || e.t === "hosted" || e.t === "running" || e.t === "resync") {
      clearTimeout(pending.current);
      pending.current = setTimeout(() => setTick((n) => n + 1), e.t === "tasks" ? 150 : 1200);
    }
  });

  function pick(ident: string | null) {
    navigate(ident ? `/t/${ident.slice(1)}` : "/tasks");
  }

  const groups = useMemo(() => {
    const out = new Map<string, Task[]>();
    for (const t of data?.tasks ?? []) {
      const g = effort ? effort : t.effort ?? t.area ?? "Other";
      out.set(g, [...(out.get(g) ?? []), t]);
    }
    // Biggest groups first, "Other" (no label) last.
    return [...out.entries()].sort((a, b) => (a[0] === "Other" ? 1 : b[0] === "Other" ? -1 : b[1].length - a[1].length));
  }, [data, effort]);

  return (
    <div className="h-full flex min-w-0">
      <div className={`flex flex-col min-w-0 ${sel ? "hidden md:flex md:w-[46%] md:border-r md:border-zinc-800/80" : "flex-1"}`}>
        <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 space-y-1.5">
          <div className="flex items-center gap-2">
            <NavToggle onClick={onToggleNav} />
            <h1 className="text-title font-medium">Tasks</h1>
            <input className="inp !py-1 text-body ml-auto max-w-xs" type="search" placeholder="#n, title, label…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-1 items-center">
            {FILTERS.map((f) => (
              <Chip key={f.key} active={filter === f.key} onClick={() => setFilter(f.key)} title={f.title}>
                {f.label}
              </Chip>
            ))}
            <Chip active={parked} onClick={() => setParked(!parked)} title="show veans:parked tasks">
              parked
            </Chip>
            <span className="w-px h-4 bg-zinc-800 mx-1" />
            <select className="inp !py-0.5 !px-1.5 !text-small max-w-[11rem]" value={effort} onChange={(e) => setEffort(e.target.value)} title="effort">
              <option value="">every effort</option>
              {(data?.efforts ?? []).map((e) => (
                <option key={e.name} value={e.name === "Other" ? "" : e.name} disabled={e.name === "Other"}>
                  {e.name} ({e.open})
                </option>
              ))}
            </select>
          </div>
        </header>
        <div className="flex-1 overflow-y-auto scroll-thin">
          {queue && <QueueStrip q={queue} onOpenSession={onOpenSession} onClose={() => setQueue(null)} />}
          {effort && filter !== "done" && (!queue || queue.state === "finished" || queue.state === "cancelled") && (data?.tasks ?? []).some((t) => t.ready) && (
            <div className="px-3 sm:px-4 py-2 border-b border-zinc-800/60 flex items-center gap-2 text-ui">
              <span className="text-zinc-400">{(data?.tasks ?? []).filter((t) => t.ready).length} ready in {effort}</span>
              <button type="button" className="ml-auto tap btn text-ui" onClick={() => setQueueing(true)} title="work them unattended, a few at a time, daytime only">
                Work the queue ▸
              </button>
            </div>
          )}
          {queueing && <StartQueue effort={effort} machines={machines} onClose={() => setQueueing(false)} onStarted={(q) => { setQueue(q); setQueueing(false); }} />}
          {error && <div className="p-4 text-ui text-red-300">{error}</div>}
          {data && !data.enabled && (
            <div className="p-4 text-ui text-zinc-400">The tasks plugin is off. Turn it on in Settings → Plugins (docs/PLUGINS.md).</div>
          )}
          {data?.enabled && data.tasks.length === 0 && <div className="p-4 text-ui text-zinc-500">No tasks match.</div>}
          {groups.map(([name, list]) => (
            <section key={name}>
              <div className="sticky top-0 z-[1] bg-surface px-3 sm:px-4 py-1 text-meta uppercase tracking-wider text-zinc-500 border-b border-zinc-800/60">
                {name} <span className="text-zinc-600">{list.length}</span>
              </div>
              <ul className="divide-y divide-zinc-800/60">
                {list.map((t) => (
                  <li key={t.ident}>
                    <TaskRow t={t} active={sel === t.ident} onClick={() => pick(t.ident)} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {data?.enabled && (
            <div className="px-4 py-3 text-small text-zinc-600 flex flex-wrap gap-x-3">
              <span>last webhook {data.lastDelivery ? fmtAgo(data.lastDelivery) : "none since the hub started"}</span>
              <span>full sync {data.reconciledAt ? fmtAgo(data.reconciledAt) : "pending"}</span>
              <button
                type="button"
                className="hover:text-zinc-300"
                onClick={() =>
                  api
                    .tasksRefresh()
                    .then(() => setTick((n) => n + 1))
                    .catch((e) => setError((e as Error).message))
                }
              >
                sync now
              </button>
            </div>
          )}
        </div>
      </div>
      {sel && <TaskPane ident={sel} onClose={() => pick(null)} onOpenSession={onOpenSession} tick={tick} machines={machines} />}
    </div>
  );
}

function TaskRow({ t, active, onClick }: { t: Task; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`w-full text-left px-3 sm:px-4 py-2 hover:bg-zinc-800/40 ${active ? "bg-zinc-800/60" : ""}`}>
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="font-mono text-small text-zinc-500 shrink-0">{t.ident}</span>
        <span className="truncate text-body text-zinc-200">{t.title}</span>
      </div>
      <div className="mt-0.5 flex items-center gap-2 flex-wrap">
        <StatusBadge status={t.status} />
        {t.ready && <span className="text-small text-emerald-400">ready</span>}
        {t.blocked_by.length > 0 && <span className="text-small text-zinc-500">blocked by {t.blocked_by.join(" ")}</span>}
        {t.needs_human && <span className="text-small text-amber-300">needs you</span>}
        {t.orphan && (
          <span className="text-small text-amber-400" title="In progress, but no session is on it and nothing changed for a day">
            ⚠ no live session
          </span>
        )}
        <span className="ml-auto">{t.best ? <SessionBadge s={t.best} /> : <span className="text-small text-zinc-600">no session</span>}</span>
      </div>
    </button>
  );
}

/** Vikunja HTML, sanitised, with its TipTap checklists made visible. */
export function TaskHtml({ html, className = "" }: { html: string; className?: string }) {
  const clean = useMemo(() => {
    const s = DOMPurify.sanitize(html ?? "", { ADD_ATTR: ["data-type", "data-checked"] });
    return s.replace(/<li data-type="taskItem" data-checked="(true|false)">/g, (_m, c) => `<li class="tk ${c === "true" ? "tk-done" : ""}">`);
  }, [html]);
  return <div className={`md task-html ${className}`} dangerouslySetInnerHTML={{ __html: clean }} />;
}

const ROLE_TITLE: Record<string, string> = {
  spawned: "started from this task",
  claimed: "ran veans claim on it",
  created: "created the task",
  referenced: "mentioned it (veans update, Refs:)",
  manual: "linked by you",
};

function TaskPane({ ident, onClose, onOpenSession, tick, machines }: { ident: string; onClose: () => void; onOpenSession: (id: string) => void; tick: number; machines: Machine[] }) {
  const [d, setD] = useState<TaskDetail | null>(null);
  const [resolving, setResolving] = useState<null | "new" | "again">(null);
  const [act, setAct] = useState<null | "comment" | "close" | "scrap" | "todo">(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let off = false;
    api
      .task(ident)
      .then((r) => {
        if (off) return;
        setD(r);
        setErr(null);
      })
      .catch((e) => !off && setErr((e as Error).message));
    return () => {
      off = true;
    };
  }, [ident, tick]);
  const t = d?.task;
  const open = !!t && t.status !== "completed" && t.status !== "scrapped";
  const liveSession = d?.sessions.find((s) => s.state !== "archived" && (s.role === "spawned" || s.role === "claimed"));
  const lastWorked = d?.sessions.find((s) => s.role === "spawned" || s.role === "claimed");
  return (
    <div className="flex-1 min-w-0 flex flex-col">
      <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 flex items-start gap-2">
        <button type="button" className="tap text-zinc-400 hover:text-zinc-100 md:hidden" onClick={onClose} title="back to the list">
          ‹
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-ui text-zinc-500">{ident}</span>
            {t && <StatusBadge status={t.status} />}
            {t && (
              <a className="ml-auto text-small text-zinc-500 hover:text-zinc-300 whitespace-nowrap" href={t.url} target="_blank" rel="noreferrer">
                Vikunja ↗
              </a>
            )}
          </div>
          <div className="text-title font-medium text-zinc-100 leading-snug">{t?.title ?? (err ? "" : "…")}</div>
        </div>
        <button type="button" className="tap text-zinc-500 hover:text-zinc-200 hidden md:block" onClick={onClose} title="close">
          ×
        </button>
      </header>
      <div className="flex-1 overflow-y-auto scroll-thin px-3 sm:px-4 py-3 space-y-4">
        {err && <div className="text-ui text-red-300">{err}</div>}
        {t && (
          <>
            {open && (
              <div className="flex flex-wrap gap-2 items-center">
                {liveSession ? (
                  <button type="button" className="tap btn-primary text-body" onClick={() => onOpenSession(liveSession.id)}>
                    Open its session ›
                  </button>
                ) : lastWorked ? (
                  <>
                    <button type="button" className="tap btn-primary text-body" onClick={() => setResolving("again")} title="a fresh session, briefed with what the last one did">
                      Resolve again ▸
                    </button>
                    <button type="button" className="tap btn text-body" onClick={() => onOpenSession(lastWorked.id)} title="reopen the last session and continue it">
                      Continue
                    </button>
                  </>
                ) : (
                  <button type="button" className="tap btn-primary text-body" onClick={() => setResolving("new")} title="start a session briefed on this task">
                    Resolve ▸
                  </button>
                )}
                <span className="ml-auto flex gap-3 text-small">
                  {t.status !== "todo" && !liveSession && (
                    <button type="button" className="text-zinc-400 hover:text-zinc-100" onClick={() => setAct("todo")} title="move it back to Todo">
                      back to Todo
                    </button>
                  )}
                  <button type="button" className="text-zinc-400 hover:text-zinc-100" onClick={() => setAct("close")}>
                    close
                  </button>
                  <button type="button" className="text-zinc-400 hover:text-zinc-100" onClick={() => setAct("scrap")}>
                    scrap
                  </button>
                </span>
              </div>
            )}
            {act && act !== "comment" && t && <TaskAction kind={act} ident={t.ident} onDone={() => setAct(null)} />}
            <div className="flex flex-wrap gap-1 items-center text-small">
              {t.effort && <span className="rounded-full px-2 py-0.5 bg-zinc-800 text-zinc-300">{t.effort}</span>}
              {t.labels
                .filter((l) => !(t.effort && l === `veans:${t.area}`) && !l.startsWith("veans:branch:"))
                .map((l) => (
                  <span key={l} className="rounded-full px-2 py-0.5 border border-zinc-800 text-zinc-500">
                    {l.replace(/^veans:/, "")}
                  </span>
                ))}
              {t.blocked_by.length > 0 && (
                <span className="text-zinc-500">
                  blocked by{" "}
                  {t.blocked_by.map((b) => (
                    <button key={b} type="button" className="font-mono hover:underline mr-1" onClick={() => navigate(`/t/${b.slice(1)}`)}>
                      {b}
                    </button>
                  ))}
                </span>
              )}
              <span className="text-zinc-600 ml-auto">updated {fmtAgo(t.updated_at)}</span>
            </div>

            <Section title={`Sessions (${d.sessions.length})`}>
              {d.sessions.length === 0 && <div className="text-ui text-zinc-500">No session has touched this task yet.</div>}
              <ul className="space-y-1">
                {d.sessions.map((s) => (
                  <li key={s.id}>
                    <button type="button" onClick={() => onOpenSession(s.id)} className="w-full text-left rounded px-2 py-1.5 hover:bg-zinc-800/50">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATE_STYLE[s.state].dot}`} />
                        <span className="truncate text-body text-zinc-200">{s.name}</span>
                        <span className="ml-auto text-small text-zinc-500 whitespace-nowrap">{fmtAgo(s.last_at)}</span>
                      </div>
                      <div className="pl-3.5 text-small text-zinc-500" title={ROLE_TITLE[s.role]}>
                        {s.role} · {s.machine ?? "?"} · {STATE_STYLE[s.state].label}
                      </div>
                      {s.state === "archived" && s.summary && <div className="pl-3.5 text-small text-zinc-400 line-clamp-2">{s.summary}</div>}
                    </button>
                  </li>
                ))}
              </ul>
            </Section>

            {t.description && (
              <Section title="Description">
                <TaskHtml html={t.description} className="text-body" />
              </Section>
            )}

            {d.commits.length > 0 && (
              <Section title={`Commits (${d.commits.length})`}>
                <ul className="space-y-0.5">
                  {d.commits.map((c) => (
                    <li key={c.repo + c.sha} className="flex items-baseline gap-2 text-ui min-w-0">
                      <span className="font-mono text-small text-zinc-500 shrink-0">{c.short}</span>
                      <DeployGlyph d={c.deploy} />
                      <span className="text-small text-zinc-500 shrink-0">{c.repo}</span>
                      <span className="truncate text-zinc-300" title={fmtDateTime(c.date)}>
                        {c.subject}
                      </span>
                      {c.sessions[0] && (
                        <button type="button" className="ml-auto text-small text-zinc-500 hover:text-zinc-200 shrink-0" onClick={() => onOpenSession(c.sessions[0])}>
                          session ›
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section title={`Comments (${d.comments.length})`}>
              {d.comments_error && <div className="text-small text-red-300">Vikunja: {d.comments_error}</div>}
              <TaskAction kind="comment" ident={t.ident} onDone={() => {}} />
              <ul className="space-y-3">
                {[...d.comments].reverse().map((c) => (
                  <li key={c.id}>
                    <div className="text-small text-zinc-500">
                      {c.author} · <span title={fmtDateTime(c.created)}>{fmtAgo(c.created)}</span>
                    </div>
                    <TaskHtml html={c.html} className="text-ui" />
                  </li>
                ))}
              </ul>
            </Section>
          </>
        )}
      </div>
      {resolving && t && (
        <Resolve
          task={t}
          machines={machines}
          again={resolving === "again"}
          onClose={() => setResolving(null)}
          onStarted={(id) => {
            setResolving(null);
            onOpenSession(id);
          }}
        />
      )}
    </div>
  );
}

const ACT: Record<"comment" | "close" | "scrap" | "todo", { placeholder: string; button: string; done: string }> = {
  comment: { placeholder: "Add a comment (posted as the veans bot)", button: "Comment", done: "Commented" },
  close: { placeholder: "What finished it? (posted as the closing comment)", button: "Close task", done: "Closed" },
  scrap: { placeholder: "Why is it being scrapped?", button: "Scrap task", done: "Scrapped" },
  todo: { placeholder: "Why back to Todo? (optional)", button: "Move to Todo", done: "Moved to Todo" },
};

/** One write to Vikunja from the task view; the row refreshes from Vikunja's answer. */
function TaskAction({ kind, ident, onDone }: { kind: keyof typeof ACT; ident: string; onDone: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const a = ACT[kind];
  const needs = kind !== "todo";
  async function go() {
    if (needs && !text.trim()) return;
    setBusy(true);
    try {
      if (kind === "comment") await api.taskComment(ident, text);
      else if (kind === "close") await api.taskClose(ident, text);
      else if (kind === "scrap") await api.taskScrap(ident, text);
      else await api.taskTodo(ident, text);
      toast(`${a.done} ${ident}`);
      setText("");
      onDone();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "failed", { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={`space-y-1.5 ${kind === "comment" ? "mb-3" : "rounded border border-zinc-800 p-2"}`}>
      <textarea
        autoFocus={kind !== "comment"}
        className="inp resize-none text-ui"
        rows={kind === "comment" ? 1 : 2}
        placeholder={a.placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (isSendKey(e)) { e.preventDefault(); go(); } }}
      />
      {(kind !== "comment" || text.trim()) && (
        <div className="flex justify-end gap-2">
          {kind !== "comment" && (
            <button type="button" className="tap btn text-ui" onClick={onDone}>
              Cancel
            </button>
          )}
          <button type="button" className={`tap text-ui ${kind === "scrap" ? "btn" : "btn-primary"}`} disabled={busy || (needs && !text.trim())} onClick={go}>
            {busy ? "…" : a.button}
          </button>
        </div>
      )}
    </div>
  );
}

const ITEM_STYLE: Record<TaskQueue["items"][number]["state"], string> = {
  running: "text-sky-300",
  done: "text-emerald-300",
  scrapped: "text-zinc-500",
  "needs-human": "text-amber-300",
  failed: "text-red-300",
};

function QueueStrip({ q, onOpenSession, onClose }: { q: TaskQueue; onOpenSession: (id: string) => void; onClose: () => void }) {
  const active = q.state === "running" || q.state === "paused";
  const n = (s: string) => q.items.filter((i) => i.state === s).length;
  return (
    <div className={`px-3 sm:px-4 py-2 border-b border-zinc-800/60 space-y-1 ${active ? "bg-sky-950/20" : ""}`}>
      <div className="flex items-center gap-2 text-ui flex-wrap">
        <span className="font-medium text-zinc-200">Queue · {q.effort}</span>
        <span className="text-zinc-500">
          {q.machine} · {q.limit} at a time · {q.state}
          {q.reason ? ` · ${q.reason}` : ""}
        </span>
        <span className="text-small text-zinc-500">
          {n("done")} done · {n("needs-human")} need you · {n("running")} running
        </span>
        {active ? (
          <button
            type="button"
            className="ml-auto text-small text-zinc-400 hover:text-red-300"
            title="start nothing new; sessions already running keep going"
            onClick={() =>
              api
                .taskQueueCancel()
                .catch((e) => toast((e as Error).message, { tone: "error" }))
            }
          >
            cancel
          </button>
        ) : (
          <button type="button" className="ml-auto text-small text-zinc-500 hover:text-zinc-200" onClick={onClose}>
            dismiss
          </button>
        )}
      </div>
      <ul className="text-small space-y-0.5">
        {q.items.map((i) => (
          <li key={i.ident} className="flex items-baseline gap-2 min-w-0">
            <button type="button" className="font-mono text-zinc-500 hover:underline shrink-0" onClick={() => navigate(`/t/${i.ident.slice(1)}`)}>
              {i.ident}
            </button>
            <span className="truncate text-zinc-300">{i.title}</span>
            <span className={`shrink-0 ${ITEM_STYLE[i.state]}`} title={i.note}>
              {i.state === "needs-human" ? "needs you" : i.state}
            </span>
            {i.sessionId && (
              <button type="button" className="shrink-0 text-zinc-500 hover:text-zinc-200" onClick={() => onOpenSession(i.sessionId!)}>
                session ›
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function StartQueue({ effort, machines, onClose, onStarted }: { effort: string; machines: Machine[]; onClose: () => void; onStarted: (q: TaskQueue) => void }) {
  const hosts = machines.filter((m) => m.online && m.hosts);
  const [machine, setMachine] = useState(hosts.find((m) => m.id === cfg.defaultMachine)?.id ?? hosts[0]?.id ?? "");
  const [limit, setLimit] = useState(1);
  const [mode, setMode] = useState("auto");
  const [err, setErr] = useState("");
  return (
    <Sheet title={`Work the ${effort} queue`} onClose={onClose}>
      <div className="text-ui text-zinc-400">
        Starts a briefed session for each ready task, {limit} at a time, until none are left. Each one ends closed or labelled veans:{cfg.needsLabel} with a proposal; a session idle {cfg.queueIdleMinutes} minutes with neither gets
        that label.{cfg.features.schedules ? " Nothing new starts while a schedule rule pauses unattended work." : ""} The queue lives in the hub&apos;s memory and stops if the hub restarts.
      </div>
      <div className="flex flex-wrap gap-2 text-ui">
        <label className="flex items-center gap-1.5">
          <span className="text-zinc-500">on</span>
          <select className="inp !py-1 !w-auto" value={machine} onChange={(e) => setMachine(e.target.value)}>
            {hosts.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-zinc-500">at a time</span>
          <select className="inp !py-1 !w-auto" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
            <option value={1}>1</option>
            <option value={2}>2</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-zinc-500">mode</span>
          <select className="inp !py-1 !w-auto" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="auto">Auto · approves</option>
            <option value="default">Normal · asks</option>
            <option value="acceptEdits">Accept edits</option>
          </select>
        </label>
      </div>
      {err && <div className="text-ui text-red-400">{err}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="tap btn text-body" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="tap btn-primary text-body"
          disabled={!machine}
          onClick={() =>
            api
              .taskQueueStart({ effort, machine, limit, mode })
              .then((r) => onStarted(r.queue))
              .catch((e) => setErr(e instanceof ApiError ? e.message : "failed"))
          }
        >
          Start
        </button>
      </div>
    </Sheet>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="text-meta uppercase tracking-wider text-zinc-500 mb-1.5">{title}</h2>
      {children}
    </section>
  );
}
