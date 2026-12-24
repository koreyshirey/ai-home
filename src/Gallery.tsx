import { useEffect, useState } from "react";
import { api, fmtAgo } from "./api";
import type { Artifact } from "./types";
import { KIND_ICON, home } from "./ArtifactView";
import { Chip, NavToggle, MachineBadge } from "./ui";

type Row = Artifact & { session_name: string; repos: string[] };

/** Every artifact from every session, newest first. */
export function Gallery({ onOpen, onToggleNav }: { onOpen: (sessionId: string, aid: number) => void; onToggleNav: () => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [kinds, setKinds] = useState<{ kind: string; n: number }[]>([]);
  const [kind, setKind] = useState<string | undefined>();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    let dead = false;
    setLoading(true);
    api
      .gallery({ kind, q: debounced, limit: 200 })
      .then((r) => {
        if (dead) return;
        setRows(r.artifacts);
        setKinds(r.kinds ?? []);
        setErr("");
      })
      .catch((e) => !dead && setErr((e as Error).message))
      .finally(() => !dead && setLoading(false));
    return () => {
      dead = true;
    };
  }, [kind, debounced]);

  return (
    <div className="h-full flex flex-col min-w-0">
      <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 space-y-1.5">
        <div className="flex items-center gap-2">
          <NavToggle onClick={onToggleNav} />
          <h1 className="text-title font-medium">Artifacts</h1>
          <input className="inp !py-1 text-body ml-auto max-w-xs" type="search" placeholder="filter by name…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-1">
          {kinds.map((k) => (
            <Chip key={k.kind} active={kind === k.kind} onClick={() => setKind(kind === k.kind ? undefined : k.kind)}>
              {KIND_ICON[k.kind] ?? "•"} {k.kind} · {k.n}
            </Chip>
          ))}
        </div>
      </header>
      <div className="flex-1 overflow-y-auto scroll-thin">
        <ul className="divide-y divide-zinc-800/60 max-w-4xl">
          {err && <li className="p-4 text-ui text-red-300">Could not load artifacts: {err}</li>}
          {!err && rows.length === 0 && <li className="p-4 text-ui text-zinc-500">{loading ? "Loading…" : q || kind ? "No matches." : "Nothing here yet."}</li>}
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => onOpen(r.session_id, r.id)} className="w-full text-left px-4 py-2 hover:bg-zinc-800/50 flex items-center gap-3">
                <span className="w-6 text-center shrink-0">{KIND_ICON[r.kind] ?? "•"}</span>
                <div className="min-w-0 flex-1">
                  <div className="text-body truncate font-mono">{r.path ? home(r.path) : r.title ?? r.kind}</div>
                  <div className="text-small text-zinc-500 truncate flex items-center gap-2">
                    <span className="truncate">{r.session_name}</span>
                    {r.repos.slice(0, 1).map((x) => (
                      <span key={x} className="font-mono text-zinc-500">
                        {x}
                      </span>
                    ))}
                    {r.machine && <MachineBadge id={r.machine} />}
                    {r.version > 1 && <span>v{r.version}</span>}
                  </div>
                </div>
                <span className="text-small text-zinc-500 shrink-0">{fmtAgo(r.ts)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
