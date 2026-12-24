import { useEffect, useState } from "react";
import { api, fmtAgo, fmtDateTime } from "./api";
import type { Commit, FileDiff, Machine } from "./types";
import { Chip, NavToggle } from "./ui";
import { openLink } from "./Markdown";
import { Smartlog } from "./Smartlog";
import { DeployGlyph, DeployLine } from "./Deploys";
import { taskUrl } from "./config";

/** Open a commit's task in the tracker, when the tasks integration has a URL. */
const openTask = (t: string) => {
  const u = taskUrl(t);
  if (u) openLink(u);
};

/**
 * /commits — the smartlog of one repo (lanes, heads, machines' checkouts),
 * with "all repos" and a search falling back to the flat timeline.
 */
export function Commits({ onOpenSession, onToggleNav, initial, machines = [] }: { onOpenSession: (id: string) => void; onToggleNav: () => void; initial?: { repo: string; sha: string } | null; machines?: Machine[] }) {
  const [repos, setRepos] = useState<{ name: string; n: number; last_at: number | null; claude: number }[]>([]);
  const [repo, setRepo] = useState<string | undefined>(initial?.repo ?? (localStorage.getItem("aihome.commits.repo") || undefined));
  const [claude, setClaude] = useState<"" | "1" | "0">("");
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [rows, setRows] = useState<Commit[]>([]);
  const [sel, setSel] = useState<{ repo: string; sha: string } | null>(initial ?? null);
  const flat = !repo || debounced !== "" || claude !== "";

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    api
      .gitRepos()
      .then((r) => {
        setRepos(r.repos);
        // default to the repo with the newest commit
        if (!repo && r.repos.length) setRepo([...r.repos].sort((a, b) => (b.last_at ?? 0) - (a.last_at ?? 0))[0].name);
      })
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (repo) localStorage.setItem("aihome.commits.repo", repo);
    else localStorage.removeItem("aihome.commits.repo");
  }, [repo]);
  useEffect(() => {
    if (!flat) return;
    api.gitLog({ repo, q: debounced, claude, limit: 200 }).then((r) => setRows(r.commits)).catch(() => setRows([]));
  }, [repo, debounced, claude, flat]);

  return (
    <div className="h-full flex min-w-0">
      <div className={`flex flex-col min-w-0 ${sel ? "hidden md:flex md:w-[46%] md:border-r md:border-zinc-800/80" : "flex-1"}`}>
        <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 space-y-1.5">
          <div className="flex items-center gap-2">
            <NavToggle onClick={onToggleNav} />
            <h1 className="text-title font-medium">Commits</h1>
            <input className="inp !py-1 text-body ml-auto max-w-xs" type="search" placeholder="subject, sha, author…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="flex flex-wrap gap-1 items-center">
            <Chip active={claude === "1"} onClick={() => setClaude(claude === "1" ? "" : "1")} title="Co-Authored-By: Claude">
              by Claude
            </Chip>
            <span className="w-px h-4 bg-zinc-800 mx-1" />
            <Chip active={!repo} onClick={() => setRepo(undefined)} title="one timeline over every repo">
              all repos
            </Chip>
            {repos.slice(0, 14).map((r) => (
              <Chip key={r.name} active={repo === r.name} onClick={() => setRepo(r.name)} title={`${r.n} commits`}>
                {r.name}
              </Chip>
            ))}
          </div>
        </header>
        <div className="flex-1 overflow-y-auto scroll-thin">
          {flat ? (
            <ul className="divide-y divide-zinc-800/60">
              {rows.length === 0 && <li className="p-4 text-ui text-zinc-500">No commits match (the scan runs every 5 minutes).</li>}
              {rows.map((cm) => (
                <li key={cm.repo + cm.sha}>
                  <CommitRow cm={cm} active={sel?.sha === cm.sha} onClick={() => setSel({ repo: cm.repo, sha: cm.sha })} showRepo={!repo} />
                </li>
              ))}
            </ul>
          ) : (
            <Smartlog repo={repo!} selected={sel?.repo === repo ? sel.sha : null} onSelect={(cm) => setSel({ repo: cm.repo, sha: cm.sha })} machines={machines} />
          )}
        </div>
      </div>
      {sel && (
        <div className="flex-1 min-w-0 flex flex-col">
          <CommitDetail repo={sel.repo} sha={sel.sha} onClose={() => setSel(null)} onOpenSession={onOpenSession} />
        </div>
      )}
    </div>
  );
}

export function CommitRow({ cm, active, onClick, showRepo }: { cm: Commit; active?: boolean; onClick: () => void; showRepo: boolean }) {
  return (
    <button type="button" onClick={onClick} className={`w-full text-left px-3 sm:px-4 py-2 hover:bg-zinc-800/50 ${active ? "bg-zinc-800/70" : ""}`}>
      <div className="flex items-center gap-2 min-w-0">
        <span className="font-mono text-small text-amber-300/90 shrink-0">{cm.short}</span>
        <DeployGlyph d={cm.deploy} />
        <span className="text-body truncate flex-1">{cm.subject}</span>
        <span className="text-small text-zinc-500 shrink-0">{fmtAgo(cm.date)}</span>
      </div>
      <div className="flex items-center gap-2 mt-0.5 text-small text-zinc-500 min-w-0 flex-wrap">
        {showRepo && <span className="font-mono text-zinc-400">{cm.repo}</span>}
        {cm.refs.map((r) => (
          <span key={r} className="rounded px-1 bg-sky-500/10 border border-sky-500/30 text-sky-300 font-mono text-meta">
            {r}
          </span>
        ))}
        {cm.claude ? <span title="Co-Authored-By: Claude">✦ Claude</span> : <span>{cm.author}</span>}
        {cm.tasks.map((t) => (
          <span
            key={t}
            role="link"
            className="hover:text-zinc-200 cursor-pointer"
            onClick={(e) => {
              e.stopPropagation();
              openTask(t);
            }}
          >
            {t}
          </span>
        ))}
        {cm.sessions[0] && <span className="truncate text-zinc-400">⤴ {cm.sessions[0].name ?? cm.sessions[0].session_id.slice(0, 8)}</span>}
        <span className="ml-auto tabular-nums shrink-0">
          {cm.files ?? 0} files <span className="text-emerald-400">+{cm.additions ?? 0}</span> <span className="text-red-400">−{cm.deletions ?? 0}</span>
        </span>
      </div>
    </button>
  );
}

export function CommitDetail({ repo, sha, onClose, onOpenSession, compact }: { repo: string; sha: string; onClose?: () => void; onOpenSession: (id: string) => void; compact?: boolean }) {
  const [cm, setCm] = useState<Commit | null>(null);
  const [files, setFiles] = useState<FileDiff[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCm(null);
    setFiles([]);
    setErr("");
    api
      .gitCommit(repo, sha)
      .then((r) => {
        setCm(r.commit);
        setFiles(r.files);
        setTruncated(r.truncated);
        setOpen(Object.fromEntries(r.files.slice(0, 6).map((f) => [f.path, true])));
      })
      .catch((e) => setErr(e.message));
  }, [repo, sha]);

  if (err) return <div className="p-3 text-ui text-red-300">{err}</div>;
  if (!cm) return <div className="p-3 text-ui text-zinc-500">Loading…</div>;

  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="border-b border-zinc-800/80 px-3 sm:px-4 py-2">
        <div className="flex items-start gap-2">
          {onClose && (
            <button type="button" className="text-zinc-400 hover:text-zinc-100 md:hidden" onClick={onClose}>
              ←
            </button>
          )}
          <div className="min-w-0 flex-1">
            <div className={`font-medium ${compact ? "text-body" : "text-title"}`}>{cm.subject}</div>
            <div className="text-small text-zinc-500 flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
              <span className="font-mono text-amber-300/90">{cm.short}</span>
              <span className="font-mono">{cm.repo}</span>
              <span>{cm.author}</span>
              <span>{fmtDateTime(cm.date)}</span>
              {cm.refs.map((r) => (
                <span key={r} className="font-mono text-sky-300">
                  {r}
                </span>
              ))}
              {cm.tasks.map((t) => (
                <button key={t} type="button" className="hover:text-zinc-200" onClick={() => openTask(t)}>
                  {t}
                </button>
              ))}
            </div>
            <DeployLine d={cm.deploy} />
            {cm.sessions.length > 0 && (
              <div className="text-small mt-1 flex flex-wrap gap-2">
                {cm.sessions.map((s) => (
                  <button key={s.session_id} type="button" className="text-amber-300/90 hover:text-amber-200" onClick={() => onOpenSession(s.session_id)}>
                    ⤴ made in “{s.name ?? s.session_id.slice(0, 8)}”
                  </button>
                ))}
              </div>
            )}
          </div>
          {onClose && (
            <button type="button" className="text-zinc-400 hover:text-zinc-100 hidden md:block" onClick={onClose} title="close">
              ×
            </button>
          )}
        </div>
        {cm.body && <pre className="mt-2 text-ui text-zinc-400 whitespace-pre-wrap break-words max-h-40 overflow-auto scroll-thin">{cm.body}</pre>}
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin">
        <div className="px-3 sm:px-4 py-1.5 text-small text-zinc-500 border-b border-zinc-800/60 sticky top-0 bg-surface">
          {files.length} file{files.length === 1 ? "" : "s"} · <span className="text-emerald-400">+{cm.additions ?? 0}</span> <span className="text-red-400">−{cm.deletions ?? 0}</span>
          {truncated && <span className="ml-2 text-amber-300">patch truncated at 2 MB</span>}
        </div>
        {files.map((f) => (
          <div key={f.path} className="border-b border-zinc-800/60">
            <button type="button" onClick={() => setOpen({ ...open, [f.path]: !open[f.path] })} className="w-full text-left px-3 sm:px-4 py-1.5 flex items-center gap-2 text-ui hover:bg-zinc-800/40">
              <span className="text-zinc-500">{open[f.path] ? "▾" : "▸"}</span>
              <span className="font-mono truncate flex-1">
                {f.oldPath ? `${f.oldPath} → ` : ""}
                {f.path}
              </span>
              <span className="tabular-nums shrink-0 text-small">
                <span className="text-emerald-400">+{f.additions}</span> <span className="text-red-400">−{f.deletions}</span>
              </span>
            </button>
            {open[f.path] && (f.binary ? <div className="px-4 pb-2 text-small text-zinc-500">binary file</div> : f.patch ? <Patch text={f.patch} /> : <div className="px-4 pb-2 text-small text-zinc-500">(patch not included)</div>)}
          </div>
        ))}
      </div>
    </div>
  );
}

/** A unified git patch, coloured per line. */
export function Patch({ text }: { text: string }) {
  const lines = text.split("\n");
  // skip the diff header up to the first hunk
  const start = lines.findIndex((l) => l.startsWith("@@"));
  const body = start === -1 ? lines : lines.slice(start);
  return (
    <pre className="text-ui leading-5 font-mono overflow-x-auto scroll-thin bg-zinc-950/60">
      {body.map((l, i) => {
        const cls = l.startsWith("+") ? "bg-emerald-950/40 text-emerald-200" : l.startsWith("-") ? "bg-red-950/40 text-red-200" : l.startsWith("@@") ? "text-sky-400 bg-sky-950/20" : "text-zinc-400";
        return (
          <div key={i} className={`px-3 whitespace-pre ${cls}`}>
            {l || " "}
          </div>
        );
      })}
    </pre>
  );
}
