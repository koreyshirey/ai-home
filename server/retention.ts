// Retention (the design notes, decisions 3 and 4): a year after a
// session's lineage last moved, its transcript body goes and a one-paragraph
// summary stays. The index row (title, machine, dates, token totals, repos,
// commit links, artifact list) is kept forever; artifact contents are dropped.
// Nothing is pruned without a summary, so an offline summarizer only delays.
import { existsSync, rmSync } from "node:fs";
import config from "./config";
import { db, nowMs, currentApp } from "./db";
import { forEachStore } from "./apps";
import { diskPath } from "./ingest";
import { summarizer, summarizeViaAgent } from "./summarize";

const DAY = 86_400_000;
const BATCH = 10;

interface Row {
  id: string;
  machine: string;
  name: string | null;
  ai_title: string | null;
  first_prompt: string | null;
  last_at: number | null;
  forked_from: string | null;
  continued_from: string | null;
  repos: string;
  effort: string | null;
}

/** Lineage groups (fork / continue edges, both directions) → latest activity per session. */
function lineageLastAt(rows: Row[]): Map<string, number> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const r of rows) {
    parent.set(r.id, parent.get(r.id) ?? r.id);
    if (r.forked_from) union(r.id, r.forked_from);
    if (r.continued_from) union(r.id, r.continued_from);
  }
  const groupLast = new Map<string, number>();
  for (const r of rows) {
    const g = find(r.id);
    groupLast.set(g, Math.max(groupLast.get(g) ?? 0, r.last_at ?? 0));
  }
  const out = new Map<string, number>();
  for (const r of rows) out.set(r.id, groupLast.get(find(r.id)) ?? r.last_at ?? 0);
  return out;
}

/** Text the summarizer reads: prompts and replies, head and tail, ≤ 60k chars. */
export function transcriptText(id: string): string {
  const rows = db
    .prepare(`SELECT role, kind, text, tool_name, tool_summary FROM messages WHERE session_id = ? AND is_sidechain = 0 AND role IN ('user','assistant') AND kind IN ('text','tool_use') ORDER BY id`)
    .all(id) as { role: string; kind: string; text: string | null; tool_name: string | null; tool_summary: string | null }[];
  const lines: string[] = [];
  for (const r of rows) {
    if (r.kind === "tool_use") lines.push(`[tool ${r.tool_name ?? ""}: ${(r.tool_summary ?? "").slice(0, 160)}]`);
    else if (r.text) lines.push(`${r.role === "user" ? "User" : "Assistant"}: ${r.text.slice(0, 2000)}`);
  }
  const all = lines.join("\n\n");
  if (all.length <= 60_000) return all;
  return all.slice(0, 40_000) + "\n\n[… middle of the session omitted …]\n\n" + all.slice(-20_000);
}

function fmtDate(ms: number) {
  return new Date(ms).toLocaleDateString("en-US", { timeZone: config.timeZone, year: "numeric", month: "short", day: "numeric" });
}

const insertSummary = db.prepare(`
  INSERT INTO messages (session_id, file_id, line_no, uuid, block_idx, ts, role, kind, text, is_sidechain)
  VALUES (?, 0, 0, ?, 0, ?, 'assistant', 'text', ?, 0)`);

/** Prune one session: body out, summary in. Caller supplies the summary. */
export function pruneSession(id: string, summary: string) {
  const files = db.prepare(`SELECT id, machine, path FROM files WHERE session_id = ?`).all(id) as { id: number; machine: string; path: string }[];
  const t = nowMs();
  db.transaction(() => {
    db.prepare(`DELETE FROM messages WHERE session_id = ?`).run(id); // FTS follows by trigger
    db.prepare(`UPDATE artifacts SET content = NULL WHERE session_id = ?`).run(id);
    for (const f of files) db.prepare(`DELETE FROM files WHERE id = ?`).run(f.id);
    insertSummary.run(id, `pruned-${id}`, t, `**Transcript pruned on ${fmtDate(t)}** (a year after its lineage last moved). Summary:\n\n${summary}`);
    db.prepare(`UPDATE sessions SET summary = ?, pruned_at = ? WHERE id = ?`).run(summary, t, id);
  })();
  for (const f of files) {
    const p = diskPath(f.machine, f.path);
    try {
      if (existsSync(p)) rmSync(p, { force: true });
      // A session's sub-folder (subagent transcripts, tool results) sits beside its .jsonl.
      const dir = p.replace(/\.jsonl$/, "");
      if (dir !== p && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      console.error(`[retention] rm ${p}:`, (e as Error).message);
    }
  }
}

/** Sessions whose whole lineage has been quiet for retentionDays and are not pruned. */
export function dueForPruning(limit = BATCH): Row[] {
  const rows = db.prepare(`SELECT id, machine, name, ai_title, first_prompt, last_at, forked_from, continued_from, repos, effort FROM sessions`).all() as Row[];
  const last = lineageLastAt(rows);
  const cutoff = nowMs() - (currentApp() ? config.appRetentionDays : config.retentionDays) * DAY;
  const pruned = new Set((db.prepare(`SELECT id FROM sessions WHERE pruned_at IS NOT NULL`).all() as { id: string }[]).map((r) => r.id));
  return rows
    .filter((r) => !pruned.has(r.id) && (last.get(r.id) ?? 0) > 0 && (last.get(r.id) ?? 0) < cutoff)
    .sort((a, b) => (a.last_at ?? 0) - (b.last_at ?? 0))
    .slice(0, limit);
}

let running = false;
export async function runRetention(): Promise<{ pruned: number; skipped: number }> {
  if (running) return { pruned: 0, skipped: 0 };
  running = true;
  let pruned = 0;
  let skipped = 0;
  try {
    const due = dueForPruning();
    if (!due.length) return { pruned, skipped };
    const machine = summarizer();
    if (!machine) {
      console.log(`[retention] ${due.length} session(s) due; no agent online to summarize, trying later`);
      return { pruned, skipped: due.length };
    }
    for (const r of due) {
      const head = [r.name ?? r.ai_title ?? "", r.effort ?? "", JSON.parse(r.repos || "[]").join(", "), `${r.machine}, ${r.last_at ? fmtDate(r.last_at) : ""}`].filter(Boolean).join(" · ");
      try {
        const summary = await summarizeViaAgent(machine, `${head}\n\n${transcriptText(r.id)}`);
        pruneSession(r.id, summary);
        pruned++;
        console.log(`[retention] pruned ${r.id.slice(0, 8)} (${head.slice(0, 60)})`);
      } catch (e) {
        skipped++;
        console.error(`[retention] ${r.id.slice(0, 8)} kept: ${(e as Error).message}`);
      }
    }
  } finally {
    running = false;
  }
  return { pruned, skipped };
}

/** Two minutes after boot, then every six hours. */
export function startRetention() {
  // the owner's archive, then each app's store under its own retention.
  const all = () => forEachStore(() => runRetention()).catch((e) => console.error("[retention]", e));
  setTimeout(all, 120_000);
  setInterval(all, 6 * 3600_000);
}
