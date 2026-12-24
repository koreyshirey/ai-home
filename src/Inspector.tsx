import { useEffect, useState } from "react";
import { api, fmtTime } from "./api";
import type { Artifact, Commit, Machine, Session } from "./types";
import { Terminal } from "./Terminal";
import { ArtifactView, PathView, KIND_ICON, home } from "./ArtifactView";
import { IslPane } from "./IslPane";
import { FileTree } from "./FileTree";
import { cfg, isMetaRepo } from "./config";

type Tab = "artifacts" | "commits" | "files" | "terminal" | "info";

type ArtifactReq = { aid?: number; uuid?: string | null; path?: string | null; url?: string | null; machine?: string | null };

/**
 * The last request not yet shown. The pane may be closed (not mounted) or
 * still loading its artifact list when a link is clicked; it picks this up
 * as soon as it can, so one click opens the pane AND the artifact.
 */
let pendingReq: ArtifactReq | null = null;

/** Ask the inspector to show an artifact, a file by path, or a web page. */
const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function requestArtifact(sel: ArtifactReq) {
  pendingReq = sel;
  window.dispatchEvent(new CustomEvent("aihome:artifact", { detail: sel }));
}

/**
 * A web page inside the pane. "reader" fetches it through the hub (static,
 * scripts stripped) so sites that forbid framing still show; "page" frames
 * the live site, for the interactive ones that allow it (your own hosts: config ownHosts).
 */
function WebView({ url }: { url: string }) {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const hostname = host.replace(/:\d+$/, "");
  const own =
    /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname) ||
    cfg.ownHosts.some((h) => {
      const suffix = h.replace(/^\*?\./, "").toLowerCase();
      return !!suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`));
    });
  const [mode, setMode] = useState<"reader" | "page">(own ? "page" : "reader");
  const readerUrl = `/api/web?url=${encodeURIComponent(url)}`;
  if (/(^|\.)claude\.ai$/.test(host)) {
    // The artifact shell is a logged-in JS app behind Cloudflare: reader mode
    // only gets its spinner, and the page forbids framing. Say so.
    return (
      <div className="h-full flex flex-col min-h-0">
        <div className="px-3 py-1.5 border-b border-zinc-800/60 text-small text-zinc-500 truncate">{url}</div>
        <div className="p-4 text-ui text-zinc-400 space-y-2">
          <p>This is a claude.ai page. It needs your claude.ai login and refuses to be framed, so AI Home cannot show it here.</p>
          <p>If this session published it, the pane's Artifacts list has the hub's own copy under "page".</p>
          <a className="inline-block text-amber-300 hover:text-amber-200" href={url} target="_blank" rel="noreferrer">
            open on claude.ai ↗
          </a>
        </div>
      </div>
    );
  }
  return (
    <div className="h-full flex flex-col min-h-0">
      <div className="px-3 py-1.5 border-b border-zinc-800/60 text-small text-zinc-500 flex items-center gap-2">
        <span className="truncate text-zinc-300" title={url}>
          {host}
          <span className="text-zinc-600">{url.replace(/^https?:\/\/[^/]+/, "")}</span>
        </span>
        <span className="ml-auto flex items-center gap-1 shrink-0">
          <button type="button" className={`px-1.5 py-0.5 rounded ${mode === "reader" ? "bg-zinc-800 text-zinc-100" : "hover:text-zinc-200"}`} onClick={() => setMode("reader")} title="fetched through the hub; works for sites that refuse to be framed">
            reader
          </button>
          <button type="button" className={`px-1.5 py-0.5 rounded ${mode === "page" ? "bg-zinc-800 text-zinc-100" : "hover:text-zinc-200"}`} onClick={() => setMode("page")} title="the live site in a frame; blank if the site forbids it">
            page
          </button>
          <a className="hover:text-zinc-200 pl-1" href={url} target="_blank" rel="noopener noreferrer" title="open on its own, outside the app">
            ↗
          </a>
        </span>
      </div>
      {mode === "reader" ? (
        <iframe key="reader" title={host} src={readerUrl} className="flex-1 w-full bg-white" sandbox="allow-same-origin allow-forms" />
      ) : (
        <iframe key="page" title={host} src={url} className="flex-1 w-full bg-white" sandbox="allow-scripts allow-same-origin allow-forms" referrerPolicy="no-referrer" />
      )}
      {mode === "page" && !own && <div className="px-3 py-1 text-meta text-zinc-600 border-t border-zinc-800/60">Blank? The site refuses framing; switch to reader.</div>}
    </div>
  );
}

/** What each session's pane was showing, so coming back to it finds it as left. */
const remembered = new Map<string, { tab: Tab; sel: number | null; pathSel: string | null; pathMachine: string | null; urlSel: string | null }>();

/** Right pane: Artifacts, Commits, Files, Terminal, Info. Mounted per session (keyed by id). */
export function Inspector({ s, machines, onClose, onOpenSession }: { s: Session; machines: Machine[]; onClose: () => void; onOpenSession: (id: string) => void }) {
  const mem = remembered.get(s.id);
  // A machine's home folder, as its agent reports it; else guessed from the session's cwd.
  const homeOf = (id: string) => machines.find((m) => m.id === id)?.home ?? (s.cwd ? s.cwd.split("/").slice(0, 3).join("/") : "~");
  const [tabPicked, setTab] = useState<Tab>(() => mem?.tab ?? ((localStorage.getItem("aihome.inspector.tab") as Tab) || "artifacts"));
  // The git plugin off: no Commits tab, whatever was remembered.
  const tab: Tab = tabPicked === "commits" && !cfg.features.git ? "artifacts" : tabPicked;
  const [paths, setPaths] = useState<{ path: string; reads: number; writes: number; edits: number }[]>([]);
  const [files, setFiles] = useState<{ machine: string; path: string; bytes: number; kind: string }[]>([]);
  const [arts, setArts] = useState<Artifact[]>([]);
  const [artsLoaded, setArtsLoaded] = useState(false);
  const [sel, setSel] = useState<number | null>(mem?.sel ?? null);
  const [pathSel, setPathSel] = useState<string | null>(mem?.pathSel ?? null);
  const [pathMachine, setPathMachine] = useState<string | null>(mem?.pathMachine ?? null);
  const [urlSel, setUrlSel] = useState<string | null>(mem?.urlSel ?? null);
  useEffect(() => {
    remembered.set(s.id, { tab, sel, pathSel, pathMachine, urlSel });
  }, [s.id, tab, sel, pathSel, pathMachine, urlSel]);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [selCommit, setSelCommit] = useState<{ repo: string; sha: string } | null>(null);
  const termMachines = machines.filter((m) => m.online && m.terminals);
  const [termMachine, setTermMachine] = useState<string>("");
  const [termKey, setTermKey] = useState(0);

  useEffect(() => {
    api.paths(s.id).then((r) => setPaths(r.paths)).catch(() => setPaths([]));
    api.session(s.id).then((r) => setFiles(r.files)).catch(() => setFiles([]));
    api
      .artifacts(s.id)
      .then((r) => setArts(r.artifacts))
      .catch(() => setArts([]))
      .finally(() => setArtsLoaded(true));
    api.sessionCommits(s.id).then((r) => setCommits(r.commits)).catch(() => setCommits([]));
  }, [s.id, s.last_at, s.artifacts]);

  // Opened with ?artifact=<id> (gallery, commit log): show that one.
  useEffect(() => {
    const aid = new URLSearchParams(location.search).get("artifact");
    if (aid) {
      setPathSel(null);
      setUrlSel(null);
      setSel(Number(aid));
      pick("artifacts");
    }
  }, [s.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Tool rows, markdown links and the Files tab ask to show an artifact or a file.
  useEffect(() => {
    const on = (d: ArtifactReq) => {
      // Resolving a request needs the artifact list; hold it until that is here.
      if (!d.aid && !artsLoaded) {
        pendingReq = d;
        return;
      }
      pendingReq = null;
      pick("artifacts");
      setPathSel(null);
      setUrlSel(null);
      if (d.url) {
        // A page this session published (claude.ai artifact): show the hub's copy,
        // since claude.ai needs a login and refuses framing.
        const page = arts.find((a) => a.meta?.url === d.url);
        if (page) return setSel(page.id);
        setSel(null);
        return setUrlSel(d.url);
      }
      if (d.aid) return setSel(d.aid);
      // A tool row names the exact Write/Edit it came from: that version, with its diff.
      if (d.uuid) {
        const hit = arts.find((a) => a.uuid === d.uuid && (!d.path || a.path === d.path));
        if (hit) return setSel(hit.id);
      }
      // A path in chat means the file as it is now, rendered (diffs live in the
      // commit log and on tool rows), resolved against the session's cwd when relative.
      const abs = d.path ? (d.path.startsWith("/") ? d.path : d.path.startsWith("~/") ? d.path : null) : null;
      if (d.path) {
        const base = (s.cwd ?? "").replace(/\/$/, "");
        const resolved = abs ? d.path!.replace(/^~\//, `${s.cwd ? s.cwd.split("/").slice(0, 3).join("/") : homeOf(d.machine ?? s.runtime_machine ?? s.machine)}/`) : base ? `${base}/${d.path.replace(/^\.\//, "")}` : d.path;
        setSel(null);
        setPathMachine(d.machine ?? null);
        setPathSel(resolved);
      }
    };
    const listener = (ev: Event) => on((ev as CustomEvent).detail as ArtifactReq);
    window.addEventListener("aihome:artifact", listener);
    if (pendingReq) on(pendingReq); // clicked before the pane was mounted or loaded
    return () => window.removeEventListener("aihome:artifact", listener);
  }, [arts, artsLoaded, s.cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (termMachine && termMachines.some((m) => m.id === termMachine)) return;
    const prefer = s.runtime_machine ?? s.machine;
    setTermMachine(termMachines.find((m) => m.id === prefer)?.id ?? termMachines[0]?.id ?? "");
  }, [s.id, s.runtime_machine, machines]); // eslint-disable-line react-hooks/exhaustive-deps

  function pick(t: Tab) {
    setTab(t);
    localStorage.setItem("aihome.inspector.tab", t);
  }

  const repo = s.repos.find((r) => !isMetaRepo(r));
  const repoDir = (id: string) => (repo ? `${homeOf(id)}/${cfg.projectsDir}/${repo}` : null);
  const termCwd = termMachine ? repoDir(termMachine) : null;
  const fileMachine = s.runtime_machine ?? s.machine;
  // ISL and the explorer run on an online machine with a 0.4 agent, the session's own when it can be.
  const prefer = s.runtime_machine ?? s.machine;
  const pickMachine = (ok: (m: Machine) => boolean) => {
    const cands = machines.filter((m) => m.online && ok(m));
    return cands.find((m) => m.id === prefer)?.id ?? cands[0]?.id ?? "";
  };
  // The session's workspace: the hub's record, or its cwd when the session made one itself (`ws new` inside it).
  const wsFromCwd = new RegExp(`/${reEscape(cfg.projectsDir)}/\\.ws/([^/]+)/`).exec(`${s.cwd ?? ""}/`);
  const workspace = s.workspace ?? (wsFromCwd ? { id: wsFromCwd[1], title: wsFromCwd[1], machine: s.machine } : null);
  const islMachine = pickMachine((m) => m.isl);
  const fsMachine = pickMachine((m) => m.fs);
  const cwdOn = (id: string) => (s.cwd && s.cwd.startsWith(homeOf(id)) ? s.cwd : null);
  // Explorer: the projects folder down, the session's repo already open; cwd and home as other roots.
  const fsRoots = fsMachine
    ? ([{ label: cfg.projectsDir, path: `${homeOf(fsMachine)}/${cfg.projectsDir}` }, cwdOn(fsMachine) && !cwdOn(fsMachine)!.startsWith(`${homeOf(fsMachine)}/${cfg.projectsDir}`) && { label: "session cwd", path: cwdOn(fsMachine)! }, { label: "~ home", path: homeOf(fsMachine) }].filter(Boolean) as { label: string; path: string }[])
    : [];

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-zinc-800/80 text-ui overflow-x-auto">
        {(["artifacts", "commits", "files", "terminal", "info"] as Tab[]).filter((t) => t !== "commits" || cfg.features.git).map((t) => (
          <button key={t} type="button" onClick={() => pick(t)} aria-pressed={tab === t} className={`tap px-2 py-1 rounded shrink-0 ${tab === t ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"}`}>
            {t === "artifacts" ? `Artifacts · ${arts.length}` : t === "commits" ? "Smartlog" : t === "files" ? "Files" : t === "terminal" ? "Terminal" : "Info"}
          </button>
        ))}
        <button type="button" onClick={onClose} className="tap ml-auto text-zinc-400 hover:text-zinc-100 px-2 shrink-0 text-title leading-none" title="close the pane" aria-label="close the pane">
          ×
        </button>
      </div>

      {tab === "artifacts" && (
        <div className="flex-1 min-h-0 flex flex-col">
          {urlSel ? (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="px-2 py-1 border-b border-zinc-800/60 text-small">
                <button type="button" className="tap !justify-start text-zinc-400 hover:text-zinc-100" onClick={() => setUrlSel(null)}>
                  ← all artifacts
                </button>
              </div>
              <div className="flex-1 min-h-0">
                <WebView url={urlSel} />
              </div>
            </div>
          ) : pathSel ? (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="px-2 py-1 border-b border-zinc-800/60 text-small">
                <button type="button" className="tap !justify-start text-zinc-400 hover:text-zinc-100" onClick={() => setPathSel(null)}>
                  ← all artifacts
                </button>
              </div>
              <div className="flex-1 min-h-0">
                <PathView path={pathSel} sessionId={s.id} machine={pathMachine ?? fileMachine} />
              </div>
            </div>
          ) : sel == null ? (
            <ul className="flex-1 overflow-y-auto scroll-thin divide-y divide-zinc-800/60 text-ui">
              {arts.length === 0 && <li className="p-3 text-zinc-500">Nothing produced yet. Files written, edits, images and published pages show up here.</li>}
              {[...arts].reverse().map((a) => (
                <li key={a.id}>
                  <button type="button" onClick={() => setSel(a.id)} className="w-full text-left px-3 py-1.5 hover:bg-zinc-800/50 flex items-center gap-2">
                    <span className="w-5 text-center shrink-0">{KIND_ICON[a.kind] ?? "•"}</span>
                    <span className="font-mono truncate flex-1" title={a.path ?? ""}>
                      {a.path ? home(a.path).split("/").slice(-2).join("/") : a.title ?? a.kind}
                    </span>
                    {a.version > 1 && <span className="text-zinc-500 shrink-0">v{a.version}</span>}
                    <span className="text-zinc-600 shrink-0">{a.kind}</span>
                    <span className="text-zinc-600 shrink-0">{fmtTime(a.ts)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="px-2 py-1 border-b border-zinc-800/60 flex items-center gap-2 text-small">
                <button type="button" className="tap !justify-start text-zinc-400 hover:text-zinc-100" onClick={() => setSel(null)}>
                  ← all artifacts
                </button>
                <span className="text-zinc-600 ml-auto">{arts.findIndex((a) => a.id === sel) + 1}/{arts.length}</span>
                <button type="button" className="tap text-zinc-400 hover:text-zinc-100 disabled:opacity-30 px-1.5" aria-label="previous artifact" disabled={arts.findIndex((a) => a.id === sel) <= 0} onClick={() => setSel(arts[arts.findIndex((a) => a.id === sel) - 1].id)}>
                  ‹
                </button>
                <button type="button" className="tap text-zinc-400 hover:text-zinc-100 disabled:opacity-30 px-1.5" aria-label="next artifact" disabled={arts.findIndex((a) => a.id === sel) >= arts.length - 1} onClick={() => setSel(arts[arts.findIndex((a) => a.id === sel) + 1].id)}>
                  ›
                </button>
              </div>
              <div className="flex-1 min-h-0">
                <ArtifactView aid={sel} sessionId={s.id} machine={fileMachine} />
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "commits" && (
        <div className="flex-1 min-h-0 flex flex-col">
          {islMachine && cfg.features.isl ? (
            <IslPane machines={machines.filter((m) => m.online && m.isl)} initialMachine={islMachine} initialRepo={repo ?? null} homeOf={homeOf} workspace={workspace} />
          ) : (
            <div className="p-3 text-ui text-zinc-500">
              {cfg.features.isl ? "No online machine offers Sapling ISL yet (agent 0.4 + `sl` installed on the machine)." : "Sapling ISL is not set up on this hub (islHost, docs/CONFIGURATION.md)."} The hub's own log is still at <button type="button" className="text-amber-300 hover:text-amber-200" onClick={() => {
                  history.pushState(null, "", "/commits");
                  window.dispatchEvent(new PopStateEvent("popstate"));
                }}>Commits</button>.
            </div>
          )}
        </div>
      )}

      {tab === "terminal" && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="flex items-center gap-2 px-2 py-1 text-small border-b border-zinc-800/60">
            <span className="text-zinc-500">on</span>
            <select className="inp !py-0.5 !px-1.5 !w-auto text-small" value={termMachine} onChange={(e) => setTermMachine(e.target.value)}>
              {termMachines.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </select>
            <button type="button" className="text-zinc-400 hover:text-zinc-100 ml-auto" title="new shell" onClick={() => setTermKey((k) => k + 1)}>
              ↻ new shell
            </button>
          </div>
          {termMachine ? <Terminal key={`${termMachine}-${termKey}`} machine={termMachine} cwd={termCwd} /> : <div className="p-3 text-ui text-zinc-500">No online machine offers a terminal.</div>}
        </div>
      )}

      {tab === "files" && (
        <div className="flex-1 min-h-0 flex flex-col">
          {fsMachine ? (
            <FileTree key={`${fsMachine}:${s.id}`} machine={fsMachine} roots={fsRoots} initialRoot={fsRoots[0].path} initialOpen={repoDir(fsMachine) ? [repoDir(fsMachine)!] : []} onOpen={(p) => requestArtifact({ path: p, machine: fsMachine })} />
          ) : (
            <div className="p-3 text-ui text-zinc-500">
              No online machine offers the explorer yet (agent 0.4, from the agent playbook). Files this session touched:
              <ul className="mt-2 divide-y divide-zinc-800/60">
                {paths.map((p) => (
                  <li key={p.path} className="py-1 flex items-center gap-2">
                    <button type="button" className="font-mono truncate flex-1 text-left hover:text-zinc-100" title={p.path} onClick={() => requestArtifact({ path: p.path })}>
                      {home(p.path)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {tab === "info" && (
        <div className="flex-1 overflow-y-auto scroll-thin text-ui">
          {tab === "info" && (
            <dl className="p-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
              <dt className="text-zinc-500">id</dt>
              <dd className="font-mono break-all select-all">{s.id}</dd>
              <dt className="text-zinc-500">cwd</dt>
              <dd className="font-mono break-all">{s.cwd ? home(s.cwd) : "—"}</dd>
              <dt className="text-zinc-500">branch</dt>
              <dd className="font-mono">{s.branch ?? "—"}</dd>
              <dt className="text-zinc-500">entry</dt>
              <dd>{s.entrypoint ?? "—"}</dd>
              <dt className="text-zinc-500">claude</dt>
              <dd>{s.version ?? "—"}</dd>
              <dt className="text-zinc-500">models</dt>
              <dd className="font-mono break-all">{s.models.join(", ") || "—"}</dd>
              <dt className="text-zinc-500">tokens</dt>
              <dd className="tabular-nums">
                {s.input_tokens.toLocaleString()} in · {s.output_tokens.toLocaleString()} out · {s.cache_read.toLocaleString()} cache read · {s.cache_create.toLocaleString()} cache write
              </dd>
              {s.continued_from && (
                <>
                  <dt className="text-zinc-500">moved</dt>
                  <dd>
                    from {s.continued_from} to {s.machine}
                  </dd>
                </>
              )}
              <dt className="text-zinc-500">copies</dt>
              <dd>
                {files.length === 0 && "—"}
                {files.map((f) => (
                  <div key={f.machine + f.path} className="font-mono break-all text-zinc-400">
                    {f.machine}: {f.path} <span className="text-zinc-600">({(f.bytes / 1024).toFixed(0)} KB)</span>
                  </div>
                ))}
              </dd>
              <dt className="text-zinc-500">resume</dt>
              <dd className="font-mono select-all break-all text-zinc-300">claude --resume {s.id}</dd>
            </dl>
          )}
        </div>
      )}
    </div>
  );
}
