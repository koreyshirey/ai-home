import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import type { Machine, SessionWorkspace, WorkspaceStatus } from "./types";
import { cfg } from "./config";

/**
 * Meta Sapling's Interactive Smartlog for a repo on a machine, served by that
 * machine's `sl web` through the hub (config islHost). The whole tool, not a
 * copy of it: drag to rebase, amend, split, goto, uncommit, the works.
 * Pick any repo under the projects folder (config projectsDir) on any online machine; the session's
 * own repo and machine come first. A session with a workspace sees its own
 * worktrees (<projects>/.ws/<id>/<repo>) on the workspace's machine, so
 * each session's smartlog is its own; "main" flips back to the default tree.
 */
export function IslPane({ machines, initialMachine, initialRepo, homeOf, workspace }: { machines: Machine[]; initialMachine: string; initialRepo: string | null; homeOf: (id: string) => string; workspace: SessionWorkspace | null }) {
  // All hooks first: a hook below an early return blanks the page (Atlas, 2026-10-24).
  const [machine, setMachine] = useState(initialMachine);
  const [wsStatus, setWsStatus] = useState<WorkspaceStatus | null | undefined>(undefined); // undefined = still asking, null = not found
  const [useMain, setUseMain] = useState(false);
  const onWsMachine = !!workspace && workspace.machine === machine;
  useEffect(() => {
    setWsStatus(undefined);
    if (!workspace || !onWsMachine) return;
    let alive = true;
    api
      .workspaces(workspace.machine)
      .then((r) => alive && setWsStatus(r.workspaces.find((w) => w.id === workspace.id) ?? null))
      .catch(() => alive && setWsStatus(null));
    return () => {
      alive = false;
    };
  }, [workspace?.id, workspace?.machine, onWsMachine]); // eslint-disable-line react-hooks/exhaustive-deps
  const inWs = onWsMachine && !useMain && !!wsStatus;
  const repos = useMemo(
    () => (inWs ? Object.entries(wsStatus!.repos).filter(([, r]) => !r.missing).map(([k]) => k) : Object.keys(machines.find((m) => m.id === machine)?.git ?? {})).sort(),
    [machines, machine, inWs, wsStatus],
  );
  const [repo, setRepo] = useState<string>(initialRepo ?? "");
  useEffect(() => {
    if (!repos.length) return;
    if (!repos.includes(repo)) setRepo(initialRepo && repos.includes(initialRepo) ? initialRepo : repos[0]);
  }, [repos, repo, initialRepo]);
  // Wait for the workspace's status before opening anything, so the default tree never flashes up first.
  const wsPending = onWsMachine && !useMain && wsStatus === undefined;
  const cwd = !repo || wsPending || !repos.includes(repo) ? null : inWs ? `${wsStatus!.path.replace(/\/$/, "")}/${repo}` : `${homeOf(machine)}/${cfg.projectsDir}/${repo}`;

  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!machine || !cwd) return;
    let dead = false;
    setUrl(null);
    setError("");
    api
      .islOpen(machine, cwd)
      .then((r) => !dead && setUrl(r.url))
      .catch((e) => !dead && setError((e as Error).message));
    return () => {
      dead = true;
    };
  }, [machine, cwd, nonce]);

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="px-2 py-1 border-b border-zinc-800/60 text-small text-zinc-500 flex items-center gap-1.5">
        <span className="shrink-0">Sapling ISL</span>
        {onWsMachine && (
          <button
            type="button"
            className={`shrink-0 rounded px-1.5 py-0.5 border ${!inWs ? "border-zinc-700 text-zinc-500 hover:text-zinc-200" : "border-amber-700/60 text-amber-300"}`}
            title={!inWs ? "showing the default tree; click for this session's worktree" : `this session's worktree (.ws/${workspace!.id}); click for the default tree`}
            onClick={() => setUseMain((v) => !v)}
          >
            {!inWs ? "main" : `ws: ${workspace!.title || workspace!.id}`}
          </button>
        )}
        <select className="inp !py-0.5 !px-1.5 !w-auto text-small font-mono max-w-[40%]" value={repo} onChange={(e) => setRepo(e.target.value)} title={`repo under ~/${cfg.projectsDir}`}>
          {repos.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
          {!repos.length && <option value="">no repos reported</option>}
        </select>
        <span className="shrink-0">on</span>
        <select className="inp !py-0.5 !px-1.5 !w-auto text-small" value={machine} onChange={(e) => setMachine(e.target.value)}>
          {machines.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id}
            </option>
          ))}
        </select>
        <button type="button" className="ml-auto hover:text-zinc-200" title="reconnect" onClick={() => setNonce((n) => n + 1)}>
          ↻
        </button>
        {url && (
          <a className="hover:text-zinc-200" href={url} target="_blank" rel="noreferrer" title="ISL in its own tab">
            ↗
          </a>
        )}
      </div>
      {wsPending ? (
        <div className="p-3 text-ui text-zinc-500 animate-pulse">Finding this session's worktree on {machine}…</div>
      ) : !cwd ? (
        <div className="p-3 text-ui text-zinc-500">No repo yet: {machine} has not reported its git status (it does every minute).</div>
      ) : error ? (
        <div className="p-3 text-ui text-red-300 space-y-1">
          <div>{error}</div>
          <div className="text-zinc-500">ISL needs Sapling (`sl`) on {machine} and an agent ≥ 0.4; both come from the agent playbook.</div>
        </div>
      ) : !url ? (
        <div className="p-3 text-ui text-zinc-500 animate-pulse">Starting Sapling's ISL server on {machine} for {repo}… (a few seconds the first time)</div>
      ) : (
        <iframe key={url} title="Sapling ISL" src={url} className="flex-1 w-full bg-surface" allow="clipboard-read; clipboard-write" />
      )}
    </div>
  );
}
