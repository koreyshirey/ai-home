// Schedule rules (#559), optional (config schedules.path): a policy file at
// the deploys repo's main, read from its bare repo under /git (read-only).
// The deploy host enforces them; the hub reads them to pause the unattended
// queue, to show the Resolve banner, and to edit them on the Schedules page.
// An edit is a request file for the deploy host's watcher, which validates,
// commits and pushes it (the design notes).
import { readFileSync } from "node:fs";
import config from "./config";
import { activeRules, blocking, validate, windowLabel, type Policy, type Rule } from "../src/schedulePolicy";

// Not db's nowMs, and ./git is imported lazily in loadPolicy(): both pull in
// the database, and the queue-hold tests run without one.
const nowMs = () => Date.now();

const TTL = 30_000;

export interface Loaded { policy: Policy | null; base: string; error: string | null; at: number }
let cache: Loaded = { policy: null, base: "new", error: null, at: 0 };
let injected: Policy | null = null;

/** Tests and the fake-agent runs: judge against this policy instead of main's (null = back to main). */
export function setPolicyForTest(p: Policy | null) {
  injected = p;
  cache.at = 0;
}

/** Force the next read to go to git (after a save landed). */
export function invalidatePolicy() {
  cache.at = 0;
}

export async function loadPolicy(): Promise<Loaded> {
  const PATH = config.schedules.path;
  if (injected) return { policy: injected, base: "test", error: null, at: nowMs() };
  if (nowMs() - cache.at < TTL) return cache;
  // Local runs (scripts/local-test.sh, the fake agent): a file instead of main.
  const file = process.env.AIHOME_SCHEDULES_FILE;
  if (file) {
    try {
      const policy = JSON.parse(readFileSync(file, "utf8")) as Policy;
      const errs = validate(policy);
      cache = errs.length ? { policy: null, base: "new", error: errs.join("; "), at: nowMs() } : { policy, base: "new", error: null, at: nowMs() };
    } catch (e) {
      cache = { policy: null, base: "new", error: `cannot read ${file}: ${(e as Error).message}`, at: nowMs() };
    }
    return cache;
  }
  const { git, repoDir } = await import("./git");
  const dir = PATH && config.deploys.repo ? repoDir(config.deploys.repo) : null;
  if (!dir) {
    cache = { policy: null, base: "new", error: PATH ? `${config.deploys.repo} repo not mounted under ${config.gitDir}` : "schedules are not configured", at: nowMs() };
    return cache;
  }
  try {
    const base = (await git(dir, ["rev-parse", "--verify", "-q", `main:${PATH}`]).catch(() => "")).trim() || "new";
    if (base === "new") {
      cache = { policy: null, base, error: `${PATH} is not on ${config.deploys.repo} main`, at: nowMs() };
      return cache;
    }
    const policy = JSON.parse(await git(dir, ["show", `main:${PATH}`])) as Policy;
    const errs = validate(policy);
    cache = errs.length ? { policy: null, base, error: `${PATH} at main is invalid: ${errs.join("; ")}`, at: nowMs() } : { policy, base, error: null, at: nowMs() };
  } catch (e) {
    cache = { policy: null, base: cache.base, error: `cannot read ${PATH}: ${(e as Error).message.split("\n")[0]}`, at: nowMs() };
  }
  return cache;
}

/**
 * Should the unattended queue pause now? Any rule for "unattended" covering
 * every template ("*") that is in force. Unreadable policy = pause (fail closed).
 */
export async function unattendedHold(at = new Date()): Promise<string | null> {
  const { policy, error } = await loadPolicy();
  if (!policy) return `schedule policy unreadable, nothing new starts: ${error}`;
  const r = blocking(policy, "unattended", "*", at).find((x) => x.templates.includes("*"));
  return r ? `schedule ${r.id}${r.why ? ` (${r.why})` : ""}: ${windowLabel(r)} (${cache.policy?.timezone ?? "UTC"}), nothing new starts` : null;
}

export function activeSummary(policy: Policy | null, at = new Date()): { id: string; who: string[]; templates: string[]; window: string; why?: string }[] {
  if (!policy) return [];
  return activeRules(policy, at).map((r: Rule) => ({ id: r.id, who: r.who, templates: r.templates, window: windowLabel(r), why: r.why }));
}
