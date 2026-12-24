// agent/usage.mjs parsers: Claude's /api/oauth/usage, Codex's rateLimits, Codex rollouts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { claudeWindows, codexWindows, codexRolloutRows, repoOfCwd } from "./usage.mjs";

test("Claude limits[] become windows with their own labels", () => {
  const w = claudeWindows({
    five_hour: { utilization: 47 },
    limits: [
      { kind: "session", percent: 47, percent_precise: 46.3, resets_at: "2026-12-21T19:10:00+00:00" },
      { kind: "weekly_all", percent: 18, resets_at: "2026-12-25T06:00:00+00:00" },
      { kind: "weekly_scoped", percent: 0, resets_at: "2026-12-25T06:00:00+00:00", scope: { model: { display_name: "Fable" } }, scope_key: "fable" },
    ],
  });
  assert.deepEqual(w.map((x) => [x.win, x.label, x.pct, x.window_min]), [
    ["session", "5-hour session", 46.3, 300],
    ["weekly_all", "Weekly, all models", 18, 10080],
    ["weekly_scoped:fable", "Weekly, Fable", 0, 10080],
  ]);
  assert.equal(w[0].resets_at, Date.parse("2026-12-21T19:10:00Z"));
});

test("Claude without limits[] falls back to five_hour / seven_day", () => {
  const w = claudeWindows({ five_hour: { utilization: 10, resets_at: "2026-12-21T19:10:00Z" }, seven_day: { utilization: 5 } });
  assert.deepEqual(w.map((x) => x.win), ["session", "weekly_all"]);
});

test("Codex rate limits: windows from minutes, resets in ms", () => {
  const w = codexWindows({ rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 43, windowDurationMins: 43200, resetsAt: 1799478414 }, secondary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1799400000 } } } });
  assert.deepEqual(w.map((x) => [x.win, x.label, x.pct, x.resets_at]), [
    ["codex:primary", "30-day", 43, 1799478414000],
    ["codex:secondary", "5-hour", 5, 1799400000000],
  ]);
});

const ev = (o) => JSON.stringify(o);
const tc = (ordinal, total, inp, cached, out) => ev({ timestamp: "2026-12-21T18:28:15.601Z", ordinal, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: inp, cached_input_tokens: cached, output_tokens: out } } } });

test("Codex rollout: one row per call, repeats dropped, cached input split out", () => {
  const text = [
    ev({ type: "session_meta", payload: { id: "t1", cwd: `${homedir()}/projects/trader`, originator: "codex_exec" } }),
    ev({ type: "turn_context", payload: { model: "gpt-6-luna" } }),
    tc(5, 20075, 19978, 10880, 97),
    tc(6, 20075, 19978, 10880, 97), // repeat: same total
    tc(9, 41000, 20800, 20000, 125),
  ].join("\n");
  const rows = codexRolloutRows(text, "workstation");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { key: "codex:t1:5", session_id: "codex:t1", ts: Date.parse("2026-12-21T18:28:15.601Z"), model: "gpt-6-luna", input: 9098, output: 97, cache_read: 10880, cache_write: 0, source: "codex", machine: "workstation", repo: "trader", entry: "Codex exec" });
});

test("Codex sessions AI Home hosted are skipped (already archived)", () => {
  const text = [ev({ type: "session_meta", payload: { id: "t2", originator: "ai-home" } }), tc(1, 10, 10, 0, 1)].join("\n");
  assert.deepEqual(codexRolloutRows(text, "workstation"), []);
});

test("repo from a workspace cwd", () => {
  assert.equal(repoOfCwd(`${homedir()}/projects/.ws/ab12/ai-home/server`), "ai-home");
  assert.equal(repoOfCwd(`${homedir()}/projects/ai-home`), "ai-home");
  assert.equal(repoOfCwd("/tmp"), null);
});
