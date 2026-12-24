// /api/schedules (the design notes, #559). Behind the login like the
// rest of /api: only the owner reads or saves the rules. A save is a request file
// for the deploy host's watcher, which validates the policy with its own
// evaluator, commits it and pushes it to the deploys repo's main (a lint there
// may take minutes), so the PUT answers at once with a request
// id and the page polls GET /save/:rid.
import { Hono } from "hono";
import { awaitResult, dropRequest, runnable, type RunnerResult } from "./deploys";
import { catalog } from "./deployActions";
import { activeSummary, invalidatePolicy, loadPolicy } from "./schedules";
import config from "./config";
import { IDENTITIES, RESTRICTABLE, validate, type Policy } from "../src/schedulePolicy";
import { nowMs } from "./db";

export const schedulesApi = new Hono();

const SAVE_WAIT_MS = 7 * 60_000;
interface Save { state: "pending" | "done"; at: number; result: RunnerResult | null }
const saves = new Map<string, Save>();

schedulesApi.get("/", async (c) => {
  const [loaded, cat, run] = await Promise.all([loadPolicy(), catalog().catch(() => null), runnable().catch(() => null)]);
  // What the deploy host actually judges: a service by its name (a push, stack_deploy,
  // a restart), anything else by its template name (semaphore_run, Run…,
  // Dkron). A service's own "deploy x" template is never the target.
  const names = new Set<string>();
  const services = new Set<string>();
  for (const t of cat?.templates ?? []) {
    // templates.yml marks some with service:, the rest are "deploy x" / "update x".
    const svc = t.service ?? (!t.runnable ? /^(?:deploy|update) (\S+)$/.exec(t.name)?.[1] : undefined);
    if (svc) services.add(svc);
    else names.add(t.name);
  }
  for (const r of run?.list ?? []) names.add(r.name);
  return c.json({
    policy: loaded.policy,
    base: loaded.base,
    error: loaded.error,
    identities: IDENTITIES(),
    restrictable: RESTRICTABLE,
    activeNow: activeSummary(loaded.policy),
    templates: [...names].sort((a, b) => a.localeCompare(b)),
    services: [...services].sort((a, b) => a.localeCompare(b)),
  });
});

schedulesApi.put("/", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { policy?: Policy; base?: string; note?: string };
  // ok:false answers 200 with the reason, like /api/deploys/run.
  if (!b.policy || typeof b.base !== "string") return c.json({ ok: false, message: "policy and base required" });
  const errs = validate(b.policy);
  if (errs.length) return c.json({ ok: false, refused: true, message: errs.join("\n") });
  if (!/^([0-9a-f]{40}|new)$/.test(b.base)) return c.json({ ok: false, message: `the rules can't be saved from here (base ${b.base})` });
  const note = String(b.note ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const id = dropRequest({ kind: "schedules", base: b.base, policy: b.policy, note });
  const save: Save = { state: "pending", at: nowMs(), result: null };
  saves.set(id, save);
  void awaitResult(id, SAVE_WAIT_MS).then((r) => {
    save.state = "done";
    save.result = r ?? { ok: false, message: `${config.deploys.runnerName} did not answer in 7 min (is its request watcher running? docs/PLUGINS.md)` };
    if (r?.ok) invalidatePolicy();
  });
  // Old entries: an hour is plenty for a page to collect them.
  for (const [k, v] of saves) if (nowMs() - v.at > 3_600_000) saves.delete(k);
  console.log(`[schedules] save requested ${id.slice(0, 8)}: ${note || "(no note)"}`);
  return c.json({ ok: true, request: id, pending: true });
});

schedulesApi.get("/save/:rid", (c) => {
  const s = saves.get(c.req.param("rid"));
  if (!s) return c.json({ error: "not found" }, 404);
  return c.json(s);
});
