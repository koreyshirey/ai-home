import { color, machineColor } from "./tokens";
import { cfg } from "./config";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fmtAgo, fmtTokens } from "./api";
import { Chip, NavToggle } from "./ui";
import { useLive } from "./useLive";

interface Bucket {
  calls: number;
  sessions: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cost: number;
  unpriced_calls: number;
}
export type UsageDataT = UsageData;

/** One subscription window (5-hour session, weekly…) with its projection (server/usage.ts project). */
export interface LimitWindow {
  win: string;
  label: string;
  pct: number;
  resets_at: number | null;
  expired: boolean;
  window_min: number | null;
  as_of: number;
  pace: "recent" | "window" | null;
  pct_per_hour: number | null;
  runs_out_at: number | null;
  pct_at_reset: number | null;
}
export interface Account {
  id: string;
  label: string;
  plan: string | null;
  ok: boolean;
  error: string | null;
  reported_at: number;
  windows: LimitWindow[];
}

interface UsageData {
  days: { day: string; turns: number; machines: Record<string, Bucket> }[];
  totals: Bucket & { turns: number };
  by_machine: (Bucket & { key: string })[];
  by_harness: (Bucket & { key: string })[];
  by_model: (Bucket & { key: string })[];
  by_effort: (Bucket & { key: string })[];
  by_repo: (Bucket & { key: string })[];
  by_entrypoint: (Bucket & { key: string })[];
  unpriced_models: string[];
  assumptions: string[];
  limits: Account[];
  backfill: { done_pct: number } | null;
}

// The last answer per range, shown at once on the next open while a fresh one loads.
const CACHE_KEY = (days: number) => `aihome.usage.${days}`;
function cached(days: number): UsageData | null {
  try {
    const v = JSON.parse(localStorage.getItem(CACHE_KEY(days)) || "null");
    return v && Array.isArray(v.days) && Array.isArray(v.by_harness) ? v : null;
  } catch {
    return null;
  }
}

type Metric = "cost" | "output" | "input" | "cache_read" | "calls";
const METRICS: { v: Metric; label: string; fmt: (n: number) => string }[] = [
  { v: "cost", label: "cost", fmt: (n) => "$" + n.toFixed(n < 10 ? 2 : 0) },
  { v: "output", label: "output tokens", fmt: fmtTokens },
  { v: "input", label: "input tokens", fmt: fmtTokens },
  { v: "cache_read", label: "cache reads", fmt: fmtTokens },
  { v: "calls", label: "API calls", fmt: (n) => String(n) },
];

const SURFACE = color.surface;

/** Machines in a fixed order (the default machine first, then by name) with their colours. */
function machineOrder(keys: string[]): { key: string; color: string }[] {
  const first = cfg.defaultMachine;
  const sorted = [...keys].sort((a, b) => Number(b === first) - Number(a === first) || a.localeCompare(b));
  return sorted.map((key) => ({ key, color: machineColor(key, first) }));
}

export function Usage({ onToggleNav }: { onToggleNav: () => void }) {
  const [days, setDays] = useState(30);
  const [metric, setMetric] = useState<Metric>("cost");
  const [data, setData] = useState<UsageData | null>(() => cached(30));
  const [limits, setLimits] = useState<Account[] | null>(() => cached(30)?.limits ?? null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    setErr("");
    const c = cached(days);
    if (c) setData(c);
    setLoading(true);
    let gone = false;
    api
      .usage(days)
      .then((d) => {
        if (gone) return;
        setData(d);
        setLimits(d.limits);
        try {
          localStorage.setItem(CACHE_KEY(days), JSON.stringify(d));
        } catch {}
      })
      .catch((e) => !gone && setErr(e.message))
      .finally(() => !gone && setLoading(false));
    return () => {
      gone = true;
    };
  }, [days]);

  // Opening the page asked the agents for fresh limits; they land a few seconds later.
  const reloadLimits = useCallback(() => {
    api
      .usageLimits()
      .then((r) => setLimits(r.limits))
      .catch(() => {});
  }, []);
  useLive((e) => {
    if (e.t === "usage" || e.t === "resync") reloadLimits();
  });
  // Projections move with the clock even when no report arrives.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  const machines = useMemo(() => machineOrder(data ? data.by_machine.map((m) => m.key) : []), [data]);
  const m = METRICS.find((x) => x.v === metric)!;

  return (
    <div className="h-full flex flex-col min-w-0">
      <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 space-y-1.5">
        <div className="flex items-center gap-2">
          <NavToggle onClick={onToggleNav} />
          <h1 className="text-title font-medium">Usage</h1>
          <span className="text-small text-zinc-500">every harness, every machine</span>
          {loading && data && <span className="text-meta text-zinc-600">updating…</span>}
        </div>
        {/* One sideways-scrolling row on a phone, so the chart starts on the first screen. */}
        <div className="flex gap-1 items-center overflow-x-auto scroll-thin max-sm:-mx-3 max-sm:px-3 sm:flex-wrap [&>*]:shrink-0">
          {[7, 30, 90, 365, 0].map((d) => (
            <Chip key={d} active={days === d} onClick={() => setDays(d)}>
              {d === 0 ? "all time" : `${d} days`}
            </Chip>
          ))}
          <span className="w-px h-4 bg-zinc-800 mx-1" />
          {METRICS.map((x) => (
            <Chip key={x.v} active={metric === x.v} onClick={() => setMetric(x.v)}>
              {x.label}
            </Chip>
          ))}
        </div>
      </header>
      <div className="flex-1 overflow-y-auto scroll-thin px-3 sm:px-4 py-3 space-y-3 sm:space-y-4">
        {err && <div className="text-ui text-red-300">{err}</div>}
        {limits && limits.length > 0 && <Subscriptions accounts={limits} />}
        {!data && !err && <div className="text-ui text-zinc-500">Loading…</div>}
        {data?.backfill && <div className="text-small text-amber-300/80">Building the usage index from the archive ({data.backfill.done_pct}%); totals are partial until it finishes.</div>}
        {data && (
          <>
            <div className="grid grid-cols-3 lg:grid-cols-6 gap-1.5 sm:gap-2">
              <Tile label="At API rates" value={"$" + data.totals.cost.toLocaleString("en-US", { maximumFractionDigits: 0 })} hint={data.totals.unpriced_calls ? `${data.totals.unpriced_calls} calls unpriced` : undefined} />
              <Tile label="Sessions" value={data.totals.sessions.toLocaleString()} />
              <Tile label="Turns" value={data.totals.turns.toLocaleString()} />
              <Tile label="API calls" value={data.totals.calls.toLocaleString()} />
              <Tile label="Output tokens" value={fmtTokens(data.totals.output)} />
              <Tile label="Cache reads" value={fmtTokens(data.totals.cache_read)} hint={`${fmtTokens(data.totals.cache_write)} written`} />
            </div>

            <section className="rounded-xl border border-zinc-800/80 p-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui mb-2">
                <span className="font-medium">{m.label} per day</span>
                <span className="text-zinc-500">by machine</span>
                <div className="ml-auto flex items-center gap-3">
                  {machines.map((mc) => (
                    <span key={mc.key} className="inline-flex items-center gap-1.5 text-zinc-300">
                      <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: mc.color }} />
                      {mc.key}
                    </span>
                  ))}
                </div>
              </div>
              <DailyColumns data={data} machines={machines} metric={metric} fmt={m.fmt} />
            </section>

            <div className="grid md:grid-cols-2 2xl:grid-cols-4 gap-3">
              <Breakdown title="By harness" rows={data.by_harness} metric={metric} fmt={m.fmt} total={data.totals} />
              <Breakdown title="By project (first repo)" rows={data.by_repo} metric={metric} fmt={m.fmt} total={data.totals} />
              <Breakdown title="By model" rows={data.by_model} metric={metric} fmt={m.fmt} total={data.totals} />
              <Breakdown title="By effort" rows={data.by_effort} metric={metric} fmt={m.fmt} total={data.totals} />
              <Breakdown title="By entry point" rows={data.by_entrypoint} metric={metric} fmt={m.fmt} total={data.totals} />
            </div>

            <div className="text-small text-zinc-500 space-y-0.5">
              {data.assumptions.map((a) => (
                <div key={a}>· {a}</div>
              ))}
              {data.unpriced_models.length > 0 && <div>· unpriced models: {data.unpriced_models.join(", ")}</div>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-zinc-800/80 px-2 py-1.5 sm:px-3 sm:py-2 min-w-0">
      <div className="text-meta sm:text-small text-zinc-500 truncate">{label}</div>
      <div className="text-title sm:text-display font-medium sm:mt-0.5 tabular-nums truncate">{value}</div>
      {hint && <div className="text-meta text-zinc-600 truncate">{hint}</div>}
    </div>
  );
}

/** Stacked columns, one per day (the hub's time zone), segments by machine. Inline SVG. */
function DailyColumns({ data, machines, metric, fmt }: { data: UsageData; machines: { key: string; color: string }[]; metric: Metric; fmt: (n: number) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  // Drawn at the box's real width, so the 10 px labels stay 10 px on a phone
  // instead of shrinking with a scaled viewBox.
  const [W, setW] = useState(920);
  const ro = useRef<ResizeObserver | null>(null);
  const box = useCallback((el: HTMLDivElement | null) => {
    ro.current?.disconnect();
    if (!el) return;
    const r = new ResizeObserver(() => setW(Math.max(280, Math.round(el.clientWidth))));
    r.observe(el);
    ro.current = r;
  }, []);
  const H = W < 600 ? 170 : 240;
  const padL = 44;
  const padR = 8;
  const padT = 14;
  const padB = 26;
  const days = data.days;
  const totals = days.map((d) => machines.reduce((n, mc) => n + (d.machines[mc.key]?.[metric] ?? 0), 0));
  const max = Math.max(1e-9, ...totals);
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const slot = plotW / Math.max(days.length, 1);
  const barW = Math.min(24, Math.max(1, slot - (slot > 6 ? 3 : 1)));
  const y = (v: number) => padT + plotH - (v / max) * plotH;
  const maxIdx = totals.indexOf(Math.max(...totals));
  const gridVals = [0.25, 0.5, 0.75, 1].map((f) => f * max);
  const labelEvery = Math.ceil(days.length / Math.max(2, Math.floor(plotW / 56)));

  return (
    <div ref={box} className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block w-full h-auto select-none" role="img" aria-label={`${metric} per day by machine`}>
        {gridVals.map((v) => (
          <g key={v}>
            <line x1={padL} x2={W - padR} y1={y(v)} y2={y(v)} stroke="#1f2733" strokeWidth={1} />
            <text x={padL - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="#71717a">
              {fmt(v)}
            </text>
          </g>
        ))}
        <line x1={padL} x2={W - padR} y1={y(0)} y2={y(0)} stroke="#2a3340" strokeWidth={1} />
        {days.map((d, i) => {
          const x = padL + i * slot + (slot - barW) / 2;
          let acc = 0;
          const segs = machines.map(({ key: mk, color: fill }) => {
            const v = d.machines[mk]?.[metric] ?? 0;
            const y0 = y(acc + v);
            const h = y(acc) - y0;
            acc += v;
            return { mk, fill, v, y0, h };
          });
          const top = segs.filter((s) => s.v > 0).slice(-1)[0];
          return (
            <g key={d.day} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onTouchStart={() => setHover(i)}>
              {/* hit target: the whole slot */}
              <rect x={padL + i * slot} y={padT} width={slot} height={plotH} fill={hover === i ? "#ffffff08" : "transparent"} />
              {segs.map((s) =>
                s.v > 0 ? (
                  <rect key={s.mk} x={x} y={s.y0 + (s === top ? 0 : 0)} width={barW} height={Math.max(0, s.h - (s === top ? 0 : 2))} rx={s === top ? 4 : 0} fill={s.fill} stroke={SURFACE} strokeWidth={0} />
                ) : null,
              )}
              {/* square the rounded top's bottom corners by overlaying a flat strip when the top segment is tall enough */}
              {top && top.h > 8 && <rect x={x} y={top.y0 + 4} width={barW} height={Math.max(0, top.h - 4 - 2)} fill={top.fill} />}
              {i === maxIdx && totals[i] > 0 && (
                <text x={x + barW / 2} y={y(totals[i]) - 4} textAnchor="middle" fontSize={10} fill="#d4d4d8">
                  {fmt(totals[i])}
                </text>
              )}
              {/* every nth day, plus the last when it has room; the last is right-aligned so it never clips */}
              {(i % labelEvery === 0 || (i === days.length - 1 && i % labelEvery >= Math.max(2, labelEvery / 2))) && (
                <text x={i === days.length - 1 ? Math.min(x + barW / 2 + 14, W - padR) : x + barW / 2} y={H - 8} textAnchor={i === days.length - 1 ? "end" : "middle"} fontSize={10} fill="#71717a">
                  {d.day.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {hover != null && days[hover] && (
        <div className="absolute top-1 right-1 rounded-md border border-zinc-700 bg-zinc-900/95 px-2.5 py-1.5 text-small shadow-lg pointer-events-none">
          <div className="text-zinc-300 font-medium">{days[hover].day}</div>
          {machines.map(({ key: mk, color: fill }) => {
            const b = days[hover].machines[mk];
            if (!b) return null;
            return (
              <div key={mk} className="flex items-center gap-1.5 text-zinc-400">
                <span className="inline-block w-2 h-2 rounded-sm" style={{ background: fill }} />
                {mk}: {fmt(b[metric])} <span className="text-zinc-600">· {b.sessions} sessions</span>
              </div>
            );
          })}
          <div className="text-zinc-500">{days[hover].turns} turns</div>
        </div>
      )}
    </div>
  );
}

function Breakdown({ title, rows, metric, fmt, total }: { title: string; rows: (Bucket & { key: string })[]; metric: Metric; fmt: (n: number) => string; total: Bucket }) {
  const sum = Math.max(1e-9, total[metric] as number);
  const sorted = [...rows].sort((a, b) => (b[metric] as number) - (a[metric] as number)).slice(0, 10);
  return (
    <section className="rounded-xl border border-zinc-800/80 p-3">
      <div className="text-ui font-medium mb-1.5">{title}</div>
      <table className="w-full text-ui">
        <tbody>
          {sorted.map((r) => {
            const v = r[metric] as number;
            return (
              <tr key={r.key} className="border-t border-zinc-800/50">
                <td className="py-1 pr-2 truncate max-w-[12rem]">{r.key}</td>
                <td className="py-1 w-[40%]">
                  <div className="h-1.5 rounded bg-zinc-800/80">
                    <div className="h-1.5 rounded bg-zinc-400/70" style={{ width: `${Math.min(100, (v / sum) * 100)}%` }} />
                  </div>
                </td>
                <td className="py-1 pl-2 text-right tabular-nums text-zinc-300">{fmt(v)}</td>
                <td className="py-1 pl-2 text-right tabular-nums text-zinc-600 w-12">{((v / sum) * 100).toFixed(0)}%</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

// ── subscriptions: what is left, and when it runs out at this pace ──────────

function fmtClock(ms: number): string {
  const d = new Date(ms);
  const day = (x: Date) => x.toLocaleDateString("en-US", { timeZone: cfg.timeZone });
  const time = d.toLocaleTimeString("en-US", { timeZone: cfg.timeZone, hour: "numeric", minute: "2-digit" });
  if (day(d) === day(new Date())) return time;
  if (day(d) === day(new Date(Date.now() + 86_400_000))) return `tomorrow ${time}`;
  if (ms - Date.now() < 6 * 86_400_000) return `${d.toLocaleDateString("en-US", { timeZone: cfg.timeZone, weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString("en-US", { timeZone: cfg.timeZone, month: "short", day: "numeric" })} ${time}`;
}
function fmtIn(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function Subscriptions({ accounts }: { accounts: Account[] }) {
  return (
    <section className="grid lg:grid-cols-2 gap-3">
      {accounts.map((a) => (
        <div key={a.id} className="rounded-xl border border-zinc-800/80 p-3 space-y-2.5 min-w-0">
          <div className="flex items-baseline gap-2 text-ui">
            <span className="font-medium">{a.label}</span>
            {a.plan && <span className="rounded bg-zinc-800 px-1.5 py-px text-small text-zinc-300">{a.plan}</span>}
            <span className="ml-auto text-meta text-zinc-600">{a.reported_at ? `checked ${fmtAgo(a.reported_at)}` : ""}</span>
          </div>
          {!a.ok && a.error && <div className="text-small text-amber-300/80">Couldn't read the limits: {a.error}</div>}
          {a.windows.length === 0 && a.ok && <div className="text-small text-zinc-500">No limits reported.</div>}
          {a.windows.map((w) => (
            <Meter key={w.win} w={w} />
          ))}
        </div>
      ))}
    </section>
  );
}

function Meter({ w }: { w: LimitWindow }) {
  const now = Date.now();
  const pct = w.resets_at && w.resets_at <= now ? 0 : w.pct;
  const resetPassed = !!w.resets_at && w.resets_at <= now;
  const out = w.runs_out_at && !resetPassed ? w.runs_out_at : null;
  const level = pct >= 90 || (out && out - now < 3600_000) ? "critical" : pct >= 75 || out ? "warning" : "ok";
  const fill = level === "critical" ? "bg-red-400" : level === "warning" ? "bg-amber-400" : "bg-zinc-300/80";
  // Where an even pace would be by now: a bar past this tick is ahead of it.
  const evenAt = w.resets_at && w.window_min && !resetPassed ? Math.min(100, Math.max(0, 100 - ((w.resets_at - now) / (w.window_min * 60_000)) * 100)) : null;
  let line: string;
  let tone = "text-zinc-400";
  if (resetPassed) line = `reset ${fmtClock(w.resets_at!)}; no use reported since`;
  else if (out) {
    line = `runs out ${fmtClock(out)} at this pace (in ${fmtIn(out - now)}${w.resets_at ? `, ${fmtIn(w.resets_at - out)} before the reset` : ""})`;
    tone = level === "critical" ? "text-red-300" : "text-amber-300";
  } else if (w.pct_per_hour === 0) line = "idle lately; lasts to the reset";
  else if (w.pct_at_reset != null) line = `lasts to the reset at this pace (about ${Math.round(w.pct_at_reset)}% by then)`;
  else line = "pace not known yet";
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2 text-ui">
        <span className="text-zinc-300">{w.label}</span>
        <span className="tabular-nums font-medium">{Math.round(pct)}%</span>
        {w.resets_at && !resetPassed && <span className="ml-auto text-small text-zinc-500">resets {fmtClock(w.resets_at)}</span>}
      </div>
      <div className="relative h-2 rounded bg-zinc-800/80" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={`${w.label} used`}>
        <div className={`h-2 rounded ${fill}`} style={{ width: `${Math.min(100, pct)}%` }} />
        {evenAt != null && <div className="absolute -top-0.5 h-3 w-px bg-zinc-500" style={{ left: `${evenAt}%` }} title="where an even pace would be by now" />}
      </div>
      <div className={`text-small ${tone}`}>
        {level !== "ok" && <span aria-hidden>{level === "critical" ? "⛔ " : "⚠ "}</span>}
        {line}
        {w.pct_per_hour != null && w.pct_per_hour > 0 && !resetPassed && <span className="text-zinc-600"> · {w.pct_per_hour.toFixed(w.pct_per_hour < 1 ? 2 : 1)}%/h {w.pace === "recent" ? "lately" : "on average this window"}</span>}
      </div>
    </div>
  );
}
