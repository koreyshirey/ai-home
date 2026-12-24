import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import { home } from "./ArtifactView";

type Entry = { name: string; type: "dir" | "file" | "link"; size: number | null; mtime: number | null };
type Loaded = { entries: Entry[] } | { error: string } | "loading";

const SKIP_WHEN_HIDDEN = new Set([".git", "node_modules", ".venv", "__pycache__", ".DS_Store", ".sl"]);

function fmtSize(n: number | null) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const EXT_TINT: Record<string, string> = {
  ts: "text-sky-300", tsx: "text-sky-300", js: "text-yellow-300", mjs: "text-yellow-300", py: "text-emerald-300", md: "text-zinc-200",
  yml: "text-rose-300", yaml: "text-rose-300", json: "text-amber-200", css: "text-violet-300", html: "text-orange-300", sh: "text-lime-300",
  png: "text-fuchsia-300", jpg: "text-fuchsia-300", jpeg: "text-fuchsia-300", svg: "text-fuchsia-300", pdf: "text-red-300", glb: "text-cyan-300", stl: "text-cyan-300",
};

/**
 * VS Code-style explorer over a machine's home directory, through its agent.
 * Folders load when opened; a file opens in the viewer. Roots: the session's
 * repo, its cwd, or home.
 */
export function FileTree({ machine, roots, initialRoot, initialOpen = [], onOpen }: { machine: string; roots: { label: string; path: string }[]; initialRoot: string; initialOpen?: string[]; onOpen: (path: string) => void }) {
  const [root, setRoot] = useState(initialRoot);
  const [open, setOpen] = useState<Set<string>>(() => new Set([initialRoot, ...initialOpen]));
  const [loaded, setLoaded] = useState<Map<string, Loaded>>(new Map());
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState("");

  const load = useCallback(
    (path: string, force = false) => {
      setLoaded((m) => {
        if (!force && m.has(path)) return m;
        const n = new Map(m);
        n.set(path, "loading");
        return n;
      });
      api
        .fsList(machine, path)
        .then((r) =>
          setLoaded((m) => {
            const n = new Map(m);
            n.set(path, { entries: r.entries });
            return n;
          }),
        )
        .catch((e) =>
          setLoaded((m) => {
            const n = new Map(m);
            n.set(path, { error: (e as Error).message });
            return n;
          }),
        );
    },
    [machine],
  );

  useEffect(() => {
    setLoaded(new Map());
    // Folders under this root that start open (the session's repo under the projects folder).
    const pre = initialOpen.filter((p) => p.startsWith(root + "/"));
    setOpen(new Set([root, ...pre]));
    load(root, true);
    for (const p of pre) load(p, true);
  }, [root, machine]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(path: string) {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else {
        n.add(path);
        load(path);
      }
      return n;
    });
  }

  function rows(dir: string, depth: number, out: React.ReactNode[]) {
    const st = loaded.get(dir);
    if (st === "loading" || st === undefined) {
      out.push(
        <div key={`${dir}/…`} className="text-zinc-600 py-0.5" style={{ paddingLeft: 10 + depth * 14 }}>
          …
        </div>,
      );
      return;
    }
    if ("error" in st) {
      out.push(
        <div key={`${dir}/!`} className="text-red-300 py-0.5" style={{ paddingLeft: 10 + depth * 14 }}>
          {st.error}
        </div>,
      );
      return;
    }
    const q = filter.trim().toLowerCase();
    for (const e of st.entries) {
      if (!hidden && (e.name.startsWith(".") || SKIP_WHEN_HIDDEN.has(e.name))) continue;
      const full = `${dir.replace(/\/$/, "")}/${e.name}`;
      const isDir = e.type === "dir";
      if (q && !isDir && !e.name.toLowerCase().includes(q)) continue;
      const isOpen = isDir && open.has(full);
      const ext = e.name.includes(".") ? e.name.split(".").pop()!.toLowerCase() : "";
      out.push(
        <button
          key={full}
          type="button"
          onClick={() => (isDir ? toggle(full) : onOpen(full))}
          className="w-full text-left flex items-center gap-1.5 py-[3px] pr-2 hover:bg-zinc-800/60 rounded-sm group"
          style={{ paddingLeft: 6 + depth * 14 }}
          title={full}
        >
          <span className={`w-3 text-center text-meta shrink-0 ${isDir ? "text-zinc-400" : "text-transparent"}`}>{isDir ? (isOpen ? "▾" : "▸") : "·"}</span>
          <span className={`shrink-0 text-small ${isDir ? "text-amber-300/80" : (EXT_TINT[ext] ?? "text-zinc-500")}`}>{isDir ? (isOpen ? "▰" : "▰") : "▪"}</span>
          <span className={`truncate ${isDir ? "text-zinc-200" : "text-zinc-300"}`}>{e.name}</span>
          {!isDir && <span className="ml-auto text-meta text-zinc-600 tabular-nums opacity-0 group-hover:opacity-100 shrink-0">{fmtSize(e.size)}</span>}
        </button>,
      );
      if (isOpen) rows(full, depth + 1, out);
    }
    if (st.entries.length === 0) {
      out.push(
        <div key={`${dir}/0`} className="text-zinc-600 py-0.5 italic" style={{ paddingLeft: 10 + depth * 14 }}>
          empty
        </div>,
      );
    }
  }

  const body: React.ReactNode[] = [];
  rows(root, 0, body);
  const parent = root.includes("/") && root.split("/").length > 3 ? root.split("/").slice(0, -1).join("/") : null;

  return (
    <div className="h-full flex flex-col min-h-0 text-ui">
      <div className="px-2 py-1 border-b border-zinc-800/60 flex items-center gap-1.5 text-small">
        <select className="inp !py-0.5 !px-1.5 !w-auto text-small max-w-[45%]" value={roots.some((r) => r.path === root) ? root : "__custom"} onChange={(e) => e.target.value !== "__custom" && setRoot(e.target.value)}>
          {roots.map((r) => (
            <option key={r.path} value={r.path}>
              {r.label}
            </option>
          ))}
          {!roots.some((r) => r.path === root) && <option value="__custom">{home(root)}</option>}
        </select>
        <button type="button" className="text-zinc-400 hover:text-zinc-100 disabled:opacity-30" disabled={!parent} title="up one level" onClick={() => parent && setRoot(parent)}>
          ↑
        </button>
        <input className="inp !py-0.5 !px-1.5 text-small flex-1 min-w-0" placeholder="filter files" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <button type="button" className={`px-1 ${hidden ? "text-amber-300" : "text-zinc-500 hover:text-zinc-200"}`} title="show hidden files, .git, node_modules" onClick={() => setHidden((v) => !v)}>
          .*
        </button>
        <button type="button" className="text-zinc-500 hover:text-zinc-200" title="refresh" onClick={() => { setLoaded(new Map()); for (const p of open) load(p, true); }}>
          ↻
        </button>
      </div>
      <div className="px-2 py-0.5 text-meta text-zinc-600 font-mono truncate border-b border-zinc-800/40" title={root}>
        {machine}:{home(root)}
      </div>
      <div className="flex-1 overflow-auto scroll-thin py-1 font-mono text-ui leading-4">{body}</div>
    </div>
  );
}
