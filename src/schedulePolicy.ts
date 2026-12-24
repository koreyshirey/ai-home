// Schedule restrictions for Semaphore templates, per identity (#559): the TS
// twin of the deploys repo's schedule_policy.py (the design notes). The policy
// file (config schedules.path) is enforced by the deploy host; the hub reads
// it to pause the unattended queue and to show and edit it; the UI validates
// an edit with the same code before saving.
// Pure: no node or DOM APIs, so both server/ and src/ import it.

/** Who a rule may restrict: everyone but the owner. */
export const RESTRICTABLE = ["claude", "unattended", "push", "dkron"] as const;
/** The owner's identity in the policy (config schedules.ownerIdentity): never restricted. */
let OWNER = "owner";
let OWNER_LABEL = "You";
export function setOwnerIdentity(id: string, label: string): void {
  if (id) OWNER = id;
  if (label) OWNER_LABEL = label;
  IDENTITY_LABEL[OWNER] = OWNER_LABEL;
}
export const ownerIdentity = () => OWNER;
export const IDENTITIES = (): string[] => [OWNER, ...RESTRICTABLE];
export type Identity = string;
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];
export const DEFAULT_TZ = "UTC";

export interface Rule {
  id: string;
  why?: string;
  who: string[];
  templates: string[];
  days?: string[];
  from: string;
  to: string;
}
export interface Policy {
  timezone?: string;
  rules: Rule[];
}

export const IDENTITY_LABEL: Record<string, string> = {
  owner: "You",
  claude: "Claude sessions",
  unattended: "Unattended agents",
  push: "Pushes",
  dkron: "Dkron jobs",
};
export const IDENTITY_HELP: Record<string, string> = {
  claude: "an interactive session: semaphore_run, stack_deploy, docker_restart",
  unattended: "nobody watching: AI Home's task queue, other unattended agents",
  push: "a push to main deploying what it changed",
  dkron: "a scheduled Dkron job firing a template",
};

/** Lower-case, spaces and dashes as one dash: "setup git-hooks" == "setup-git-hooks". */
export function norm(name: string): string {
  return String(name).toLowerCase().replace(/-/g, " ").split(/\s+/).filter(Boolean).join("-");
}

/** Python fnmatch.fnmatchcase: * ? [seq] [!seq]; an unclosed [ is literal. */
export function fnmatch(name: string, pat: string): boolean {
  let re = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      let j = i + 1;
      if (pat[j] === "!") j++;
      if (pat[j] === "]") j++;
      while (j < pat.length && pat[j] !== "]") j++;
      if (j >= pat.length) re += "\\[";
      else {
        let stuff = pat.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (stuff.startsWith("!")) stuff = "^" + stuff.slice(1);
        else if (stuff.startsWith("^")) stuff = "\\" + stuff;
        re += `[${stuff}]`;
        i = j;
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^(?:${re})$`, "s").test(name);
}

export function minutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(hhmm ?? "").trim());
  if (!m) throw new Error(`bad time ${JSON.stringify(hhmm)}`);
  const h = Number(m[1]), mm = Number(m[2]);
  if (h < 0 || h > 24 || mm < 0 || mm >= 60 || (h === 24 && mm)) throw new Error(`bad time ${JSON.stringify(hhmm)}`);
  return h * 60 + mm;
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Problems with a policy, [] when it is usable (same messages as the Python). */
export function validate(policy: unknown): string[] {
  const errs: string[] = [];
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return ["policy must be a JSON object"];
  const p = policy as Record<string, unknown>;
  const tz = (p.timezone as string) ?? DEFAULT_TZ;
  if (typeof tz !== "string" || !validTz(tz)) errs.push(`unknown timezone ${JSON.stringify(p.timezone)}`);
  if (!Array.isArray(p.rules)) return [...errs, "rules must be a list"];
  const seen = new Set<string>();
  p.rules.forEach((r: unknown, i: number) => {
    const ro = r as Record<string, unknown>;
    const where = `rule ${i + 1}` + (ro && typeof ro === "object" && ro.id ? ` (${ro.id})` : "");
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      errs.push(`${where}: must be an object`);
      return;
    }
    const rid = ro.id;
    if (!rid || typeof rid !== "string") errs.push(`${where}: needs an id`);
    else if (seen.has(rid)) errs.push(`${where}: duplicate id`);
    seen.add(rid as string);
    const who = ro.who;
    if (!Array.isArray(who) || !who.length) errs.push(`${where}: who must be a non-empty list`);
    else
      for (const w of who) {
        if (w === OWNER) errs.push(`${where}: ${OWNER} is never restricted; remove it from who`);
        else if (!IDENTITIES().includes(w)) errs.push(`${where}: unknown identity ${JSON.stringify(w)} (one of ${RESTRICTABLE.join(", ")})`);
      }
    const tpl = ro.templates;
    if (!Array.isArray(tpl) || !tpl.length || !tpl.every((t) => typeof t === "string" && t.trim()))
      errs.push(`${where}: templates must be a non-empty list of names or globs`);
    // As the Python's r.get("days", DAYS): absent (or undefined in a draft, which
    // JSON drops) = every day, but an explicit null is an error.
    const days = ro.days === undefined ? [...DAYS] : ro.days;
    if (!Array.isArray(days) || !days.length || days.some((d) => !(DAYS as readonly string[]).includes(d)))
      errs.push(`${where}: days must be a non-empty list of ${DAYS.join(", ")}`);
    try {
      if (minutes(ro.from as string) === minutes(ro.to as string)) errs.push(`${where}: from and to are the same time`);
    } catch {
      errs.push(`${where}: from/to must be HH:MM`);
    }
  });
  return errs;
}

/** Wall-clock weekday (mon..sun), hour and minute of `at` in `tz`. */
export function localParts(at: Date, tz: string = DEFAULT_TZ): { day: Day; dayIndex: number; minute: number; label: string } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = get("weekday").toLowerCase().slice(0, 3) as Day;
  const h = Number(get("hour")) % 24;
  const m = Number(get("minute"));
  return { day: wd, dayIndex: DAYS.indexOf(wd), minute: h * 60 + m, label: `${get("weekday")} ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}` };
}

/** Is the clock inside the rule's window? An overnight window belongs to the day it starts. */
export function inWindow(rule: Rule, at: Date, tz: string = DEFAULT_TZ): boolean {
  const start = minutes(rule.from), end = minutes(rule.to);
  const days = rule.days?.length ? rule.days : [...DAYS];
  const { dayIndex, minute } = localParts(at, tz);
  const today = DAYS[dayIndex];
  const yesterday = DAYS[(dayIndex + 6) % 7];
  if (start < end) return days.includes(today) && start <= minute && minute < end;
  return (days.includes(today) && minute >= start) || (days.includes(yesterday) && minute < end);
}

/** The rules that stop `identity` running `target` at `at`. The owner: never any. */
export function blocking(policy: Policy, identity: string, target: string, at: Date = new Date()): Rule[] {
  if (identity === OWNER) return [];
  const tz = policy.timezone ?? DEFAULT_TZ;
  const t = norm(target);
  return (policy.rules ?? []).filter(
    (r) => r.who?.includes(identity) && (r.templates ?? []).some((p) => fnmatch(t, norm(p))) && inWindow(r, at, tz),
  );
}

/** Rules in force right now (any identity, any template). */
export function activeRules(policy: Policy, at: Date = new Date()): Rule[] {
  const tz = policy.timezone ?? DEFAULT_TZ;
  return (policy.rules ?? []).filter((r) => {
    try {
      return inWindow(r, at, tz);
    } catch {
      return false;
    }
  });
}

/** "21:00–08:00 (fri, sat)" */
export function windowLabel(rule: Rule): string {
  const d = rule.days;
  return `${rule.from}–${rule.to}` + (!d || !d.length || d.length === 7 ? "" : ` (${d.join(", ")})`);
}

/** The reason line the deploy host prints, so the hub and its preflight read alike. */
export function reason(rule: Rule, at: Date = new Date(), tz: string = DEFAULT_TZ): string {
  const why = rule.why ? `: ${rule.why}` : "";
  return `schedule ${rule.id}${why}. It is ${localParts(at, tz).label} (${tz}); ${windowLabel(rule)} only ${OWNER_LABEL} runs this, by hand`;
}
