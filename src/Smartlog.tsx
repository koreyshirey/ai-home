import { color } from "./tokens";
import { DeployGlyph } from "./Deploys";
import { useEffect, useMemo, useState } from "react";
import { api, fmtAgo } from "./api";
import type { Commit, Machine } from "./types";
import { openLink } from "./Markdown";
import { taskUrl } from "./config";

/**
 * Smartlog: one repo's history as a lane graph, the way Sapling's ISL draws
 * it. Children sit above parents; each branch gets a lane; heads carry
 * their branch names as pills; a machine whose checkout is at a head is
 * marked there; long linear runs with nothing on them fold into one
 * "N more" row that opens on tap. Selecting a row hands the commit to the
 * caller (detail, diff). Read-only: the hub's repos are bare mirrors.
 */

const LANE_W = 14;
const ROW_H = 44;
const FOLD_H = 26;
const LANE_COLORS = ["#3987e5", "#d95926", "#199e70", "#a855f7", "#eab308", "#06b6d4", "#f43f5e", "#84cc16"];
/** Open a commit's task in the tracker, when the tasks integration has a URL. */
const openTask = (t: string) => {
  const u = taskUrl(t);
  if (u) openLink(u);
};

interface Row {
  cm: Commit;
  lane: number;
  /** lanes active above this row: expected sha per lane */
  before: (string | null)[];
  /** lanes active below this row */
  after: (string | null)[];
  /** lanes (other than `lane`) that flow into this commit from above */
  joins: number[];
  /** lanes newly started below for extra parents */
  forks: number[];
}

type Item = { kind: "row"; row: Row } | { kind: "fold"; rows: Row[]; lanes: (string | null)[]; key: string };

/** Children above parents: a topological order that keeps the date order where it can. */
function topo(commits: Commit[]): Commit[] {
  const byShaMap = new Map(commits.map((c) => [c.sha, c]));
  const children = new Map<string, number>();
  for (const c of commits) for (const p of parentsOf(c)) if (byShaMap.has(p)) children.set(p, (children.get(p) ?? 0) + 1);
  const out: Commit[] = [];
  const ready = commits.filter((c) => !children.get(c.sha)).sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  const seen = new Set<string>();
  while (ready.length) {
    const c = ready.shift()!;
    if (seen.has(c.sha)) continue;
    seen.add(c.sha);
    out.push(c);
    for (const p of parentsOf(c)) {
      if (!byShaMap.has(p)) continue;
      const n = (children.get(p) ?? 1) - 1;
      children.set(p, n);
      if (n === 0) {
        const pc = byShaMap.get(p)!;
        // keep the list ordered by date so parallel branches interleave sensibly
        const i = ready.findIndex((r) => (r.date ?? 0) < (pc.date ?? 0));
        if (i === -1) ready.push(pc);
        else ready.splice(i, 0, pc);
      }
    }
  }
  // anything left (cycles cannot happen; missing parents already handled)
  for (const c of commits) if (!seen.has(c.sha)) out.push(c);
  return out;
}

function parentsOf(c: Commit): string[] {
  return (c.parents ?? "").split(/\s+/).filter(Boolean);
}

function layout(commits: Commit[]): Row[] {
  const lanes: (string | null)[] = [];
  const rows: Row[] = [];
  for (const cm of topo(commits)) {
    const before = [...lanes];
    let lane = lanes.indexOf(cm.sha);
    const joins: number[] = [];
    if (lane === -1) {
      lane = lanes.indexOf(null);
      if (lane === -1) lane = lanes.push(null) - 1;
    }
    // other lanes that were waiting for this commit merge into it
    for (let j = 0; j < lanes.length; j++) if (j !== lane && lanes[j] === cm.sha) joins.push(j), (lanes[j] = null);
    const ps = parentsOf(cm);
    const forks: number[] = [];
    lanes[lane] = ps[0] ?? null;
    for (const p of ps.slice(1)) {
      if (lanes.includes(p)) continue; // already drawn on its own lane; the edge will join it there
      let k = lanes.indexOf(null, 0);
      if (k === -1 || k === lane) k = lanes.push(null) - 1;
      lanes[k] = p;
      forks.push(k);
    }
    // trim trailing empty lanes
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    rows.push({ cm, lane, before, after: [...lanes], joins, forks });
  }
  return rows;
}

function interesting(r: Row, highlight?: Set<string>) {
  const ps = parentsOf(r.cm);
  return r.cm.refs.length > 0 || ps.length !== 1 || r.joins.length > 0 || r.forks.length > 0 || r.cm.sessions.length > 0 || (highlight?.has(r.cm.sha) ?? false) || r.cm.tasks.length > 0;
}

/** Fold runs of ≥ MIN_FOLD plain rows whose lane set does not change. */
function fold(rows: Row[], highlight: Set<string> | undefined, open: Set<string>, minFold: number): Item[] {
  const items: Item[] = [];
  let run: Row[] = [];
  const flush = () => {
    if (run.length >= minFold) {
      const key = run[0].cm.sha;
      if (open.has(key)) for (const r of run) items.push({ kind: "row", row: r });
      else items.push({ kind: "fold", rows: run, lanes: run[0].before, key });
    } else for (const r of run) items.push({ kind: "row", row: r });
    run = [];
  };
  for (const r of rows) {
    const same = r.before.length === r.after.length && r.before.every((v, i) => (v === null) === (r.after[i] === null));
    if (!interesting(r, highlight) && same) run.push(r);
    else {
      flush();
      items.push({ kind: "row", row: r });
    }
  }
  flush();
  return items;
}

function Graph({ row, width }: { row: Row; width: number }) {
  const x = (l: number) => l * LANE_W + LANE_W / 2;
  const cy = ROW_H / 2;
  const col = LANE_COLORS[row.lane % LANE_COLORS.length];
  const lines: React.ReactNode[] = [];
  // lanes continuing straight through (active above and below, not this node's lane)
  const n = Math.max(row.before.length, row.after.length);
  for (let j = 0; j < n; j++) {
    if (j === row.lane) continue;
    const above = row.before[j] != null && !row.joins.includes(j);
    const below = row.after[j] != null && !row.forks.includes(j);
    if (above && below) lines.push(<line key={`t${j}`} x1={x(j)} y1={0} x2={x(j)} y2={ROW_H} stroke={LANE_COLORS[j % LANE_COLORS.length]} strokeWidth={1.5} />);
    else if (above) lines.push(<line key={`a${j}`} x1={x(j)} y1={0} x2={x(j)} y2={cy} stroke={LANE_COLORS[j % LANE_COLORS.length]} strokeWidth={1.5} />);
    else if (below) lines.push(<line key={`b${j}`} x1={x(j)} y1={cy} x2={x(j)} y2={ROW_H} stroke={LANE_COLORS[j % LANE_COLORS.length]} strokeWidth={1.5} />);
  }
  // this lane: from above if a child expected us; to below if we have a first parent
  if (row.before[row.lane] === row.cm.sha) lines.push(<line key="in" x1={x(row.lane)} y1={0} x2={x(row.lane)} y2={cy} stroke={col} strokeWidth={1.5} />);
  if (row.after[row.lane] != null) lines.push(<line key="out" x1={x(row.lane)} y1={cy} x2={x(row.lane)} y2={ROW_H} stroke={col} strokeWidth={1.5} />);
  // joins: curves from other lanes above into the node
  for (const j of row.joins) lines.push(<path key={`j${j}`} d={`M${x(j)},0 C${x(j)},${cy} ${x(row.lane)},${cy * 0.4} ${x(row.lane)},${cy}`} fill="none" stroke={LANE_COLORS[j % LANE_COLORS.length]} strokeWidth={1.5} />);
  // forks: curves from the node down into new lanes (extra parents)
  for (const k of row.forks) lines.push(<path key={`f${k}`} d={`M${x(row.lane)},${cy} C${x(row.lane)},${cy * 1.6} ${x(k)},${cy} ${x(k)},${ROW_H}`} fill="none" stroke={LANE_COLORS[k % LANE_COLORS.length]} strokeWidth={1.5} />);
  const head = row.cm.refs.length > 0;
  const merge = parentsOf(row.cm).length > 1;
  return (
    <svg width={width} height={ROW_H} className="shrink-0 block">
      {lines}
      {merge ? <circle cx={x(row.lane)} cy={cy} r={4.5} fill={color.surface} stroke={col} strokeWidth={1.5} /> : <circle cx={x(row.lane)} cy={cy} r={head ? 5 : 3.5} fill={head ? col : color.surface} stroke={col} strokeWidth={head ? 2 : 1.5} />}
    </svg>
  );
}

function FoldGraph({ lanes, width }: { lanes: (string | null)[]; width: number }) {
  const x = (l: number) => l * LANE_W + LANE_W / 2;
  return (
    <svg width={width} height={FOLD_H} className="shrink-0 block">
      {lanes.map((v, j) => (v == null ? null : <line key={j} x1={x(j)} y1={0} x2={x(j)} y2={FOLD_H} stroke={LANE_COLORS[j % LANE_COLORS.length]} strokeWidth={1.5} strokeDasharray="2 3" />))}
    </svg>
  );
}

export function Smartlog({
  repo,
  selected,
  onSelect,
  highlight,
  machines = [],
  compact = false,
  limit = 300,
  minFold = 5,
}: {
  repo: string;
  selected: string | null;
  onSelect: (cm: Commit) => void;
  /** shas to call out (e.g. this session's commits); everything else is quieter */
  highlight?: Set<string>;
  machines?: Machine[];
  compact?: boolean;
  limit?: number;
  minFold?: number;
}) {
  const [commits, setCommits] = useState<Commit[]>([]);
  const [heads, setHeads] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    setErr("");
    api
      .gitGraph(repo, limit)
      .then((r) => {
        setCommits(r.commits);
        setHeads(r.heads);
      })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [repo, limit]);

  const rows = useMemo(() => layout(commits), [commits]);
  const items = useMemo(() => fold(rows, highlight, open, minFold), [rows, highlight, open, minFold]);
  const laneCount = useMemo(() => rows.reduce((n, r) => Math.max(n, r.before.length, r.after.length, r.lane + 1), 1), [rows]);
  const width = laneCount * LANE_W + 4;

  // Which machines sit at which branch head (ahead/behind 0 = same commit as the mirror).
  const here = useMemo(() => {
    const m = new Map<string, { machine: string; note: string }[]>();
    for (const mc of machines) {
      const g = mc.git?.[repo];
      if (!g?.branch) continue;
      const sha = heads[g.branch];
      if (!sha) continue;
      const note = g.ahead ? `+${g.ahead} unpushed` : g.behind ? `${g.behind} behind` : "";
      if (!m.has(sha)) m.set(sha, []);
      m.get(sha)!.push({ machine: mc.id, note: note + (g.dirty ? `${note ? ", " : ""}${g.dirty} dirty` : "") });
    }
    return m;
  }, [machines, heads, repo]);

  if (err) return <div className="p-3 text-ui text-red-300">{err}</div>;
  if (loading && commits.length === 0) return <div className="p-3 text-ui text-zinc-500">Loading {repo}…</div>;
  if (commits.length === 0) return <div className="p-3 text-ui text-zinc-500">No commits indexed for {repo} yet (the scan runs every 5 minutes).</div>;

  return (
    <div className="slog divide-y divide-zinc-800/40">
      {items.map((it) => {
        if (it.kind === "fold") {
          return (
            <button key={`fold-${it.key}`} type="button" onClick={() => setOpen((s) => new Set(s).add(it.key))} className="w-full flex items-center text-left hover:bg-zinc-800/40" style={{ height: FOLD_H }}>
              <FoldGraph lanes={it.lanes} width={width} />
              <span className="text-small text-zinc-500 pl-2">
                ⋯ {it.rows.length} more commit{it.rows.length === 1 ? "" : "s"} · {fmtAgo(it.rows[it.rows.length - 1].cm.date)} → {fmtAgo(it.rows[0].cm.date)}
              </span>
            </button>
          );
        }
        const { row } = it;
        const cm = row.cm;
        const dim = highlight && highlight.size > 0 && !highlight.has(cm.sha);
        const hot = highlight?.has(cm.sha);
        const at = here.get(cm.sha) ?? [];
        // Branch and checkout chips: beside the subject when the list is wide,
        // on the second line when it is narrow (a phone, or the side pane), so
        // the subject keeps its width. index.css .slog picks one.
        const chips = (where: "top" | "sub") => (
          <span className={`slog-chips-${where} items-center gap-1 whitespace-nowrap ${where === "top" ? "shrink-0" : "min-w-0 overflow-hidden"}`}>
            {cm.refs.map((r) => (
              <span key={r} className={`rounded px-1.5 bg-sky-500/10 border border-sky-500/40 text-sky-300 font-mono text-meta shrink-0`} title="branch / tag">
                {r}
              </span>
            ))}
            {at.map((h) => (
              <span key={h.machine} className={`rounded px-1.5 bg-emerald-500/10 border border-emerald-500/40 text-emerald-300 text-meta ${where === "sub" ? "truncate min-w-0" : ""}`} title={`${h.machine}'s checkout is here${h.note ? ` (${h.note})` : ""}`}>
                ● {h.machine}
                {h.note ? ` · ${h.note}` : ""}
              </span>
            ))}
          </span>
        );
        const hasChips = cm.refs.length > 0 || at.length > 0;
        return (
          <button
            key={cm.sha}
            type="button"
            onClick={() => onSelect(cm)}
            className={`w-full flex items-stretch text-left hover:bg-zinc-800/50 ${selected === cm.sha ? "bg-zinc-800/70" : ""} ${dim ? "opacity-60" : ""}`}
            style={{ height: ROW_H }}
          >
            <Graph row={row} width={width} />
            <div className="min-w-0 flex-1 pl-2 pr-3 py-1 flex flex-col justify-center">
              <div className="flex items-center gap-2 min-w-0">
                {hasChips && chips("top")}
                <span className={`text-body truncate ${hot ? "text-amber-200" : ""}`}>{cm.subject}</span>
                <span className="text-small text-zinc-500 shrink-0 ml-auto">{fmtAgo(cm.date)}</span>
              </div>
              <div className="flex items-center gap-2 text-small text-zinc-500 min-w-0">
                {hasChips && chips("sub")}
                <span className="font-mono text-amber-300/80">{cm.short}</span>
                <DeployGlyph d={cm.deploy} />
                {cm.claude ? <span title="Co-Authored-By: Claude">✦ Claude</span> : <span className="truncate">{cm.author}</span>}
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
                {cm.sessions[0] && !compact && <span className="truncate text-zinc-400">⤴ {cm.sessions[0].name ?? cm.sessions[0].session_id.slice(0, 8)}</span>}
                <span className="ml-auto tabular-nums shrink-0">
                  <span className="text-emerald-400">+{cm.additions ?? 0}</span> <span className="text-red-400">−{cm.deletions ?? 0}</span>
                </span>
              </div>
            </div>
          </button>
        );
      })}
    </div>
  );
}
