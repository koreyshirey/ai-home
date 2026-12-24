import { useEffect, useRef, useState } from "react";
import { api, fmtAgo, fmtDateTime } from "./api";
import type { CommitDeploy, DeployRun, DeployState, Runnable, SemTask } from "./types";
import { Chip, NavToggle, Sheet, toast } from "./ui";
import { useLive } from "./useLive";
import { navigate } from "./Tasks";
import { RunControl, glyphOf, useCatalog } from "./RunControl";
import type { TemplateDetail } from "./types";
import { Schedules } from "./Schedules";
import { cfg } from "./config";

// the design notes: runs of the deploy host's queue and Semaphore, tied to the
// commits and sessions behind them.

export const deployUrl = (run: string) => `/deploys/${encodeURIComponent(run)}`;
export const openDeploy = (run: string) => navigate(deployUrl(run));

export function runFromPath(): string | null {
  const m = location.pathname.match(/^\/deploys\/(?!template\/|schedules$)(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** /deploys/schedules: the schedule rules (#559). */
export const schedulesFromPath = () => location.pathname === "/deploys/schedules";

export function templateFromPath(): string | null {
  const m = location.pathname.match(/^\/deploys\/template\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

const LOOK: Record<DeployState | "running" | "waiting", { glyph: string; cls: string; label: string }> = {
  queued: { glyph: "◷", cls: "text-zinc-300", label: "queued" },
  waiting: { glyph: "◷", cls: "text-zinc-300", label: "waiting" },
  held: { glyph: "⏸", cls: "text-sky-300", label: "held" },
  deploying: { glyph: "⟳", cls: "text-amber-300", label: "deploying" },
  running: { glyph: "⟳", cls: "text-amber-300", label: "running" },
  succeeded: { glyph: "✓", cls: "text-emerald-400", label: "deployed" },
  failed: { glyph: "✗", cls: "text-red-400", label: "failed" },
  nothing: { glyph: "·", cls: "text-zinc-500", label: "nothing to deploy" },
  unknown: { glyph: "?", cls: "text-zinc-500", label: "unknown (dispatcher gone?)" },
};

/** Semaphore's task statuses onto the same look. */
function taskLook(status: string) {
  if (status === "success") return LOOK.succeeded;
  if (status === "error" || status === "TIMEOUT" || status === "stopped" || status === "rejected") return { ...LOOK.failed, label: status };
  if (status === "running" || status === "starting" || status === "dispatched") return LOOK.running;
  if (status === "waiting") return LOOK.waiting;
  return { glyph: "·", cls: "text-zinc-500", label: status };
}

function stateText(d: { state: DeployState; services: string[]; heldReason: string | null; queuePosition: number | null }) {
  const svc = d.services.length ? ` ${d.services.join(", ")}` : "";
  switch (d.state) {
    case "queued":
      return `queued${d.queuePosition ? ` #${d.queuePosition}` : ""}${svc}`;
    case "held":
      return `held${svc}${d.heldReason ? `: ${d.heldReason.split(". Re-checking")[0]}` : ""}`;
    case "deploying":
      return `deploying${svc}`;
    case "succeeded":
      return `deployed${svc}`;
    case "failed":
      return `failed${svc}`;
    default:
      return LOOK[d.state].label;
  }
}

const live = (s: DeployState) => s === "queued" || s === "held" || s === "deploying";

/** The glyph a commit row carries: what its push did. */
export function DeployGlyph({ d }: { d: CommitDeploy | null | undefined }) {
  if (!d) return null;
  const l = LOOK[d.state];
  return (
    <span
      role="link"
      title={stateText(d)}
      className={`shrink-0 text-small cursor-pointer hover:brightness-125 ${l.cls} ${d.state === "deploying" ? "animate-pulse" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        openDeploy(d.run);
      }}
    >
      {l.glyph}
    </span>
  );
}

/** One line in a commit's detail: "Deploy ✓ deployed home-app · 3 min ago". */
export function DeployLine({ d }: { d: CommitDeploy | null | undefined }) {
  if (!d) return null;
  const l = LOOK[d.state];
  return (
    <button type="button" className={`text-small mt-1 hover:brightness-125 ${l.cls}`} onClick={() => openDeploy(d.run)}>
      {l.glyph} {stateText(d)}
      {d.endedAt && !live(d.state) ? <span className="text-zinc-500"> · {fmtAgo(d.endedAt)}</span> : null}
    </button>
  );
}

/**
 * The session header's live chip: a run this session's commits rode that is
 * active or ended within the hour. Refetches on the hub's "deploys" broadcast.
 */
export function SessionDeployChip({ sessionId }: { sessionId: string }) {
  const [runs, setRuns] = useState<DeployRun[]>([]);
  const load = useRef(() => {});
  load.current = () => {
    api.sessionDeploys(sessionId).then((r) => setRuns(r.runs)).catch(() => {});
  };
  useEffect(() => {
    setRuns([]);
    load.current();
    // An "ended an hour ago" chip has to go away without a broadcast.
    const t = setInterval(() => load.current(), 60_000);
    return () => clearInterval(t);
  }, [sessionId]);
  useLive((e) => {
    if (e.t === "deploys" || e.t === "resync") load.current();
  });
  if (!runs.length) return null;
  const r = runs[0];
  const l = LOOK[r.state];
  return (
    <button
      type="button"
      onClick={() => openDeploy(r.id)}
      title={runs.map((x) => `${x.repo ?? x.service}: ${stateText(x)}`).join("\n")}
      // A line in the open header's details, never the title row; it may wrap.
      className={`text-left hover:brightness-125 ${l.cls}`}
    >
      <span className={r.state === "deploying" ? "animate-pulse" : ""}>{l.glyph}</span> {stateText(r)}
      {runs.length > 1 && <span className="text-zinc-500"> +{runs.length - 1}</span>}
    </button>
  );
}

/** The nav footer's link, with a dot while something is queued, held or deploying. */
export function useDeploysActive(): boolean {
  const [active, setActive] = useState(false);
  const load = useRef(() => {});
  load.current = () => {
    if (!cfg.features.deploys) return;
    api.deploysActive().then((r) => setActive(r.active)).catch(() => {});
  };
  useEffect(() => {
    load.current();
  }, []);
  useLive((e) => {
    if (e.t === "deploys" || e.t === "resync") load.current();
  });
  return active;
}

function dur(a: number | null, b: number | null) {
  if (!a) return "";
  const s = Math.max(0, Math.round(((b ?? Date.now()) - a) / 1000));
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`;
}

function runTitle(r: DeployRun) {
  if (r.kind === "push") return `push ${r.sha}${r.repo && r.repo !== cfg.deploys.repo ? ` · ${r.repo}` : ""}`;
  if (r.kind === "preview") return `preview ${r.service}`;
  return `run ${r.service}`;
}

type Item = { k: "run"; at: number; run: DeployRun } | { k: "sem"; at: number; task: SemTask };

/** /deploys: the timeline, a run's detail, and "Run…". */
export function Deploys({ onOpenSession, onToggleNav }: { onOpenSession: (id: string) => void; onToggleNav: () => void }) {
  const [sel, setSel] = useState<string | null>(runFromPath());
  const [tpl, setTpl] = useState<string | null>(templateFromPath());
  const [sched, setSched] = useState(schedulesFromPath());
  const [semSel, setSemSel] = useState<SemTask | null>(null);
  const [data, setData] = useState<Awaited<ReturnType<typeof api.deploys>> | null>(null);
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    const onPop = () => {
      setSel(runFromPath());
      setTpl(templateFromPath());
      setSched(schedulesFromPath());
      setSemSel(null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const load = useRef(() => {});
  load.current = () => {
    api
      .deploys({ limit: 80, q: debounced || undefined })
      .then((r) => {
        setData(r);
        setErr("");
      })
      .catch((e) => setErr(e.message));
  };
  useEffect(() => {
    load.current();
  }, [debounced]);
  // Semaphore-only tasks have no broadcast: poll while the page is open.
  useEffect(() => {
    const t = setInterval(() => load.current(), 10_000);
    return () => clearInterval(t);
  }, []);
  useLive((e) => {
    if (e.t === "deploys" || e.t === "resync") load.current();
  });

  const items: Item[] = [
    ...(data?.runs ?? []).map((run) => ({ k: "run" as const, at: run.startedAt ?? run.queuedAt ?? 0, run })),
    ...(data?.external ?? []).map((task) => ({ k: "sem" as const, at: task.startedAt ?? task.createdAt ?? 0, task })),
  ].sort((a, b) => b.at - a.at);
  const detail = sel || semSel || tpl || sched;

  return (
    <div className="h-full flex min-w-0">
      <div className={`flex flex-col min-w-0 ${detail ? "hidden md:flex md:w-[46%] md:border-r md:border-zinc-800/80" : "flex-1"}`}>
        <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 space-y-1.5">
          <div className="flex items-center gap-2">
            <NavToggle onClick={onToggleNav} />
            <h1 className="text-title font-medium">Deploys</h1>
            <input className="inp !py-1 text-body ml-auto max-w-xs" type="search" placeholder="service, sha, task id…" value={q} onChange={(e) => setQ(e.target.value)} />
            {cfg.features.schedules && (
              <button type="button" className="btn !py-1 shrink-0" onClick={() => navigate("/deploys/schedules")} title="when agents may not run templates">
                Schedules
              </button>
            )}
            <button type="button" className="btn !py-1 shrink-0" onClick={() => setRunning(true)}>
              Run…
            </button>
          </div>
          {data?.semaphoreError && <div className="text-small text-amber-300">Semaphore: {data.semaphoreError} (status from the deploy log only)</div>}
          {err && <div className="text-small text-red-300">{err}</div>}
        </header>
        <ul className="flex-1 overflow-y-auto scroll-thin divide-y divide-zinc-800/60">
          {data && items.length === 0 && <li className="p-4 text-ui text-zinc-500">No deploys{debounced ? " match" : " yet"}.</li>}
          {items.map((it) =>
            it.k === "run" ? (
              <li key={it.run.id}>
                <RunRow r={it.run} active={sel === it.run.id} onClick={() => navigate(deployUrl(it.run.id))} />
              </li>
            ) : (
              <li key={`sem${it.task.id}`}>
                <SemRow t={it.task} active={semSel?.id === it.task.id} onClick={() => { if (sel || tpl || sched) navigate("/deploys"); setSemSel(it.task); }} />
              </li>
            ),
          )}
        </ul>
      </div>
      {sched && cfg.features.schedules ? (
        <div className="flex-1 min-w-0 flex flex-col">
          <Schedules onClose={() => navigate("/deploys")} />
        </div>
      ) : tpl ? (
        <div className="flex-1 min-w-0 flex flex-col">
          <TemplatePage t={tpl} onClose={() => navigate("/deploys")} />
        </div>
      ) : sel ? (
        <div className="flex-1 min-w-0 flex flex-col">
          <RunDetail id={sel} onClose={() => navigate("/deploys")} onOpenSession={onOpenSession} semaphoreUrl={data?.semaphoreUrl} />
        </div>
      ) : semSel ? (
        <div className="flex-1 min-w-0 flex flex-col">
          <DetailHead title={`${semSel.templateName}`} sub={`task ${semSel.id} · started in Semaphore${semSel.user ? ` by ${semSel.user}` : ""} · ${fmtDateTime(semSel.startedAt ?? semSel.createdAt)}`} onClose={() => setSemSel(null)} />
          <div className="flex-1 overflow-y-auto scroll-thin">
            <TaskBlock t={{ id: semSel.id, name: semSel.templateName, template: semSel.template, status: semSel.status, startedAt: semSel.startedAt, endedAt: semSel.endedAt }} open />
          </div>
        </div>
      ) : null}
      {running && <RunSheet onClose={() => setRunning(false)} onQueued={() => load.current()} />}
    </div>
  );
}

function RunRow({ r, active, onClick }: { r: DeployRun; active: boolean; onClick: () => void }) {
  const l = LOOK[r.state];
  return (
    <button type="button" onClick={onClick} className={`w-full text-left px-3 sm:px-4 py-2 hover:bg-zinc-800/50 ${active ? "bg-zinc-800/70" : ""}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 w-4 text-center ${l.cls} ${r.state === "deploying" ? "animate-pulse" : ""}`} title={l.label}>
          {l.glyph}
        </span>
        <span className="text-body truncate flex-1">{r.services.length ? r.services.join(", ") : r.commits[0]?.subject ?? "—"}</span>
        <span className="text-small text-zinc-500 shrink-0">{fmtAgo(r.startedAt ?? r.queuedAt)}</span>
      </div>
      <div className="flex items-center gap-2 mt-0.5 pl-6 text-small text-zinc-500 min-w-0">
        <span className="font-mono text-zinc-400 shrink-0">{runTitle(r)}</span>
        <span className={`shrink-0 ${l.cls}`}>{stateText({ ...r, services: [] })}</span>
        {r.by && <span className="shrink-0">by {r.by}</span>}
        {r.sessions[0] && <span className="truncate text-zinc-400">⤴ {r.sessions[0].name ?? r.sessions[0].session_id.slice(0, 8)}</span>}
        <span className="ml-auto tabular-nums shrink-0">{dur(r.startedAt, r.endedAt)}</span>
      </div>
    </button>
  );
}

function SemRow({ t, active, onClick }: { t: SemTask; active: boolean; onClick: () => void }) {
  const l = taskLook(t.status);
  return (
    <button type="button" onClick={onClick} className={`w-full text-left px-3 sm:px-4 py-2 hover:bg-zinc-800/50 ${active ? "bg-zinc-800/70" : ""}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className={`shrink-0 w-4 text-center ${l.cls}`} title={l.label}>
          {l.glyph}
        </span>
        <span className="text-body truncate flex-1">{t.templateName}</span>
        <span className="text-small text-zinc-500 shrink-0">{fmtAgo(t.startedAt ?? t.createdAt)}</span>
      </div>
      <div className="flex items-center gap-2 mt-0.5 pl-6 text-small text-zinc-500">
        <span className="font-mono text-zinc-400">task {t.id}</span>
        <span>Semaphore{t.user ? ` · ${t.user}` : ""}</span>
        <span className="ml-auto tabular-nums">{dur(t.startedAt, t.endedAt)}</span>
      </div>
    </button>
  );
}

function DetailHead({ title, sub, onClose, children }: { title: string; sub: string; onClose: () => void; children?: React.ReactNode }) {
  return (
    <div className="border-b border-zinc-800/80 px-3 sm:px-4 py-2">
      <div className="flex items-start gap-2">
        <button type="button" className="text-zinc-400 hover:text-zinc-100 md:hidden" onClick={onClose}>
          ←
        </button>
        <div className="min-w-0 flex-1">
          <div className="font-medium text-title truncate">{title}</div>
          <div className="text-small text-zinc-500 mt-0.5">{sub}</div>
          {children}
        </div>
        <button type="button" className="text-zinc-400 hover:text-zinc-100 hidden md:block" onClick={onClose} title="close">
          ×
        </button>
      </div>
    </div>
  );
}

function RunDetail({ id, onClose, onOpenSession, semaphoreUrl }: { id: string; onClose: () => void; onOpenSession: (id: string) => void; semaphoreUrl?: string }) {
  const [r, setR] = useState<DeployRun | null>(null);
  const [err, setErr] = useState("");
  const load = useRef(() => {});
  load.current = () => {
    api
      .deploy(id)
      .then((x) => {
        setR(x.run);
        setErr("");
      })
      .catch((e) => setErr(e.message));
  };
  useEffect(() => {
    setR(null);
    load.current();
  }, [id]);
  useLive((e) => {
    if ((e.t === "deploys" && e.runs.includes(id)) || e.t === "resync") load.current();
  });

  if (err) return <div className="p-3 text-ui text-red-300">{err}</div>;
  if (!r) return <div className="p-3 text-ui text-zinc-500">Loading…</div>;
  const l = LOOK[r.state];
  const when = [r.queuedAt && `queued ${fmtDateTime(r.queuedAt)}`, r.startedAt && r.startedAt !== r.queuedAt && `started ${fmtDateTime(r.startedAt)}`, r.endedAt && `took ${dur(r.startedAt ?? r.queuedAt, r.endedAt)}`].filter(Boolean).join(" · ");
  return (
    <div className="h-full flex flex-col min-h-0">
      <DetailHead title={r.services.length ? r.services.join(", ") : runTitle(r)} sub={`${runTitle(r)}${r.by ? ` · by ${r.by}` : ""} · ${when}`} onClose={onClose}>
        <div className={`text-ui mt-1 ${l.cls}`}>
          {l.glyph} {stateText(r)}
        </div>
        {r.state === "failed" && <FixIt r={r} onOpenSession={onOpenSession} />}
        {r.state === "held" && r.kind === "push" && r.sha && <Release r={r} onDone={() => load.current()} />}
        {r.sessions.length > 0 && (
          <div className="text-small mt-1 flex flex-wrap gap-2">
            {r.sessions.map((s) => (
              <button key={s.session_id} type="button" className="text-amber-300/90 hover:text-amber-200" onClick={() => onOpenSession(s.session_id)}>
                ⤴ {s.name ?? s.session_id.slice(0, 8)}
              </button>
            ))}
          </div>
        )}
      </DetailHead>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {r.notes.length > 0 && (
          <div className="px-3 sm:px-4 py-2 border-b border-zinc-800/60 space-y-0.5">
            {r.notes.map((n, i) => (
              <div key={i} className="text-small text-zinc-400 break-words">
                {n}
              </div>
            ))}
          </div>
        )}
        {r.tasks.length === 0 && <div className="px-3 sm:px-4 py-2 text-small text-zinc-500 border-b border-zinc-800/60">No Semaphore tasks{live(r.state) ? " yet" : ""}.</div>}
        {r.tasks.map((t, i) => (
          <TaskBlock key={t.id} t={t} open={r.tasks.length === 1 || t.status !== "success" || i === r.tasks.length - 1} />
        ))}
        {r.commits.length > 0 && (
          <div className="px-3 sm:px-4 py-2">
            <div className="text-small text-zinc-500 mb-1">
              {r.commits.length} commit{r.commits.length === 1 ? "" : "s"} in this push
            </div>
            {r.commits.map((c) => (
              <button key={c.sha} type="button" className="w-full text-left flex gap-2 py-0.5 text-ui hover:text-zinc-100 text-zinc-300 min-w-0" onClick={() => navigate(`/commits/${c.repo}/${c.sha}`)}>
                <span className="font-mono text-small text-amber-300/90 shrink-0">{c.short}</span>
                <span className="truncate">{c.subject ?? "(not scanned yet)"}</span>
              </button>
            ))}
          </div>
        )}
        {semaphoreUrl && r.tasks[0] && (
          <div className="px-3 sm:px-4 py-2 text-small flex gap-4">
            <a className="text-zinc-500 hover:text-zinc-300" href={`${semaphoreUrl}/project/1/history`} target="_blank" rel="noreferrer">
              open Semaphore ↗
            </a>
            <button type="button" className="text-zinc-500 hover:text-zinc-300" onClick={() => navigate(`/deploys/template/${r.tasks[0].template}`)}>
              template history ›
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Release now on a held push (#559): the deploy host re-checks it as the
 * owner, so no schedule rule applies; "also skip" drops its other preflight checks too.
 */
function Release({ r, onDone }: { r: DeployRun; onDone: () => void }) {
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function go() {
    setBusy(true);
    setMsg(null);
    try {
      const x = await api.releaseDeploy(r.id, override);
      setMsg({ ok: x.ok, text: x.message });
      if (x.ok) setTimeout(onDone, 2000);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-2 space-y-1.5 rounded-md border border-sky-500/30 bg-sky-500/5 px-2.5 py-2">
      <div className="text-small text-zinc-300">Release now deploys it as you: no schedule rule applies to you. The deploy host&apos;s other preflight checks still run unless you skip them.</div>
      <label className="flex items-center gap-2 text-small text-zinc-400 cursor-pointer">
        <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
        also skip the other preflight checks
      </label>
      <button type="button" className="btn-primary !py-1" disabled={busy} onClick={go}>
        {busy ? "Releasing…" : "Release now"}
      </button>
      {msg && <div className={`text-small ${msg.ok ? "text-emerald-300" : "text-red-300"}`}>{msg.text}</div>}
    </div>
  );
}

/**
 * "Fix it" on a failed run: send the failure (tasks, notes, commits, log tail)
 * to a session that made the push, or start a new one (on the default
 * machine) in its own workspace.
 */
function FixIt({ r, onOpenSession }: { r: DeployRun; onOpenSession: (id: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  async function fix(b: { sessionId?: string; machine?: string }, key: string) {
    setBusy(key);
    try {
      const x = await api.fixDeploy(r.id, b);
      toast(b.sessionId ? "Sent to the session" : "Started a fix session");
      onOpenSession(x.session);
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setBusy(null);
    }
  }
  const btn = "rounded px-2 py-0.5 border border-zinc-700 hover:bg-zinc-800 text-small disabled:opacity-50";
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      <span className="text-small text-zinc-400">Fix it:</span>
      {r.sessions.slice(0, 3).map((s) => (
        <button key={s.session_id} type="button" className={btn} disabled={!!busy} onClick={() => fix({ sessionId: s.session_id }, s.session_id)} title="send the failure and its log to this session">
          {busy === s.session_id ? "Sending…" : `→ ${(s.name ?? s.session_id.slice(0, 8)).slice(0, 32)}`}
        </button>
      ))}
      <button type="button" className={`${btn} text-amber-200`} disabled={!!busy} onClick={() => fix({ machine: cfg.defaultMachine || undefined }, "new")} title="a new session in its own workspace, briefed with the failure">
        {busy === "new" ? "Starting…" : "+ new session"}
      </button>
    </div>
  );
}

/** One Semaphore task with its log tail (live while it runs). */
function TaskBlock({ t, open: initiallyOpen }: { t: { id: number; name: string; template: number; status: string; startedAt: number | null; endedAt: number | null }; open?: boolean }) {
  const [open, setOpen] = useState(!!initiallyOpen);
  const [out, setOut] = useState<Awaited<ReturnType<typeof api.taskOutput>> | null>(null);
  const pre = useRef<HTMLPreElement>(null);
  const status = out?.status ?? t.status;
  const l = taskLook(status);
  const running = ["running", "waiting", "starting", "dispatched"].includes(status);
  useEffect(() => {
    if (!open) return;
    let stop = false;
    const get = () =>
      api
        .taskOutput(t.id)
        .then((o) => !stop && setOut(o))
        .catch(() => {});
    get();
    const iv = running ? setInterval(get, 3000) : undefined;
    return () => {
      stop = true;
      clearInterval(iv);
    };
  }, [open, t.id, running]);
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [out]);
  return (
    <div className="border-b border-zinc-800/60">
      <button type="button" onClick={() => setOpen(!open)} className="w-full text-left px-3 sm:px-4 py-1.5 flex items-center gap-2 text-ui hover:bg-zinc-800/40">
        <span className="text-zinc-500">{open ? "▾" : "▸"}</span>
        <span className={`${l.cls} ${running ? "animate-pulse" : ""}`}>{l.glyph}</span>
        <span className="truncate flex-1">{t.name}</span>
        <span className="text-small text-zinc-500 font-mono shrink-0">
          task {t.id} · tpl {t.template}
        </span>
        <span className="text-small text-zinc-500 tabular-nums shrink-0">{dur(t.startedAt, t.endedAt)}</span>
      </button>
      {open && (
        <div className="pb-2">
          {out?.error && <div className="px-4 text-small text-amber-300">{out.error}</div>}
          {out && !out.error && out.lines.length === 0 && <div className="px-4 text-small text-zinc-500">No output yet.</div>}
          {out && out.lines.length > 0 && (
            <pre ref={pre} className="text-meta sm:text-small leading-4 font-mono overflow-auto scroll-thin bg-zinc-950/60 max-h-[55vh] px-3 py-1 whitespace-pre-wrap break-words">
              {out.lines.map((x) => x.text).join("\n")}
            </pre>
          )}
          {out?.url && (
            <a className="px-4 text-small text-zinc-500 hover:text-zinc-300" href={out.url} target="_blank" rel="noreferrer">
              task {t.id} in Semaphore ↗
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * "Run…": the templates runnable.txt allows, through the deploy host's preflight and
 * queue (RunControl: warnings, refusal and "Run anyway", live status).
 */
function RunSheet({ onClose }: { onClose: () => void; onQueued?: () => void }) {
  const cat = useCatalog();
  const [filter, setFilter] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const list = (cat?.templates ?? []).filter((t) => t.runnable).sort((a, b) => a.name.localeCompare(b.name));
  const shown = list.filter((t) => !filter || t.name.includes(filter.toLowerCase()));
  const t = list.find((x) => x.name === pick) ?? null;
  return (
    <Sheet title="Run a template" onClose={onClose}>
      <div className="space-y-2">
        <p className="text-small text-zinc-500">The templates agents may run (the deploys repo&apos;s runnable list). A Run from here is yours: no schedule rule applies to you; the deploy host&apos;s other preflight checks still do unless you override. It joins the deploy queue on {cfg.deploys.runnerName}. Anything not listed stays in the Semaphore UI.</p>
        <input className="inp text-body" type="search" placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus />
        {cat?.error && <div className="text-small text-red-300">{cat.error}</div>}
        <div className="max-h-[40vh] overflow-y-auto scroll-thin flex flex-wrap gap-1">
          {!cat && <span className="text-small text-zinc-500">Loading…</span>}
          {shown.map((r) => (
            <Chip key={r.name} active={pick === r.name} onClick={() => setPick(r.name)} title={r.id ? `template ${r.id}${r.preview ? " · preview" : ""}` : "no id yet"}>
              {r.name}
              {r.approval ? " ⚑" : ""}
            </Chip>
          ))}
        </div>
        {t && (
          <div className="border-t border-zinc-800/80 pt-2 space-y-1.5">
            <div className="text-ui flex items-center gap-2">
              <span className="font-medium">{t.name}</span>
              <span className="text-zinc-500 font-mono text-small">{t.id ? `tpl ${t.id}` : "no id yet"}</span>
              <button type="button" className="ml-auto text-small text-zinc-400 hover:text-zinc-200" onClick={() => { onClose(); navigate(`/deploys/template/${encodeURIComponent(String(t.id ?? t.name))}`); }}>
                history ›
              </button>
            </div>
            <RunControl key={t.name} t={t} />
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** /deploys/template/<id>: one template's runs, success rate, warnings, and Run. */
function TemplatePage({ t, onClose }: { t: string; onClose: () => void }) {
  const [d, setD] = useState<TemplateDetail | null>(null);
  const [err, setErr] = useState("");
  const [task, setTask] = useState<number | null>(null);
  const load = useRef(() => {});
  load.current = () => {
    api
      .deployTemplate(t)
      .then((x) => {
        setD(x);
        setErr("");
      })
      .catch((e) => setErr(e.message));
  };
  useEffect(() => {
    setD(null);
    setTask(null);
    load.current();
  }, [t]);
  useLive((e) => {
    if (e.t === "deploys" || e.t === "resync") load.current();
  });
  if (err) return <div className="p-3 text-ui text-red-300">{err}</div>;
  if (!d) return <div className="p-3 text-ui text-zinc-500">Loading…</div>;
  const tp = d.template;
  const pct = d.stats.success === null ? "—" : `${Math.round(d.stats.success * 100)}%`;
  return (
    <div className="h-full flex flex-col min-h-0">
      <DetailHead title={tp.name} sub={`${tp.id ? `template ${tp.id}` : "no id yet"} · ${tp.playbook}${tp.service ? ` · deploys ${tp.service}` : ""}`} onClose={onClose}>
        <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-small text-zinc-400 mt-1">
          <span>{d.stats.runs} recent runs</span>
          <span>{pct} succeeded</span>
          {d.stats.medianMs !== null && <span>typically {dur(0, d.stats.medianMs)}</span>}
          {tp.id && (
            <a className="hover:text-zinc-200" href={`${d.semaphoreUrl}/project/${d.project}/templates/${tp.id}`} target="_blank" rel="noreferrer">
              open in Semaphore ↗
            </a>
          )}
        </div>
        {d.warnings.map((w, i) => (
          <div key={i} className="text-small text-amber-300 mt-1">
            ⚠ {w}
          </div>
        ))}
        <div className="mt-1.5">
          {tp.runnable ? <RunControl t={tp} /> : <span className="text-small text-zinc-500">{tp.service ? "Deploys with a push to its repo (or stack_deploy)." : "Not runnable from AI Home: network, gate, pve/unas and the like stay in the Semaphore UI."}</span>}
        </div>
      </DetailHead>
      <div className="flex-1 overflow-y-auto scroll-thin">
        {d.error && <div className="px-3 sm:px-4 py-2 text-small text-amber-300">{d.error}</div>}
        {d.runs.length === 0 && !d.error && <div className="px-3 sm:px-4 py-2 text-small text-zinc-500">No runs in Semaphore's recent history.</div>}
        <ul className="divide-y divide-zinc-800/60">
          {d.runs.map((r) => {
            const g = glyphOf(r.status);
            return (
              <li key={r.id}>
                <button
                  type="button"
                  className={`w-full text-left px-3 sm:px-4 py-1.5 flex items-center gap-2 text-ui hover:bg-zinc-800/40 ${task === r.id ? "bg-zinc-800/60" : ""}`}
                  onClick={() => (r.run ? navigate(deployUrl(r.run)) : setTask(task === r.id ? null : r.id))}
                >
                  <span className={`w-4 text-center ${g.cls}`}>{g.g}</span>
                  <span className="font-mono text-small text-zinc-400">task {r.id}</span>
                  <span className="text-small text-zinc-500 truncate flex-1">{r.run ? r.run.replace(/:\d{10,}$/, "") : r.user ? `Semaphore · ${r.user}` : "Semaphore"}</span>
                  <span className="text-small text-zinc-500 tabular-nums shrink-0">{dur(r.startedAt, r.endedAt)}</span>
                  <span className="text-small text-zinc-500 shrink-0 w-16 text-right">{fmtAgo(r.startedAt)}</span>
                </button>
                {task === r.id && <TaskBlock t={{ id: r.id, name: tp.name, template: tp.id ?? 0, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt }} open />}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
