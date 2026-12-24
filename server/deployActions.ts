// What AI Home does with deploys beyond showing them (the design notes, slice 2):
// the template catalog behind chat cards, a template's history, the outcome of
// a run posted back to the session that asked for it, a push when a deploy
// fails, and "Fix it" (hand a failed run to a session).
import { db, nowMs } from "./db";
import config from "./config";
import { git, repoDir } from "./git";
import { getRun, onRunsStored, semaphoreEnabled, taskOutput, type RunOut } from "./deploys";
import { sendToSession, startNewSession } from "./api";
import { sendToAll } from "./push";
import { onScreenDevice, pushTargets, presenceLine } from "./presence";
import { hostedByMachine } from "./hosted";
import { defaultMachine, listMachines } from "./agents";
import { ownerName } from "./auth";

const sem = config.semaphore;

async function semGet<T>(path: string): Promise<T> {
  const res = await fetch(`${sem.url}/api/project/${sem.project}${path}`, { headers: { Authorization: `Bearer ${sem.token}` }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`semaphore ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}
const ts = (s: unknown) => (typeof s === "string" && s && !s.startsWith("0001") ? Date.parse(s) : null);

/**
 * The playbook reads check_only (not merely mentions it in a comment): a
 * "preview" of one that ignores the variable would apply for real. Same test
 * as the deploy host's request watcher.
 */
export function honoursCheckOnly(yml: string): boolean {
  const code = yml.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
  return /\bcheck_only\b/.test(code);
}

// ── catalog ───────────────────────────────────────────────────────────────
export interface TemplateInfo {
  id: number | null;
  name: string;
  playbook: string;
  service: string | null;
  runnable: boolean;  // in runnable.txt: AI Home may queue it
  approval: boolean;  // runnable.txt "approval:" (the MCP's ask list)
  preview: boolean;   // the playbook honours check_only
  last: { task: number; status: string; at: number | null } | null;
}

let catalogCache: { at: number; list: TemplateInfo[]; error: string | null } = { at: 0, list: [], error: null };
const previewCache = new Map<string, boolean>();

/** Every template in the templates file at the deploys repo's main, with what AI Home may do with it. */
export async function catalog(): Promise<{ templates: TemplateInfo[]; error: string | null; semaphoreUrl: string; project: number }> {
  const out = (c: typeof catalogCache) => ({ templates: c.list, error: c.error, semaphoreUrl: sem.publicUrl, project: sem.project });
  if (nowMs() - catalogCache.at < 60_000 && catalogCache.list.length) return out(catalogCache);
  const dir = config.deploys.repo ? repoDir(config.deploys.repo) : null;
  if (!dir) return { templates: [], error: config.deploys.repo ? `${config.deploys.repo} repo not mounted` : "deploys are not configured", semaphoreUrl: sem.publicUrl, project: sem.project };
  try {
    const [yml, txt, head] = await Promise.all([
      git(dir, ["show", `main:${config.deploys.templatesPath}`]),
      git(dir, ["show", `main:${config.deploys.runnablePath}`]).catch(() => ""),
      git(dir, ["rev-parse", "main"]),
    ]);
    const run = new Set<string>();
    const ask = new Set<string>();
    for (const raw of txt.split("\n")) {
      const l = raw.split("#", 1)[0].trim();
      if (l.startsWith("approval:")) ask.add(l.slice(9).trim());
      else if (l) run.add(l);
    }
    // Semaphore's own view: ids it assigned and each template's last task.
    const sems = semaphoreEnabled() ? await semGet<Record<string, unknown>[]>("/templates").catch(() => [] as Record<string, unknown>[]) : [];
    const byName = new Map(sems.map((t) => [String(t.name), t]));
    const list: TemplateInfo[] = [];
    for (const raw of yml.split("\n")) {
      const line = raw.split("#", 1)[0].trim();
      if (!line.startsWith("- {")) continue;
      const body = line.slice(1).trim().replace(/^\{|\}$/g, "").replace(/args: \[.*?\]/, "");
      const f: Record<string, string> = {};
      for (const part of body.split(",")) {
        const i = part.indexOf(":");
        if (i > 0) f[part.slice(0, i).trim()] = part.slice(i + 1).trim().replace(/^['"]|['"]$/g, "");
      }
      if (!f.name) continue;
      const s = byName.get(f.name);
      const playbook = f.playbook || "playbooks/deploy-stack.yml";
      const key = `${head.trim()}:${playbook}`;
      if (!previewCache.has(key)) previewCache.set(key, honoursCheckOnly(await git(dir, ["show", `main:${playbook}`]).catch(() => "")));
      const lt = s?.last_task as Record<string, unknown> | undefined;
      list.push({
        id: f.id ? Number(f.id) : s ? Number(s.id) : null,
        name: f.name,
        playbook,
        service: f.service || null,
        runnable: run.has(f.name) || ask.has(f.name),
        approval: ask.has(f.name),
        preview: (run.has(f.name) || ask.has(f.name)) && !!previewCache.get(key),
        last: lt ? { task: Number(lt.id), status: String(lt.status), at: ts(lt.end) ?? ts(lt.start) ?? ts(lt.created) } : null,
      });
    }
    catalogCache = { at: nowMs(), list, error: null };
  } catch (e) {
    catalogCache = { ...catalogCache, at: nowMs(), error: (e as Error).message.split("\n")[0] };
  }
  return out(catalogCache);
}

// ── one template ──────────────────────────────────────────────────────────
export async function templateDetail(idOrName: string) {
  const { templates } = await catalog();
  const t = templates.find((x) => String(x.id) === idOrName || x.name === idOrName);
  if (!t) return null;
  let runs: { id: number; status: string; startedAt: number | null; endedAt: number | null; user: string | null; run: string | null }[] = [];
  let error: string | null = null;
  if (semaphoreEnabled() && t.id) {
    try {
      const raw = await semGet<Record<string, unknown>[]>("/tasks?limit=300");
      runs = raw
        .filter((x) => Number(x.template_id) === t.id)
        .slice(0, 30)
        .map((x) => ({
          id: Number(x.id), status: String(x.status), startedAt: ts(x.start), endedAt: ts(x.end), user: (x.user_name as string) || null,
          run: (db.prepare(`SELECT run_id FROM deploy_tasks WHERE id = ?`).get(Number(x.id)) as { run_id: string } | null)?.run_id ?? null,
        }));
    } catch (e) {
      error = (e as Error).message;
    }
  }
  const done = runs.filter((r) => r.endedAt && r.startedAt);
  const ok = done.filter((r) => r.status === "success").length;
  const durs = done.map((r) => r.endedAt! - r.startedAt!).sort((a, b) => a - b);
  return {
    template: t,
    runs,
    stats: { runs: done.length, success: done.length ? ok / done.length : null, medianMs: durs.length ? durs[Math.floor(durs.length / 2)] : null },
    warnings: warningsFor(t),
    semaphoreUrl: sem.publicUrl,
    project: sem.project,
    error,
  };
}

/** What the person should know before tapping Run on this template. */
export function warningsFor(t: TemplateInfo): string[] {
  const w: string[] = [];
  // AI Home runs what is on main; work a session has not pushed is not in it.
  for (const m of listMachines()) {
    const g = (m.git as Record<string, { ahead: number; dirty: number; files: string[] }> | null)?.[config.deploys.repo];
    if (!g) continue;
    if (g.files?.some((f) => f.endsWith(t.playbook) || f.includes(t.playbook))) w.push(`${m.id}: ${t.playbook} has uncommitted changes there; this runs main without them`);
    else if (g.ahead > 0) w.push(`${m.id}: ${config.deploys.repo} has ${g.ahead} unpushed commit${g.ahead > 1 ? "s" : ""}; this runs main without them`);
  }
  if (config.deploys.agentTemplate && t.name === config.deploys.agentTemplate) {
    const n = hostedByMachine(config.deploys.agentMachine).length;
    w.push(`restarts the ${config.deploys.agentMachine || "machine"} agent: ${n ? `${n} hosted session${n > 1 ? "s" : ""} will be cut off mid-turn` : "no session is hosted right now"}`);
  }
  if (t.approval) w.push("on the approval list (the MCP always asks you first); running it here is your approval");
  return w;
}

// ── a run ended: tell whoever asked, push if it failed ─────────────────────
function label(r: RunOut) {
  return r.services.length ? r.services.join(", ") : r.service ?? r.repo ?? r.id;
}

async function tailOf(r: RunOut, lines = 40): Promise<string> {
  const t = [...r.tasks].reverse().find((x) => x.status !== "success") ?? r.tasks[r.tasks.length - 1];
  if (!t) return "";
  const out = await taskOutput(t.id);
  return out.lines.slice(-lines).map((l) => l.text).join("\n");
}

async function reportToSession(runId: string) {
  const reqs = db.prepare(`SELECT id, session_id, template, preview FROM deploy_requests WHERE run_id = ? AND reported = 0 AND session_id IS NOT NULL`).all(runId) as { id: string; session_id: string; template: string; preview: number }[];
  if (!reqs.length) return;
  const r = getRun(runId);
  if (!r || !["succeeded", "failed"].includes(r.state)) return;
  for (const q of reqs) db.prepare(`UPDATE deploy_requests SET reported = 1 WHERE id = ?`).run(q.id);
  const took = r.startedAt && r.endedAt ? ` in ${Math.round((r.endedAt - r.startedAt) / 1000)} s` : "";
  const tasks = r.tasks.map((t) => `task ${t.id} (${t.name}) -> ${t.status}`).join("; ");
  const tail = r.state === "failed" ? await tailOf(r) : await tailOf(r, 12);
  for (const q of reqs) {
    const text = [
      `[AI Home] ${ownerName()} ran \`${q.template}\`${q.preview ? " as a preview (check_only)" : ""} from this session: ${r.state === "succeeded" ? "succeeded" : "FAILED"}${took}. ${tasks}.`,
      tail ? `Last lines of the Semaphore log:\n\`\`\`\n${tail}\n\`\`\`` : "",
      r.state === "failed" ? "Find the cause and propose the fix." : "Carry on from here.",
    ].filter(Boolean).join("\n\n");
    const res = await sendToSession(q.session_id, text);
    console.log(`[deploys] reported ${runId} to ${q.session_id.slice(0, 8)}: ${"error" in res ? res.error : "sent"}`);
  }
}

function pushFailure(r: RunOut) {
  const shown = onScreenDevice();
  const body = `${r.kind === "push" ? `push ${r.sha}${r.repo && r.repo !== config.deploys.repo ? ` (${r.repo})` : ""}` : `run by ${r.by ?? "?"}`}${r.notes.length ? ` · ${r.notes[r.notes.length - 1].slice(0, 120)}` : ""}`;
  if (shown) {
    console.log(`[push] deploy failed ${r.id}: held, AI Home on screen on ${shown}; ${presenceLine()}`);
    return;
  }
  const only = pushTargets();
  sendToAll({ title: `Deploy failed: ${label(r)}`, body, tag: `deploy:${r.id}`, url: `/deploys/${encodeURIComponent(r.id)}`, kind: "error" }, { only })
    .then((n) => console.log(`[push] deploy failed ${r.id}: sent to ${n} device(s)`))
    .catch(() => {});
}

export function startDeployActions() {
  onRunsStored((changes) => {
    for (const c of changes) {
      if (c.to !== "succeeded" && c.to !== "failed") continue;
      const r = getRun(c.id);
      if (!r) continue;
      // Previews never write anything: a failed check is the session's business, not a page.
      if (c.to === "failed" && !r.notes.some((n) => n.startsWith("preview"))) pushFailure(r);
      void reportToSession(c.id).catch((e) => console.error("[deploys] report:", (e as Error).message));
    }
  });
}

// ── Fix it ────────────────────────────────────────────────────────────────
async function brief(r: RunOut): Promise<string> {
  const tail = await tailOf(r, 80);
  const what = r.kind === "push" ? `the deploy of push ${r.sha} (${r.repo}) — services ${r.services.join(", ")}` : `the run of \`${r.service}\` (by ${r.by})`;
  const commits = r.commits.slice(0, 10).map((c) => `- ${c.short} ${c.subject ?? ""}`).join("\n");
  return [
    `A deploy failed: ${what}. Run \`${r.id}\` in AI Home (/deploys).`,
    r.tasks.length ? `Semaphore tasks: ${r.tasks.map((t) => `${t.id} ${t.name} -> ${t.status}`).join("; ")}.` : "",
    r.notes.length ? `Dispatcher notes:\n${r.notes.map((n) => `- ${n}`).join("\n")}` : "",
    commits ? `Commits in the push:\n${commits}` : "",
    tail ? `Last lines of the failing task's log:\n\`\`\`\n${tail}\n\`\`\`` : "",
    config.deploys.fixBrief,
  ].filter(Boolean).join("\n\n");
}

export async function fixRun(runId: string, opts: { sessionId?: string; machine?: string }): Promise<{ ok: true; session: string } | { error: string; status: number }> {
  const r = getRun(runId);
  if (!r) return { error: "run not found", status: 404 };
  const text = await brief(r);
  if (opts.sessionId) {
    const res = await sendToSession(opts.sessionId, text);
    return "error" in res ? { error: res.error, status: res.status } : { ok: true, session: opts.sessionId };
  }
  const res = startNewSession({ machine: opts.machine || defaultMachine(), text, name: `Fix deploy: ${label(r)}`.slice(0, 80), mode: "auto", workspace: { title: `fix deploy ${label(r)}` } });
  return "error" in res ? { error: res.error, status: res.status } : { ok: true, session: res.id };
}
