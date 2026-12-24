// Usage (docs/USAGE.md): calls from every harness in one table, and the
// subscription windows' run-out projection.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

process.env.AIHOME_DATA_DIR = mkdtempSync(join(tmpdir(), "aih-usage-"));
const { db } = await import("./db");
const { project, recordAgentCalls, recordLimits, limits, usage, costOf } = await import("./usage");
const { upsertCall } = await import("./transcript");

const H = 3600_000;

test("a window climbing 10%/h with 50% left runs out in 5 h, before a reset 6 h away", () => {
  const now = Date.UTC(2026, 11, 21, 18);
  const reset = now + 6 * H;
  const hist = [0, 15, 30, 45, 60].map((m, i) => ({ account: "claude", win: "weekly_all", ts: now - H + m * 60_000, pct: 40 + i * 2.5, resets_at: reset, window_min: 10080, plan: "Max 5x", label: "Weekly" }));
  const p = project(hist, now);
  expect(p.pace).toBe("recent");
  expect(Math.round(p.pct_per_hour!)).toBe(10);
  expect(Math.abs(p.runs_out_at! - (now + 5 * H))).toBeLessThan(60_000);
  expect(p.pct_at_reset).toBeGreaterThan(100);
});

test("one snapshot: pace is the average since the window began; slow use lasts to the reset", () => {
  const now = Date.UTC(2026, 11, 21, 18);
  const p = project([{ account: "claude", win: "session", ts: now, pct: 20, resets_at: now + 4 * H, window_min: 300, plan: null, label: "5-hour session" }], now);
  expect(p.pace).toBe("window"); // 20% in the first hour of five
  expect(p.runs_out_at).toBeNull();
  expect(p.pct_at_reset).toBe(100);
});

test("a window whose reset has passed reads 0%", () => {
  const now = Date.UTC(2026, 11, 21, 18);
  const p = project([{ account: "codex", win: "codex:primary", ts: now - 10 * H, pct: 80, resets_at: now - H, window_min: 300, plan: null, label: "5-hour" }], now);
  expect(p.expired).toBe(true);
  expect(p.pct).toBe(0);
  expect(p.runs_out_at).toBeNull();
});

test("transcript calls and agent rows land in one table; blocks of a call keep the max", () => {
  const ts = Date.now() - H;
  db.prepare(`INSERT INTO sessions (id, machine, entrypoint, repos) VALUES ('s1', 'workstation', 'sdk-ts', '["infra"]')`).run();
  upsertCall.run("msg_1", "s1", ts, "claude-opus-5-5", 10, 0, 1000, 0); // streamed partial
  upsertCall.run("msg_1", "s1", ts, "claude-opus-5-5", 10, 500, 1000, 200);
  expect(recordAgentCalls("workstation", [{ key: "codex:t1:3", session_id: "codex:t1", ts, model: "gpt-6-luna", input: 1000, output: 100, cache_read: 9000, cache_write: 0, source: "codex", repo: "trader", entry: "Codex exec" }, { key: "bad" }])).toBe(1);
  const u = usage(7) as any;
  expect(u.totals.calls).toBe(2);
  expect(u.totals.output).toBe(600);
  expect(u.by_harness.map((r: any) => r.key).sort()).toEqual(["Claude Code", "Codex"]);
  expect(u.by_repo.map((r: any) => r.key).sort()).toEqual(["infra", "trader"]);
  expect(u.unpriced_models).toEqual([]);
  expect(costOf("gpt-6-luna", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.61, 5);
});

test("limits reports keep history per account and window and say why one failed", () => {
  recordLimits("workstation", [
    { id: "claude", label: "Claude", plan: "Max 5x", ok: true, windows: [{ win: "session", label: "5-hour session", pct: 47, resets_at: Date.now() + 2 * H, window_min: 300 }] },
    { id: "codex", label: "ChatGPT (Codex)", plan: "Plus", ok: false, error: "no answer", windows: [] },
  ]);
  const l = limits();
  const c = l.find((a) => a.id === "claude")!;
  expect(c.plan).toBe("Max 5x");
  expect(c.windows[0].pct).toBe(47);
  expect(l.find((a) => a.id === "codex")!.error).toBe("no answer");
});
