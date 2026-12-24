// Usage (docs/USAGE.md): tokens and API-equivalent cost per model call from
// every harness, plus the subscription limits the agents report.
//
// Calls live in `usage_calls`, one row per call: filled at ingest from the
// archived transcripts (transcript.ts upsertCall) and from agent rows for
// harnesses that are not archived (Codex exec). The page used to GROUP BY
// over the whole messages table on every open; now it reads a few thousand
// narrow rows by an index on ts.
//
// Cost is what the same calls would bill at first-party API rates. the owner's
// subscriptions are flat fees; the limits panel shows what is left of them.
import { db, json, nowMs, getMeta, setMeta } from "./db";
import config from "./config";

// $/MTok. Anthropic: the claude-api skill's model table (cached 2026-10-06)
// plus its per-model cache-read notes; cache writes at the 1-hour rate (2x
// input), which is what Claude Code reports. OpenAI: gpt-6-luna standard
// rates as of 2026-12 ($0.10 in, $0.01 cached, $0.50 out; cache write $0.125).
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
const PRICES: { match: RegExp; price: Price; label: string }[] = [
  { match: /fable-5-1|mythos-5-1/, label: "Fable 5.1", price: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 20 } },
  { match: /fable-5|mythos-5/, label: "Fable 5", price: { input: 10, output: 50, cacheRead: 1.0, cacheWrite: 20 } },
  { match: /opus-5-5/, label: "Opus 5.5", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 } },
  { match: /opus-5|opus-4-8|opus-4-7|opus-4-6/, label: "Opus 4.6–5", price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 } },
  { match: /sonnet-5-5|sonnet-5/, label: "Sonnet 5–5.5", price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 4 } },
  { match: /sonnet-4-6/, label: "Sonnet 4.6", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 } },
  { match: /haiku-5-5/, label: "Haiku 5.5", price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.2 } },
  { match: /haiku-4-5/, label: "Haiku 4.5", price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 } },
  { match: /gpt-6-luna/, label: "GPT-6 Luna", price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } },
];

export function priceFor(model: string | null): Price | null {
  if (!model) return null;
  return PRICES.find((p) => p.match.test(model))?.price ?? null;
}

export function costOf(model: string | null, i: number, o: number, cr: number, cc: number): number | null {
  // Claude Code's synthetic messages (errors, interrupts) are not API calls.
  if (model === "<synthetic>") return 0;
  const p = priceFor(model);
  if (!p) return null;
  return (i * p.input + o * p.output + cr * p.cacheRead + cc * p.cacheWrite) / 1_000_000;
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
export function dayOf(ms: number) {
  return dayFmt.format(new Date(ms)); // YYYY-MM-DD
}

/** Which harness a call came from. */
export function harnessOf(entrypoint: string | null, model: string | null): string {
  if (entrypoint === "codex" || /^(codex:|gpt-|o\d)/.test(model ?? "")) return "Codex";
  return "Claude Code";
}

interface Agg {
  calls: number;
  sessions: Set<string>;
  i: number;
  o: number;
  cr: number;
  cc: number;
  cost: number;
  unpriced: number;
}
function agg(): Agg {
  return { calls: 0, sessions: new Set(), i: 0, o: 0, cr: 0, cc: 0, cost: 0, unpriced: 0 };
}
function add(a: Agg, r: Call, cost: number | null) {
  a.calls++;
  if (r.session_id) a.sessions.add(r.session_id);
  a.i += r.input;
  a.o += r.output;
  a.cr += r.cache_read;
  a.cc += r.cache_write;
  if (cost == null) a.unpriced++;
  else a.cost += cost;
}
function out(a: Agg) {
  return { calls: a.calls, sessions: a.sessions.size, input: a.i, output: a.o, cache_read: a.cr, cache_write: a.cc, cost: Math.round(a.cost * 100) / 100, unpriced_calls: a.unpriced };
}

interface Call {
  session_id: string | null;
  ts: number;
  model: string | null;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  source: string | null;
  machine: string | null;
  repo: string | null;
  entry: string | null;
}

// ── backfill: usage_calls from the messages already indexed ─────────────────
// Once, in slices of message ids so the hub keeps serving while it runs.
// Ingest writes new calls as they arrive, and the upsert keeps the max of
// each count, so overlapping the two is harmless.
const BACKFILL_KEY = "usage_calls_backfill"; // last message id done, or "done"
const SLICE = 25_000;
const backfillSlice = db.prepare(`
  INSERT INTO usage_calls (key, session_id, ts, model, input, output, cache_read, cache_write)
  SELECT api_msg_id, MIN(session_id), MIN(ts), MAX(model),
         MAX(COALESCE(input_tokens,0)), MAX(COALESCE(output_tokens,0)), MAX(COALESCE(cache_read,0)), MAX(COALESCE(cache_create,0))
  FROM messages WHERE id > ? AND id <= ? AND api_msg_id IS NOT NULL GROUP BY api_msg_id
  ON CONFLICT(key) DO UPDATE SET
    ts = MIN(COALESCE(usage_calls.ts, excluded.ts), COALESCE(excluded.ts, usage_calls.ts)),
    model = COALESCE(usage_calls.model, excluded.model),
    input = MAX(usage_calls.input, excluded.input), output = MAX(usage_calls.output, excluded.output),
    cache_read = MAX(usage_calls.cache_read, excluded.cache_read), cache_write = MAX(usage_calls.cache_write, excluded.cache_write)
`);
let backfill: { done: boolean; at: number; max: number } = { done: getMeta(BACKFILL_KEY) === "done", at: 0, max: 0 };

export function startUsageBackfill() {
  if (backfill.done) return;
  backfill.at = Number(getMeta(BACKFILL_KEY) ?? 0) || 0;
  backfill.max = (db.prepare(`SELECT COALESCE(MAX(id),0) m FROM messages`).get() as { m: number }).m;
  const t0 = nowMs();
  const step = () => {
    const hi = backfill.at + SLICE;
    backfillSlice.run(backfill.at, hi);
    backfill.at = hi;
    if (hi >= backfill.max) {
      backfill.done = true;
      setMeta(BACKFILL_KEY, "done");
      cache.clear();
      console.log(`[usage] backfill done in ${((nowMs() - t0) / 1000).toFixed(1)} s`);
      return;
    }
    setMeta(BACKFILL_KEY, String(hi));
    setTimeout(step, 5);
  };
  setTimeout(step, 2_000);
}

// ── agent reports ────────────────────────────────────────────────────────────
const upsertAgentCall = db.prepare(`
  INSERT INTO usage_calls (key, session_id, ts, model, input, output, cache_read, cache_write, source, machine, repo, entry)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, model = excluded.model, input = excluded.input, output = excluded.output,
    cache_read = excluded.cache_read, cache_write = excluded.cache_write, source = excluded.source, machine = excluded.machine,
    repo = excluded.repo, entry = excluded.entry
`);

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
const str = (v: unknown, n = 120) => (typeof v === "string" && v ? v.slice(0, n) : null);

/** { t: "usage.calls", rows } from an agent (agent/usage.mjs). */
export function recordAgentCalls(machine: string, rows: unknown) {
  if (!Array.isArray(rows)) return 0;
  let n = 0;
  db.transaction(() => {
    for (const r of rows.slice(0, 2000) as Record<string, unknown>[]) {
      const key = str(r?.key, 200);
      if (!key || typeof r.ts !== "number") continue;
      upsertAgentCall.run(key, str(r.session_id, 200), r.ts, str(r.model), num(r.input), num(r.output), num(r.cache_read), num(r.cache_write), str(r.source, 40) ?? "other", machine, str(r.repo, 80), str(r.entry, 60));
      n++;
    }
  })();
  if (n) cache.clear();
  return n;
}

const insertLimit = db.prepare(`INSERT OR REPLACE INTO usage_limits (account, win, ts, pct, resets_at, window_min, plan, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
const accounts = new Map<string, { id: string; label: string; plan: string | null; ok: boolean; error: string | null; at: number; machine: string }>();

/** { t: "usage.limits", accounts } from an agent. */
export function recordLimits(machine: string, list: unknown) {
  if (!Array.isArray(list)) return;
  const t = nowMs();
  db.transaction(() => {
    for (const a of list.slice(0, 10) as Record<string, unknown>[]) {
      const id = str(a?.id, 60);
      if (!id) continue;
      accounts.set(id, { id, label: str(a.label, 60) ?? id, plan: str(a.plan, 40), ok: a.ok === true, error: str(a.error, 200), at: t, machine });
      if (a.ok !== true) continue;
      for (const w of (Array.isArray(a.windows) ? a.windows : []).slice(0, 12) as Record<string, unknown>[]) {
        const win = str(w?.win, 80);
        if (!win || typeof w.pct !== "number") continue;
        insertLimit.run(id, win, t, w.pct, typeof w.resets_at === "number" ? w.resets_at : null, typeof w.window_min === "number" ? w.window_min : null, str(a.plan, 40), str(w.label, 80));
      }
    }
  })();
  // A month of 5-minute snapshots is plenty for burn rates and the history line.
  db.prepare(`DELETE FROM usage_limits WHERE ts < ?`).run(t - 35 * 86_400_000);
}

interface LimitRow {
  account: string;
  win: string;
  ts: number;
  pct: number;
  resets_at: number | null;
  window_min: number | null;
  plan: string | null;
  label: string | null;
}

/**
 * When a window runs out at the current pace. Pace = the climb over the last
 * hour (5-hour windows) or last 12 h (longer ones) within the same window;
 * with under 30 minutes of history, the average since the window began.
 * Exported for the test.
 */
export function project(hist: LimitRow[], now: number) {
  const last = hist[hist.length - 1];
  const reset = last.resets_at;
  const expired = reset != null && reset <= now;
  const pct = expired ? 0 : last.pct;
  const winMs = (last.window_min ?? 0) * 60_000;
  const lookback = winMs && winMs <= 5 * 3600_000 ? 3600_000 : 12 * 3600_000;
  // Same window = same reset time (it moves by seconds between reads at most).
  const same = hist.filter((h) => h.resets_at != null && reset != null && Math.abs(h.resets_at - reset) < 120_000 && h.ts >= last.ts - lookback);
  let rate: number | null = null; // percent per ms
  let pace: "recent" | "window" | null = null;
  const first = same[0];
  if (!expired && first && last.ts - first.ts >= 30 * 60_000) {
    rate = Math.max(0, (last.pct - first.pct) / (last.ts - first.ts));
    pace = "recent";
  } else if (!expired && reset && winMs) {
    const start = reset - winMs;
    const elapsed = last.ts - start;
    if (elapsed > 60_000) {
      rate = last.pct / elapsed;
      pace = "window";
    }
  }
  let runs_out_at: number | null = null;
  let at_reset: number | null = null;
  if (rate && rate > 0) {
    const t = last.ts + (100 - last.pct) / rate;
    if (!reset || t < reset) runs_out_at = Math.round(t);
    if (reset) at_reset = Math.min(999, last.pct + rate * (reset - last.ts));
  } else if (rate === 0 && reset) at_reset = last.pct;
  return {
    win: last.win,
    label: last.label ?? last.win,
    pct,
    resets_at: reset,
    expired,
    window_min: last.window_min,
    as_of: last.ts,
    pace,
    pct_per_hour: rate != null ? rate * 3600_000 : null,
    runs_out_at,
    pct_at_reset: at_reset != null ? Math.round(at_reset * 10) / 10 : null,
    history: hist.filter((h) => !reset || h.resets_at == null || Math.abs(h.resets_at - reset) < 120_000).map((h) => [h.ts, h.pct]),
  };
}

const limitRows = db.prepare(`SELECT account, win, ts, pct, resets_at, window_min, plan, label FROM usage_limits WHERE ts >= ? ORDER BY ts`);
const lastPlan = db.prepare(`SELECT account, plan, MAX(ts) ts FROM usage_limits GROUP BY account`);

export function limits() {
  const now = nowMs();
  const rows = limitRows.all(now - 8 * 86_400_000) as LimitRow[];
  const by = new Map<string, Map<string, LimitRow[]>>();
  for (const r of rows) {
    if (!by.has(r.account)) by.set(r.account, new Map());
    const m = by.get(r.account)!;
    if (!m.has(r.win)) m.set(r.win, []);
    m.get(r.win)!.push(r);
  }
  const ids = new Set([...by.keys(), ...accounts.keys()]);
  const plans = new Map((lastPlan.all() as { account: string; plan: string | null }[]).map((r) => [r.account, r.plan]));
  return [...ids].sort().map((id) => {
    const a = accounts.get(id);
    const wins = [...(by.get(id)?.values() ?? [])].map((h) => project(h, now));
    // 5-hour first, then weekly, then the rest by window length.
    wins.sort((x, y) => (x.window_min ?? 1e9) - (y.window_min ?? 1e9) || x.label.localeCompare(y.label));
    return {
      id,
      label: a?.label ?? (id === "claude" ? "Claude" : id === "codex" ? "ChatGPT (Codex)" : id),
      plan: a?.plan ?? plans.get(id) ?? null,
      ok: a ? a.ok : wins.length > 0,
      error: a?.error ?? null,
      reported_at: a?.at ?? Math.max(0, ...wins.map((w) => w.as_of)),
      windows: wins,
    };
  });
}

// ── the page ─────────────────────────────────────────────────────────────────
const callsStmt = db.prepare(`SELECT session_id, ts, model, input, output, cache_read, cache_write, source, machine, repo, entry FROM usage_calls WHERE ts >= ?`);
// Uses the partial index messages_turns (db.ts); the WHERE must match it.
const turnsStmt = db.prepare(`SELECT ts FROM messages WHERE role='user' AND kind='text' AND is_sidechain=0 AND ts >= ?`);
const sessionsStmt = db.prepare(`SELECT id, machine, effort, entrypoint, repos FROM sessions`);

const cache = new Map<number, { at: number; data: Record<string, unknown> }>();
const FRESH_MS = 60_000;
const refreshing = new Set<number>();

function entryName(e: string): string {
  return e === "claude-vscode" ? "VS Code" : e === "sdk-ts" ? "AI Home (hosted)" : e === "sdk-cli" ? "Remote Control" : e === "codex" ? "AI Home (Codex)" : e === "cli" || e === "" ? "terminal" : e;
}

function compute(days: number) {
  const now = nowMs();
  const since = days > 0 ? now - days * 86_400_000 : 0;
  const sess = new Map<string, { machine: string; effort: string | null; entry: string; raw: string; repo: string | null }>();
  for (const s of sessionsStmt.all() as { id: string; machine: string; effort: string | null; entrypoint: string | null; repos: string }[]) {
    const e = s.entrypoint ?? "";
    sess.set(s.id, { machine: s.machine, effort: s.effort, entry: entryName(e), raw: e, repo: json<string[]>(s.repos, [])[0] ?? null });
  }

  const byDay = new Map<string, Map<string, Agg>>(); // day -> machine -> agg
  const byMachine = new Map<string, Agg>();
  const byModel = new Map<string, Agg>();
  const byEffort = new Map<string, Agg>();
  const byRepo = new Map<string, Agg>();
  const byEntry = new Map<string, Agg>();
  const byHarness = new Map<string, Agg>();
  const total = agg();
  const unpricedModels = new Set<string>();
  const bump = (m: Map<string, Agg>, k: string, r: Call, cost: number | null) => {
    let a = m.get(k);
    if (!a) m.set(k, (a = agg()));
    add(a, r, cost);
  };

  for (const r of callsStmt.all(since) as Call[]) {
    const s = r.session_id ? sess.get(r.session_id) : undefined;
    const machine = r.machine ?? s?.machine ?? "?";
    const cost = costOf(r.model, r.input, r.output, r.cache_read, r.cache_write);
    if (cost == null && r.model) unpricedModels.add(r.model);
    const d = dayOf(r.ts);
    if (!byDay.has(d)) byDay.set(d, new Map());
    bump(byDay.get(d)!, machine, r, cost);
    bump(byMachine, machine, r, cost);
    bump(byModel, (r.model ?? "unknown").replace(/^claude-/, "").replace(/^codex:/, ""), r, cost);
    bump(byEffort, s?.effort ?? "—", r, cost);
    bump(byRepo, r.repo ?? s?.repo ?? "—", r, cost);
    bump(byEntry, r.entry ?? s?.entry ?? "—", r, cost);
    bump(byHarness, r.source === "codex" ? "Codex" : harnessOf(s?.raw ?? null, r.model), r, cost);
    add(total, r, cost);
  }

  const turnsByDay = new Map<string, number>();
  let turns = 0;
  for (const t of turnsStmt.all(since) as { ts: number }[]) {
    const d = dayOf(t.ts);
    turnsByDay.set(d, (turnsByDay.get(d) ?? 0) + 1);
    turns++;
  }

  const dayList = [...byDay.keys()].sort();
  // Fill gaps so the chart has a slot per calendar day in range.
  const first = days > 0 ? dayOf(since) : dayList[0];
  const last = dayOf(now);
  const allDays: string[] = [];
  if (first) {
    for (let t = Date.parse(first + "T12:00:00Z"); t <= Date.parse(last + "T12:00:00Z") + 1; t += 86_400_000) allDays.push(new Date(t).toISOString().slice(0, 10));
  }
  const table = (m: Map<string, Agg>) =>
    [...m.entries()]
      .map(([k, a]) => ({ key: k, ...out(a) }))
      .sort((a, b) => b.cost - a.cost || b.output - a.output);

  return {
    days: allDays.map((d) => ({
      day: d,
      turns: turnsByDay.get(d) ?? 0,
      machines: Object.fromEntries([...(byDay.get(d) ?? new Map()).entries()].map(([m, a]) => [m, out(a)])),
    })),
    totals: { ...out(total), turns },
    by_machine: table(byMachine),
    by_harness: table(byHarness),
    by_model: table(byModel),
    by_effort: table(byEffort),
    by_repo: table(byRepo),
    by_entrypoint: table(byEntry),
    unpriced_models: [...unpricedModels],
    assumptions: [
      "cost = what the same calls would bill at first-party API rates; the subscriptions above are what is actually paid",
      "Claude cache writes priced at the 1-hour rate (2× input), which is what Claude Code uses",
      "Codex sessions AI Home hosted are counted from their archived transcripts; other Codex runs (codex exec) from ~/.codex on the machine",
      `days are ${config.timeZone}`,
    ],
    backfill: backfill.done ? null : { done_pct: backfill.max ? Math.min(100, Math.round((backfill.at / backfill.max) * 100)) : 0 },
    generated_at: now,
  };
}

/**
 * Stale-while-revalidate: a cached range is served at once and recomputed in
 * the background when older than a minute, so opening the page never waits
 * on the aggregation after its first run.
 */
export function usage(days: number) {
  const hit = cache.get(days);
  let data: Record<string, unknown>;
  if (!hit) {
    data = compute(days);
    if (backfill.done) cache.set(days, { at: nowMs(), data });
  } else {
    data = hit.data;
    if (nowMs() - hit.at > FRESH_MS && !refreshing.has(days)) {
      refreshing.add(days);
      setTimeout(() => {
        try {
          cache.set(days, { at: nowMs(), data: compute(days) });
        } finally {
          refreshing.delete(days);
        }
      }, 0);
    }
  }
  return { ...data, limits: limits() };
}

/** Warm the default range at boot so the first open is instant too. */
export function warmUsage() {
  setTimeout(() => {
    try {
      cache.set(30, { at: nowMs(), data: compute(30) });
    } catch (e) {
      console.log(`[usage] warm failed: ${(e as Error).message}`);
    }
  }, 5_000);
}
