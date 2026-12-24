import { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import type { SessionWorkspace, WorkspaceStatus } from "./types";

/**
 * The session's workspace (the design notes): its own git worktrees on one
 * machine. Shows the title (free text, rename any time; the id behind it never
 * changes), what is unlanded/dirty per repo, and Land / Save / Remove. Remove is
 * refused by `ws` itself while work is unlanded and unsaved; that text is shown
 * verbatim.
 */
export function WorkspaceChip({ ws, onNotice }: { ws: SessionWorkspace; onNotice: (s: string) => void }) {
  // All hooks first: a hook below an early return blanks the page (Atlas, 2026-10-24).
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const [busy, setBusy] = useState("");
  const [title, setTitle] = useState(ws.title);
  const [out, setOut] = useState("");

  useEffect(() => setTitle(ws.title), [ws.title]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    api
      .workspaces(ws.machine)
      .then((r) => alive && setStatus(r.workspaces.find((w) => w.id === ws.id) ?? null))
      .catch(() => alive && setStatus(null));
    return () => {
      alive = false;
    };
  }, [open, ws.machine, ws.id, busy]);

  async function act(action: "land" | "save" | "rm" | "title", body: Record<string, unknown> = {}) {
    setBusy(action);
    setOut("");
    try {
      const r = await api.wsAction(ws.machine, ws.id, action, body);
      setOut((r.stdout + (r.stderr ? `\n${r.stderr}` : "")).trim().split("\n").slice(-12).join("\n"));
      if (action === "title") onNotice("");
    } catch (e) {
      setOut(e instanceof ApiError ? e.message : "failed");
    } finally {
      setBusy("");
    }
  }

  const repos = status ? Object.entries(status.repos) : [];
  const unlanded = repos.reduce((n, [, r]) => n + (r.unlanded ?? 0), 0);
  const dirty = repos.reduce((n, [, r]) => n + (r.dirty ?? 0), 0);

  return (
    <span className="relative shrink-0">
      <button type="button" className="btn !py-0.5 !px-2 text-ui max-w-[12rem] truncate" title={`workspace ${ws.id} on ${ws.machine}`} onClick={() => setOpen((v) => !v)}>
        ⎇ {ws.title}
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 z-30 w-[min(22rem,90vw)] rounded-xl border border-zinc-800 bg-panel p-3 space-y-2 text-ui shadow-xl">
          <div className="flex items-center gap-2">
            <input
              className="inp !py-0.5 flex-1 min-w-0"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && title.trim() && title.trim() !== ws.title && act("title", { title: title.trim() })}
              title="workspace title (Enter to rename; the folder and branch keep their id)"
            />
            <span className="text-zinc-500 shrink-0">{ws.machine}</span>
          </div>
          <div className="text-zinc-500 font-mono text-small">
            .ws/{ws.id} · branch ws/{ws.id}
          </div>
          {status ? (
            <div className="space-y-0.5">
              {repos.length === 0 && <div className="text-zinc-500">no repos yet (the session adds them with ws add)</div>}
              {repos.map(([repo, r]) => (
                <div key={repo} className="flex justify-between gap-2">
                  <span>{repo}</span>
                  <span className="text-zinc-400">{r.missing ? "worktree missing" : `${r.unlanded} unlanded · ${r.dirty} dirty · main +${r.behind}`}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-zinc-500">{busy ? "…" : "status unavailable (machine offline?)"}</div>
          )}
          <div className="flex flex-wrap gap-1.5 pt-1">
            <button type="button" className="btn-primary !py-0.5 !px-2" disabled={!!busy || unlanded === 0} onClick={() => act("land")} title="rebase onto origin/main, lint, push (a push to main may deploy)">
              {busy === "land" ? "Landing…" : `Land${unlanded ? ` (${unlanded})` : ""}`}
            </button>
            <button type="button" className="btn !py-0.5 !px-2" disabled={!!busy || unlanded + dirty === 0} onClick={() => act("save")} title="push the branch and uncommitted files to origin (nothing deploys)">
              {busy === "save" ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn !py-0.5 !px-2" disabled={!!busy} onClick={() => act("rm", { savedOk: true })} title="remove the worktrees; refused while work is unlanded and unsaved">
              {busy === "rm" ? "Removing…" : "Remove"}
            </button>
          </div>
          {out && <pre className="whitespace-pre-wrap text-small text-zinc-400 max-h-48 overflow-auto">{out}</pre>}
        </div>
      )}
    </span>
  );
}
