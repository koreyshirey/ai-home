import { useEffect, useState } from "react";
import { isSendKey } from "./sendKey";
import { api, ApiError } from "./api";
import type { Machine, Task } from "./types";
import { Sheet } from "./ui";
import { activeRules, windowLabel, type Rule } from "./schedulePolicy";
import { cfg } from "./config";

/**
 * Resolve (the design notes): start a session briefed on a task, in its
 * own workspace, in Auto. The brief is the hub's; the sheet previews it.
 */
export function Resolve({ task, machines, onClose, onStarted, again }: { task: Pick<Task, "ident" | "title">; machines: Machine[]; onClose: () => void; onStarted: (id: string) => void; again?: boolean }) {
  const hosts = machines.filter((m) => m.online && m.hosts);
  const [machine, setMachine] = useState(hosts.find((m) => m.id === cfg.defaultMachine)?.id ?? hosts[0]?.id ?? "");
  const [mode, setMode] = useState("auto");
  const [model, setModel] = useState("");
  const [useWs, setUseWs] = useState(true);
  const [note, setNote] = useState("");
  const [brief, setBrief] = useState<string | null>(null);
  const [showBrief, setShowBrief] = useState(false);
  const [err, setErr] = useState("");
  const [live, setLive] = useState<{ session: string; machine: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const wsOk = !!machines.find((m) => m.id === machine)?.ws;
  // Schedule rules in force now for what this session would do (#559):
  // its own template runs ("claude") and its pushes ("push").
  const [held, setHeld] = useState<Rule[]>([]);
  const [tz, setTz] = useState("");
  useEffect(() => {
    if (!cfg.features.schedules) return;
    let gone = false;
    api
      .schedules()
      .then((v) => {
        if (!gone && v.policy) setTz(v.policy.timezone ?? "");
        if (!gone && v.policy) setHeld(activeRules(v.policy).filter((r) => r.who.includes("claude") || r.who.includes("push")));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (!showBrief) return;
    const t = setTimeout(() => {
      api
        .taskBrief(task.ident, note)
        .then((r) => setBrief(r.brief))
        .catch(() => setBrief(null));
    }, 300);
    return () => clearTimeout(t);
  }, [showBrief, note, task.ident]);

  async function start(force = false) {
    if (!machine) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api.taskSpawn(task.ident, { machine, mode, model: model || null, workspace: useWs && wsOk, note, again: force || again });
      onStarted(r.id);
    } catch (e) {
      const b = e instanceof ApiError ? e.body : {};
      if (typeof b.session === "string") setLive({ session: b.session, machine: String(b.machine ?? "") });
      setErr(e instanceof ApiError ? e.message : "failed");
      setBusy(false);
    }
  }

  return (
    <Sheet title={`${again ? "Resolve again" : "Resolve"} ${task.ident}`} onClose={onClose}>
      <div className="text-body text-zinc-300 leading-snug">{task.title}</div>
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
          <span className="text-zinc-500">mode</span>
          <select className="inp !py-1 !w-auto" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="auto">Auto · approves</option>
            <option value="default">Normal · asks</option>
            <option value="acceptEdits">Accept edits</option>
            <option value="plan">Plan · read-only</option>
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-zinc-500">model</span>
          <input className="inp !py-1 !w-32" list="resolve-models" placeholder="default" value={model} onChange={(e) => setModel(e.target.value)} />
          <datalist id="resolve-models">
            {["opus", "sonnet", "haiku", "fable", "opus[1m]"].map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
      </div>
      <label className={`flex items-center gap-2 text-ui ${wsOk ? "" : "opacity-50"}`} title={wsOk ? "Its own git worktrees, branch ws/<id>; it lands with ws land" : "this machine's agent has no workspace support yet"}>
        <input type="checkbox" disabled={!wsOk} checked={useWs && wsOk} onChange={(e) => setUseWs(e.target.checked)} />
        <span>own workspace</span>
      </label>
      <textarea className="inp resize-none" rows={2} placeholder="Anything to add to the brief (optional)" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { if (isSendKey(e)) { e.preventDefault(); start(); } }} />
      <button type="button" className="text-small text-zinc-500 hover:text-zinc-300 text-left" onClick={() => setShowBrief(!showBrief)}>
        {showBrief ? "▾ hide the brief" : "▸ show the brief it will get"}
      </button>
      {showBrief && <pre className="max-h-64 overflow-auto scroll-thin rounded bg-zinc-900 border border-zinc-800 p-2 text-small text-zinc-400 whitespace-pre-wrap">{brief ?? "…"}</pre>}
      {held.map((r) => (
        <div key={r.id} className="text-small text-amber-300/90">
          Schedule {r.id} is in force ({windowLabel(r)}{tz ? ` ${tz}` : ""}{r.why ? `: ${r.why}` : ""}): {r.who.includes("push") ? "pushes" : ""}
          {r.who.includes("push") && r.who.includes("claude") ? " and " : ""}
          {r.who.includes("claude") ? "template runs" : ""} from this session {r.templates.includes("*") ? "" : `on ${r.templates.join(", ")} `}will be held until it ends, or until you release them.
        </div>
      ))}
      {mode === "auto" && <div className="text-small text-zinc-500">Auto: the classifier approves tool calls; your hooks and any server-side guards still refuse what they refuse.</div>}
      {err && <div className="text-ui text-red-400">{err}</div>}
      <div className="flex justify-end gap-2 flex-wrap">
        <button type="button" className="tap btn text-body" onClick={onClose}>
          Cancel
        </button>
        {live ? (
          <>
            <button type="button" className="tap btn text-body" onClick={() => onStarted(live.session)}>
              Open it
            </button>
            <button type="button" className="tap btn-primary text-body" disabled={busy} onClick={() => start(true)}>
              Start another
            </button>
          </>
        ) : (
          <button type="button" className="tap btn-primary text-body" disabled={busy || !machine} onClick={() => start()} title="Shift or ⌘/Ctrl+Enter">
            {busy ? "Starting…" : machine ? `Start on ${machine}` : "No machine online"}
          </button>
        )}
      </div>
    </Sheet>
  );
}
