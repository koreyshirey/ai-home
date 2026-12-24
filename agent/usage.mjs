// Usage collectors (docs/USAGE.md): what each harness on this machine has
// spent, and how much of each subscription is left.
//
// Two kinds of report go up to the hub:
//   { t: "usage.limits", accounts: [{ id, label, plan, ok, error?, windows: [{ win, label, pct, resets_at, window_min }] }] }
//   { t: "usage.calls",  rows: [{ key, session_id, ts, model, input, output, cache_read, cache_write, source, repo, entry }] }
//
// Claude Code sessions need no call rows: their transcripts are archived and
// the hub reads usage from them. A harness whose runs are not archived here
// (Codex exec, the trading desk's runs) ships its calls as rows.
//
// Adding a harness = one entry in COLLECTORS: limits() and/or calls(since).
//
// Tokens: Claude's OAuth access token is read from the credentials file and
// sent only to api.anthropic.com, the same call Claude Code's /usage makes;
// it never goes to the hub. Codex is asked through its own app-server.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import os from "node:os";
import { codexBin } from "./providers/codex.mjs";

const HOME = os.homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude");
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, ".codex");
const PROJECTS_CWD = (process.env.AIHOME_SESSION_CWD || join(HOME, "projects")).replace(/^~(?=\/|$)/, HOME).replace(/\/$/, "");
const EXTRA = (process.env.AIHOME_EXTRA_REPOS || "")
  .split(",")
  .map((x) => x.trim().split("="))
  .filter(([n, p]) => n && p)
  .map(([n, p]) => [n, p.startsWith("/") ? p : join(HOME, p.replace(/^~\//, ""))]);

export function repoOfCwd(cwd) {
  if (!cwd) return null;
  const c = String(cwd);
  // Under the session folder (or one of its workspaces, <cwd>/.ws/<id>/<repo>): the first segment.
  const rel = c.startsWith(PROJECTS_CWD + "/") ? c.slice(PROJECTS_CWD.length + 1) : null;
  if (rel) {
    const parts = rel.split("/");
    const name = parts[0] === ".ws" ? parts[2] : parts[0];
    if (name && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) return name;
  }
  for (const [name, dir] of EXTRA) if (c === dir || c.startsWith(dir + "/")) return name;
  return null;
}

// ── Claude (Pro / Max subscription) ───────────────────────────────────────
const CLAUDE_WINDOWS = { session: 300, weekly_all: 10080, weekly_scoped: 10080 };

function claudePlan(o) {
  const tier = String(o.rateLimitTier || "");
  const x = tier.match(/max_(\d+)x/);
  const sub = String(o.subscriptionType || "");
  if (sub === "max") return x ? `Max ${x[1]}x` : "Max";
  return sub ? sub[0].toUpperCase() + sub.slice(1) : null;
}

/** Parse /api/oauth/usage. Exported for the test. */
export function claudeWindows(u) {
  const out = [];
  if (Array.isArray(u?.limits) && u.limits.length) {
    for (const l of u.limits) {
      const scope = l.scope_key || l.scope?.model?.display_name || null;
      const win = scope ? `${l.kind}:${String(scope).toLowerCase()}` : String(l.kind);
      const label = l.kind === "session" ? "5-hour session" : l.kind === "weekly_all" ? "Weekly, all models" : l.kind === "weekly_scoped" ? `Weekly, ${l.scope?.model?.display_name || scope}` : String(l.kind);
      out.push({ win, label, pct: Number(l.percent_precise ?? l.percent ?? 0), resets_at: l.resets_at ? Date.parse(l.resets_at) : null, window_min: CLAUDE_WINDOWS[l.kind] ?? null });
    }
    return out;
  }
  const add = (k, win, label, min) => {
    const w = u?.[k];
    if (w && w.utilization != null) out.push({ win, label, pct: Number(w.utilization_precise ?? w.utilization), resets_at: w.resets_at ? Date.parse(w.resets_at) : null, window_min: min });
  };
  add("five_hour", "session", "5-hour session", 300);
  add("seven_day", "weekly_all", "Weekly, all models", 10080);
  add("seven_day_opus", "weekly_scoped:opus", "Weekly, Opus", 10080);
  add("seven_day_sonnet", "weekly_scoped:sonnet", "Weekly, Sonnet", 10080);
  return out;
}

async function claudeLimits() {
  const base = { id: "claude", label: "Claude", plan: null, windows: [] };
  let o;
  try {
    o = JSON.parse(readFileSync(join(CLAUDE_DIR, ".credentials.json"), "utf8")).claudeAiOauth;
  } catch {
    return null; // not logged in with a subscription on this machine
  }
  if (!o?.accessToken) return null;
  base.plan = claudePlan(o);
  // Claude Code refreshes the token while it runs; a hosted session runs most
  // of the day, so an expired one is reported, not refreshed here.
  if (o.expiresAt && o.expiresAt < Date.now()) return { ...base, ok: false, error: "login token expired; it refreshes when a Claude session next runs" };
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${o.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "ai-home-agent" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { ...base, ok: false, error: `usage endpoint answered ${r.status}` };
    return { ...base, ok: true, windows: claudeWindows(await r.json()) };
  } catch (e) {
    return { ...base, ok: false, error: e.message };
  }
}

// ── Codex (ChatGPT plan) ──────────────────────────────────────────────────
function windowLabel(min) {
  if (!min) return "window";
  if (min === 300) return "5-hour";
  if (min === 10080) return "Weekly";
  if (min % 1440 === 0) return `${min / 1440}-day`;
  if (min % 60 === 0) return `${min / 60}-hour`;
  return `${min}-minute`;
}

/** Parse account/rateLimits/read. Exported for the test. */
export function codexWindows(res) {
  const out = [];
  const byId = res?.rateLimitsByLimitId && Object.keys(res.rateLimitsByLimitId).length ? res.rateLimitsByLimitId : res?.rateLimits ? { [res.rateLimits.limitId || "codex"]: res.rateLimits } : {};
  for (const [id, rl] of Object.entries(byId)) {
    for (const slot of ["primary", "secondary"]) {
      const w = rl?.[slot];
      if (!w) continue;
      const min = Number(w.windowDurationMins ?? 0) || null;
      const name = rl.limitName || (id === "codex" ? "" : id);
      out.push({
        win: `${id}:${slot}`,
        label: `${windowLabel(min)}${name ? `, ${name}` : ""}`,
        pct: Number(w.usedPercent ?? 0),
        resets_at: w.resetsAt ? Number(w.resetsAt) * 1000 : null,
        window_min: min,
      });
    }
  }
  return out;
}

function codexRpc(methods, timeoutMs = 25_000) {
  const bin = codexBin();
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.OPENAI_API_KEY; // the ChatGPT login's limits, not an API key's
    const child = spawn(bin, ["app-server"], { cwd: HOME, env, stdio: ["pipe", "pipe", "ignore"] });
    const results = {};
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {}
      resolve(results);
    };
    const timer = setTimeout(finish, timeoutMs);
    const send = (obj) => child.stdin.writable && child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
    child.on("error", finish);
    child.on("exit", finish);
    createInterface({ input: child.stdout }).on("line", (line) => {
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id === 1 && !m.method) {
        send({ method: "initialized" });
        methods.forEach((method, i) => send({ id: i + 2, method, params: {} }));
      } else if (typeof m.id === "number" && m.id >= 2 && !m.method) {
        results[methods[m.id - 2]] = m.error ? { error: m.error.message || "error" } : m.result;
        if (Object.keys(results).length === methods.length) finish();
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "ai-home-usage", version: "1" }, capabilities: { experimentalApi: false } } });
  });
}

async function codexLimits() {
  if (!existsSync(join(CODEX_HOME, "auth.json"))) return null;
  const r = await codexRpc(["account/rateLimits/read", "account/read"]);
  if (!r) return null;
  const rl = r["account/rateLimits/read"];
  const acct = r["account/read"]?.account;
  const planRaw = rl?.rateLimits?.planType || acct?.planType || null;
  const plan = planRaw ? planRaw[0].toUpperCase() + planRaw.slice(1) : null;
  const base = { id: "codex", label: "ChatGPT (Codex)", plan, windows: [] };
  if (!rl || rl.error) return { ...base, ok: false, error: rl?.error || "no answer from codex app-server" };
  return { ...base, ok: true, windows: codexWindows(rl) };
}

/**
 * Per-call rows from Codex rollouts (~/.codex/sessions/YYYY/MM/DD/*.jsonl)
 * changed since `since`. Sessions AI Home hosted (originator "ai-home") are
 * skipped: the provider already wrote them into an archived transcript.
 * Exported for the test.
 */
export function codexRolloutRows(text, machine) {
  const rows = [];
  let meta = null;
  let model = null;
  let lastTotal = null;
  let n = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const p = d.payload || {};
    if (d.type === "session_meta") {
      meta = p;
      if (p.originator === "ai-home") return [];
      continue;
    }
    if (d.type === "turn_context" && p.model) model = p.model;
    if (d.type !== "event_msg" || p.type !== "token_count" || !p.info?.last_token_usage) continue;
    // token_count repeats after non-model events; a call is a change in the total.
    const total = p.info.total_token_usage?.total_tokens ?? null;
    if (total != null && total === lastTotal) continue;
    lastTotal = total;
    const u = p.info.last_token_usage;
    const cached = Number(u.cached_input_tokens ?? 0);
    const sid = meta?.id || meta?.session_id || "unknown";
    rows.push({
      key: `codex:${sid}:${d.ordinal ?? n}`,
      session_id: `codex:${sid}`,
      ts: Date.parse(d.timestamp) || null,
      model: model || null,
      input: Math.max(0, Number(u.input_tokens ?? 0) - cached),
      output: Number(u.output_tokens ?? 0),
      cache_read: cached,
      cache_write: Number(u.cache_write_input_tokens ?? 0),
      source: "codex",
      machine,
      repo: repoOfCwd(meta?.cwd),
      entry: meta?.originator === "codex_exec" ? "Codex exec" : `Codex ${meta?.originator || "CLI"}`,
    });
    n++;
  }
  return rows;
}

function rolloutFiles(dir, since, out = []) {
  let ents = [];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) rolloutFiles(p, since, out);
    else if (e.name.endsWith(".jsonl")) {
      try {
        if (statSync(p).mtimeMs > since) out.push(p);
      } catch {}
    }
  }
  return out;
}

function codexCalls(since, machine) {
  const rows = [];
  for (const f of rolloutFiles(join(CODEX_HOME, "sessions"), since)) {
    try {
      rows.push(...codexRolloutRows(readFileSync(f, "utf8"), machine));
    } catch {}
  }
  return rows;
}

const COLLECTORS = [
  { id: "claude", limits: claudeLimits },
  { id: "codex", limits: codexLimits, calls: codexCalls },
];

const LIMITS_MS = 5 * 60_000;
const CALLS_MS = 2 * 60_000;
const REFRESH_MIN_MS = 60_000;

export function createUsage({ send, log, machine }) {
  let callsSince = 0; // first scan after start sends everything; the hub upserts
  let lastLimits = 0;
  let busy = false;

  async function reportLimits() {
    if (busy) return;
    busy = true;
    lastLimits = Date.now();
    try {
      const accounts = (await Promise.all(COLLECTORS.filter((c) => c.limits).map((c) => c.limits().catch((e) => ({ id: c.id, label: c.id, ok: false, error: e.message, windows: [] }))))).filter(Boolean);
      if (accounts.length) send({ t: "usage.limits", accounts, at: Date.now() });
    } catch (e) {
      log(`usage limits: ${e.message}`);
    } finally {
      busy = false;
    }
  }

  function reportCalls() {
    const started = Date.now();
    for (const c of COLLECTORS) {
      if (!c.calls) continue;
      try {
        const rows = c.calls(callsSince, machine);
        for (let i = 0; i < rows.length; i += 500) send({ t: "usage.calls", rows: rows.slice(i, i + 500) });
      } catch (e) {
        log(`usage calls (${c.id}): ${e.message}`);
      }
    }
    // A file still being written is rescanned next time (mtime moves on).
    callsSince = started - 5_000;
  }

  return {
    /** On every (re)connect: send everything fresh. */
    onConnect() {
      callsSince = 0;
      reportCalls();
      reportLimits();
    },
    /** Hub asked (the page was opened): limits now, at most once a minute. */
    refresh() {
      if (Date.now() - lastLimits >= REFRESH_MIN_MS) reportLimits();
    },
    start(isConnected) {
      setInterval(() => isConnected() && reportLimits(), LIMITS_MS);
      setInterval(() => isConnected() && reportCalls(), CALLS_MS);
    },
  };
}
