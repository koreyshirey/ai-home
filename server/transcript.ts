// Turns Claude Code transcript lines into index rows.
//
// A transcript is ~/.claude/projects/<slug>/<session-id>.jsonl plus an optional
// <session-id>/ folder (subagents/*.jsonl, tool-results/*.txt). The format is
// internal to Claude Code and changes; this parser keeps only what the UI and
// search need and tolerates everything it does not recognise. The raw bytes
// stay on disk (ingest.ts), so a better parser can always re-index.
import { db, json, nowMs, getMeta, setMeta } from "./db";
import config from "./config";
import { recordWrite, recordEdit, recordPage, recordImage } from "./artifacts";
import { deriveLinks, effortFromLinks } from "./tasks";
import { metaRepos, repoOfCwd, reposIn } from "./paths";

export interface FileRec {
  id: number;
  machine: string;
  path: string;
  session_id: string | null;
  kind: string | null;
  agent_id: string | null;
  line_no: number;
}

/** Classify a path under ~/.claude/projects. */
export function classifyPath(path: string): { session_id: string | null; kind: string; agent_id: string | null; slug: string } {
  const parts = path.split("/");
  const slug = parts[0] ?? "";
  if (parts.length === 2 && parts[1].endsWith(".jsonl")) {
    return { session_id: parts[1].slice(0, -6), kind: "transcript", agent_id: null, slug };
  }
  if (parts.length >= 3) {
    const sid = parts[1];
    if (parts[2] === "subagents" && parts[3]?.endsWith(".jsonl")) {
      return { session_id: sid, kind: "subagent", agent_id: parts[3].slice(0, -6), slug };
    }
    if (parts[2] === "tool-results") return { session_id: sid, kind: "tool-result", agent_id: null, slug };
    return { session_id: sid, kind: "other", agent_id: null, slug };
  }
  return { session_id: null, kind: "other", agent_id: null, slug };
}

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const TEXT_LIMIT = 16_000;
const INPUT_LIMIT = 16_000;

function clip(s: string, n: number): [string, number] {
  return s.length > n ? [s.slice(0, n), 1] : [s, 0];
}

function cleanText(s: string): string {
  return s.replace(SYSTEM_REMINDER, "").trim();
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

/** One line for the collapsed tool row and for search. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const p = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Bash":
      return (p("description") ? p("description") + " — " : "") + p("command").slice(0, 300);
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return p("file_path") || p("notebook_path");
    case "Glob":
    case "Grep":
      return [p("pattern"), p("path")].filter(Boolean).join(" in ");
    case "WebFetch":
    case "WebSearch":
      return p("url") || p("query");
    case "Agent":
    case "Task":
      return p("description") || p("prompt").slice(0, 200);
    case "Skill":
      return "/" + p("skill") + (p("args") ? " " + p("args") : "");
    case "AskUserQuestion": {
      const qs = Array.isArray(input.questions) ? (input.questions as { question?: string }[]) : [];
      return qs.map((q) => q.question ?? "").join(" · ");
    }
    default: {
      const s = JSON.stringify(input);
      return s.length > 200 ? s.slice(0, 200) + "…" : s;
    }
  }
}

const TASK_RE = /veans\s+(?:claim|update|show)\s+['"]?#(\d+)|Refs:\s*#(\d+)|\bveans\b[^\n]*?#(\d+)/g;


// Claim-strength evidence: the session took the task (veans claim, or ws new --task).
const CLAIM_RE = /\bveans\s+claim\s+['"]?#?(\d+)|\bws\s+new\b[^\n]*?--task\s+['"]?#?(\d+)/g;
const VEANS_RE = /\bveans\s+(?:c|create|claim|update|u|show|api)\b/;
const IDENT_RE = /"identifier"\s*:\s*"#(\d+)"/;
function claimsIn(s: string): string[] {
  const out = new Set<string>();
  for (const m of s.matchAll(CLAIM_RE)) out.add(m[1] ?? m[2]);
  return [...out];
}
const toolInputStmt = db.prepare(`SELECT tool_input FROM messages WHERE tool_use_id = ? AND kind = 'tool_use' LIMIT 1`);

// Background work (bg_tasks): started when a tool result says so, closed by
// the <task-notification> that carries a final <status> (a Monitor's last
// notice also carries its last <event>; every status-bearing notice seen in
// the transcripts is final).
// Keyed by the tool that produced the result, so a command that merely
// prints one of these phrases is not mistaken for background work.
const BG_START: Record<string, RegExp> = {
  Bash: /^Command running in background with ID: (\S+?)\./,
  Monitor: /^Monitor started \(task (\S+?),/,
  Agent: /^Async agent launched successfully\.[\s\S]*?agentId: (\S+)/,
  Task: /^Async agent launched successfully\.[\s\S]*?agentId: (\S+)/,
};
const toolNameStmt = db.prepare(`SELECT tool_name FROM messages WHERE tool_use_id = ? AND kind = 'tool_use' LIMIT 1`);
const BG_END = new Set(["completed", "failed", "killed", "stopped"]);
const bgStart = db.prepare(`INSERT OR IGNORE INTO bg_tasks (session_id, tool_use_id, task_id, label, started_at) VALUES (?, ?, ?, ?, ?)`);
const bgDone = db.prepare(`UPDATE bg_tasks SET done_at = ? WHERE session_id = ? AND done_at IS NULL AND (tool_use_id = ? OR task_id = ?)`);
function bgLabel(toolUseId: string): string {
  const raw = (toolInputStmt.get(toolUseId) as { tool_input: string } | null)?.tool_input ?? "";
  try {
    const i = JSON.parse(raw) as { description?: string; command?: string; prompt?: string };
    return String(i.description || i.command || i.prompt || "").replace(/\s+/g, " ").slice(0, 80);
  } catch {
    return "";
  }
}
let veansHandler: (idents: string[]) => void = () => {};
/** tasks.ts: a live veans call named these tasks. */
export function setVeansCallHandler(fn: (idents: string[]) => void) {
  veansHandler = fn;
}

function tasksIn(s: string): string[] {
  const out = new Set<string>();
  for (const m of s.matchAll(TASK_RE)) out.add(m[1] ?? m[2] ?? m[3]);
  return [...out];
}

const insertMsgStmt = db.prepare(`
  INSERT OR IGNORE INTO messages
    (session_id, file_id, line_no, uuid, block_idx, parent_uuid, ts, role, kind, text, aux,
     tool_name, tool_input, tool_use_id, tool_summary, is_error, is_sidechain, agent_id,
     model, api_msg_id, input_tokens, output_tokens, cache_read, cache_create, truncated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
// The usage page's one row per model call (USAGE.md). A call's blocks repeat
// its usage (streamed partials can be lower), so keep the max of each count.
export const upsertCall = db.prepare(`
  INSERT INTO usage_calls (key, session_id, ts, model, input, output, cache_read, cache_write)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    ts = MIN(COALESCE(usage_calls.ts, excluded.ts), COALESCE(excluded.ts, usage_calls.ts)),
    model = COALESCE(usage_calls.model, excluded.model),
    input = MAX(usage_calls.input, excluded.input), output = MAX(usage_calls.output, excluded.output),
    cache_read = MAX(usage_calls.cache_read, excluded.cache_read), cache_write = MAX(usage_calls.cache_write, excluded.cache_write)
`);
// Tool results go to `aux` so search ranks what a session read below what it said.
const insertMsg = {
  run(sid: string, fileId: number, lineNo: number, uuid: string | null, bi: number, parent: string | null, ts: number | null, role: string, kind: string, text: string, ...rest: unknown[]) {
    const isAux = kind === "tool_result";
    return insertMsgStmt.run(sid, fileId, lineNo, uuid, bi, parent, ts, role, kind, isAux ? "" : text, isAux ? text : null, ...(rest as (string | number | null)[]));
  },
};
const upsertPath = db.prepare(`
  INSERT INTO session_paths (session_id, path, reads, writes, edits, first_msg, last_msg)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(session_id, path) DO UPDATE SET
    reads = reads + excluded.reads, writes = writes + excluded.writes, edits = edits + excluded.edits,
    last_msg = excluded.last_msg
`);
const upsertRef = db.prepare(`
  INSERT INTO session_refs (session_id, kind, value, count) VALUES (?, ?, ?, 1)
  ON CONFLICT(session_id, kind, value) DO UPDATE SET count = count + 1
`);
const ensureSession = db.prepare(`
  INSERT INTO sessions (id, machine, machines, slug, created_at, status)
  VALUES (?, ?, json_array(?), ?, ?, 'active')
  ON CONFLICT(id) DO NOTHING
`);
const touchSession = db.prepare(`
  UPDATE sessions SET
    machine = ?,
    machines = CASE WHEN instr(machines, json_quote(?)) = 0 THEN json_insert(machines, '$[#]', ?) ELSE machines END,
    cwd = COALESCE(?, cwd), branch = COALESCE(?, branch), version = COALESCE(?, version),
    entrypoint = COALESCE(?, entrypoint), ai_title = COALESCE(?, ai_title)
  WHERE id = ?
`);

interface LineMeta {
  cwd?: string;
  branch?: string;
  version?: string;
  entrypoint?: string;
  aiTitle?: string;
}

/**
 * Index a batch of complete lines from one file. Runs in one transaction.
 * Returns the set of sessions touched so the caller can refresh aggregates.
 */
export const indexLines = db.transaction((file: FileRec, lines: string[], firstLineNo: number): string[] => {
  const touched = new Set<string>();
  const sid = file.session_id;
  if (!sid) return [];
  ensureSession.run(sid, file.machine, file.machine, classifyPath(file.path).slug, nowMs());
  const meta: LineMeta = {};
  const sidechain = file.kind === "subagent" ? 1 : 0;

  lines.forEach((line, i) => {
    const lineNo = firstLineNo + i;
    if (!line.startsWith("{")) return;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(line);
    } catch {
      return;
    }
    const type = d.type as string | undefined;
    if (type === "ai-title" && typeof d.aiTitle === "string") {
      meta.aiTitle = d.aiTitle;
      return;
    }
    // A finished background job's notice, in any of the three shapes seen:
    // queued between turns (queue-operation enqueue), delivered mid-turn (a
    // queued_command attachment), or written as a plain user message.
    const att = type === "attachment" ? (d.attachment as Record<string, unknown> | undefined) : undefined;
    const userText = type === "user" ? ((d.message ?? {}) as Record<string, unknown>).content : undefined;
    const notice =
      type === "queue-operation" && d.operation === "enqueue" && typeof d.content === "string" ? d.content
      : att?.type === "queued_command" && typeof att.prompt === "string" ? att.prompt
      : typeof userText === "string" && userText.startsWith("<task-notification>") ? userText
      : null;
    if (notice?.includes("<task-notification>")) {
      const c = notice;
      const status = c.match(/<status>(\w+)<\/status>/)?.[1];
      if (status && BG_END.has(status)) {
        const at = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : nowMs();
        bgDone.run(at, sid, c.match(/<tool-use-id>(\S+?)<\/tool-use-id>/)?.[1] ?? "", c.match(/<task-id>(\S+?)<\/task-id>/)?.[1] ?? "");
        touched.add(sid);
      }
      if (type !== "user") return;
    }
    if (type !== "user" && type !== "assistant") return;

    if (typeof d.cwd === "string") meta.cwd = d.cwd;
    if (typeof d.gitBranch === "string") meta.branch = d.gitBranch;
    if (typeof d.version === "string") meta.version = d.version;
    if (typeof d.entrypoint === "string") meta.entrypoint = d.entrypoint;

    const uuid = typeof d.uuid === "string" ? d.uuid : null;
    const parent = typeof d.parentUuid === "string" ? d.parentUuid : null;
    const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : null;
    const isSide = sidechain || (d.isSidechain ? 1 : 0);
    const agentId = file.agent_id ?? (typeof d.agentId === "string" ? d.agentId : null);
    const msg = (d.message ?? {}) as Record<string, unknown>;
    const content = msg.content;

    if (type === "user") {
      // Local slash-command echoes and meta lines are kept but hidden in the UI.
      if (typeof content === "string") {
        let kind = "text";
        if (content.includes("<command-name>")) kind = "command";
        else if (content.includes("<local-command-stdout>")) kind = "command_output";
        else if (d.isMeta || content.startsWith("<task-notification>")) kind = "meta"; // a background job's notice is not the person
        else if (d.isCompactSummary) kind = "compact_summary";
        const text = kind === "text" ? cleanText(content) : content;
        if (kind === "text" && !text) kind = "meta";
        const [t, trunc] = clip(text, TEXT_LIMIT);
        insertMsg.run(sid, file.id, lineNo, uuid, 0, parent, ts, "user", kind, t, null, null, null, null, 0, isSide, agentId, null, null, null, null, null, null, trunc);
        if (kind === "text") for (const task of tasksIn(text)) upsertRef.run(sid, "task", task);
        touched.add(sid);
        return;
      }
      if (!Array.isArray(content)) return;
      content.forEach((b, bi) => {
        if (!b || typeof b !== "object") return;
        const blk = b as Record<string, unknown>;
        if (blk.type === "text") {
          const text = cleanText(String(blk.text ?? ""));
          const kind = text ? (d.isMeta ? "meta" : "text") : "meta";
          const [t, trunc] = clip(text, TEXT_LIMIT);
          insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "user", kind, t, null, null, null, null, 0, isSide, agentId, null, null, null, null, null, null, trunc);
          if (kind === "text") for (const task of tasksIn(text)) upsertRef.run(sid, "task", task);
        } else if (blk.type === "tool_result") {
          const raw = blockText(blk.content);
          const [t, trunc] = clip(raw, TEXT_LIMIT);
          if (!isSide && /^(?:Command running|Monitor started|Async agent launched)/.test(raw)) {
            const tu = String(blk.tool_use_id ?? "");
            const name = (toolNameStmt.get(tu) as { tool_name: string } | null)?.tool_name ?? "";
            const bg = BG_START[name] ? raw.match(BG_START[name]) : null;
            if (bg) bgStart.run(sid, tu, bg[1], bgLabel(tu), ts);
          }
          insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "user", "tool_result", t, null, null, String(blk.tool_use_id ?? ""), null, blk.is_error ? 1 : 0, isSide, agentId, null, null, null, null, null, null, trunc);
          // veans: a create's result names the new task; any recent veans call
          // refreshes the tasks it touched (the design notes, event 2).
          if (raw.includes("veans") || raw.includes('"identifier"')) {
            const input = (toolInputStmt.get(String(blk.tool_use_id ?? "")) as { tool_input: string } | null)?.tool_input ?? "";
            if (VEANS_RE.test(input)) {
              const idents = new Set(tasksIn(input));
              const created = /\bveans\s+(?:c|create)\b/.test(input) ? raw.match(IDENT_RE)?.[1] : undefined;
              if (created && !blk.is_error) {
                upsertRef.run(sid, "task_create", created);
                idents.add(created);
              }
              for (const n of claimsIn(input)) idents.add(n);
              const apiTask = input.match(/veans\s+api\s+\w+\s+\/tasks\/(\d+)/)?.[1];
              if (ts && nowMs() - ts < 10 * 60_000) {
                if (apiTask) idents.add(apiTask); // numeric id; equals the index in project 1
                veansHandler([...idents]);
              }
            }
          }
          // Images inside tool results: screenshots, Blender renders, Read of a PNG.
          if (Array.isArray(blk.content)) {
            (blk.content as Record<string, unknown>[]).forEach((c, ci) => {
              const src = (c?.type === "image" ? (c.source as Record<string, unknown>) : null) ?? null;
              if (src && src.type === "base64" && typeof src.data === "string") {
                recordImage({ sid, fileId: file.id, lineNo, uuid, blockIdx: bi * 100 + ci, ts, machine: file.machine }, String(src.media_type ?? "image/png"), src.data, null);
              }
            });
          }
        } else if (blk.type === "image") {
          insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "user", "image", "", null, null, null, null, 0, isSide, agentId, null, null, null, null, null, null, 0);
          const src = (blk.source as Record<string, unknown>) ?? null;
          if (src && src.type === "base64" && typeof src.data === "string") {
            recordImage({ sid, fileId: file.id, lineNo, uuid, blockIdx: bi, ts, machine: file.machine }, String(src.media_type ?? "image/png"), src.data, "pasted image");
          }
        }
      });
      touched.add(sid);
      return;
    }

    // assistant
    const model = typeof msg.model === "string" ? msg.model : null;
    const apiId = typeof msg.id === "string" ? msg.id : null;
    const usage = (msg.usage ?? {}) as Record<string, number>;
    if (apiId && msg.usage) upsertCall.run(apiId, sid, ts, model, usage.input_tokens ?? 0, usage.output_tokens ?? 0, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0);
    if (!Array.isArray(content)) return;
    content.forEach((b, bi) => {
      if (!b || typeof b !== "object") return;
      const blk = b as Record<string, unknown>;
      // Usage is attached to every block of the same API message; recorded on
      // each row and de-duplicated by api_msg_id when aggregating.
      const u = [usage.input_tokens ?? null, usage.output_tokens ?? null, usage.cache_read_input_tokens ?? null, usage.cache_creation_input_tokens ?? null];
      if (blk.type === "text") {
        const text = String(blk.text ?? "");
        const [t, trunc] = clip(text, TEXT_LIMIT);
        insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "assistant", "text", t, null, null, null, null, 0, isSide, agentId, model, apiId, ...u, trunc);
        for (const task of tasksIn(text)) upsertRef.run(sid, "task", task);
      } else if (blk.type === "thinking") {
        insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "assistant", "thinking", "", null, null, null, null, 0, isSide, agentId, model, apiId, ...u, 0);
      } else if (blk.type === "tool_use") {
        const name = String(blk.name ?? "");
        const input = (blk.input && typeof blk.input === "object" ? blk.input : {}) as Record<string, unknown>;
        const inputJson = JSON.stringify(input);
        const [inp, trunc] = clip(inputJson, INPUT_LIMIT);
        const summary = toolSummary(name, input);
        insertMsg.run(sid, file.id, lineNo, uuid, bi, parent, ts, "assistant", "tool_use", summary, name, inp, String(blk.id ?? ""), summary, 0, isSide, agentId, model, apiId, ...u, trunc);
        const fp = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : null;
        const isWrite = name === "Write" || name === "Edit" || name === "MultiEdit" || name === "NotebookEdit";
        // Artifacts: what this call produced.
        const loc = { sid, fileId: file.id, lineNo, uuid, blockIdx: bi, ts, machine: file.machine };
        if (name === "Write" && fp && typeof input.content === "string") recordWrite(loc, fp, input.content);
        else if (name === "Edit" && fp && typeof input.old_string === "string") recordEdit(loc, fp, [{ old: input.old_string, new: String(input.new_string ?? ""), all: !!input.replace_all }]);
        else if (name === "MultiEdit" && fp && Array.isArray(input.edits)) recordEdit(loc, fp, (input.edits as { old_string?: string; new_string?: string; replace_all?: boolean }[]).map((e) => ({ old: String(e.old_string ?? ""), new: String(e.new_string ?? ""), all: !!e.replace_all })));
        else if (name === "Artifact" && typeof input.file_path === "string" && (input.action === undefined || input.action === "publish")) recordPage(loc, input.file_path, { title: input.title ?? null, description: input.description ?? null, url: input.url ?? null });
        if (fp) {
          const r = name === "Read" ? 1 : 0;
          const w = name === "Write" ? 1 : 0;
          const e = name === "Edit" || name === "MultiEdit" || name === "NotebookEdit" ? 1 : 0;
          upsertPath.run(sid, fp, r, w, e, lineNo, lineNo);
        }
        // Repo credit comes from doing, not mentioning: a write or edit inside
        // the repo, or a shell command that names it. Reads alone (memory,
        // CLAUDE.md, vault lookups) would credit claude-config and vault to
        // every session, which the backfill proved.
        if (isWrite && fp) for (const repo of reposIn(fp)) upsertRef.run(sid, "repo_write", repo);
        else if (name === "Bash" && typeof input.command === "string") for (const repo of reposIn(input.command)) upsertRef.run(sid, "repo_bash", repo);
        else if (fp) for (const repo of reposIn(fp)) upsertRef.run(sid, "repo_read", repo);
        for (const task of tasksIn(inputJson)) upsertRef.run(sid, "task", task);
        if (name === "Bash" && typeof input.command === "string") for (const n of claimsIn(input.command)) upsertRef.run(sid, "task_claim", n);
      }
    });
    touched.add(sid);
  });

  touchSession.run(file.machine, file.machine, file.machine, meta.cwd ?? null, meta.branch ?? null, meta.version ?? null, meta.entrypoint ?? null, meta.aiTitle ?? null, sid);
  touched.add(sid);
  return [...touched];
});

const aggStmt = db.prepare(`
  SELECT
    MIN(ts) AS started_at, MAX(ts) AS last_at,
    SUM(CASE WHEN role='user' AND kind='text' AND is_sidechain=0 THEN 1 ELSE 0 END) AS turns,
    SUM(CASE WHEN kind='tool_use' THEN 1 ELSE 0 END) AS tool_calls
  FROM messages WHERE session_id = ?
`);
const usageStmt = db.prepare(`
  SELECT COALESCE(SUM(i),0) i, COALESCE(SUM(o),0) o, COALESCE(SUM(cr),0) cr, COALESCE(SUM(cc),0) cc FROM (
    SELECT MAX(input_tokens) i, MAX(output_tokens) o, MAX(cache_read) cr, MAX(cache_create) cc
    FROM messages WHERE session_id = ? AND api_msg_id IS NOT NULL GROUP BY api_msg_id
  )
`);
const modelsStmt = db.prepare(`SELECT DISTINCT model FROM messages WHERE session_id = ? AND model IS NOT NULL`);
const firstPromptStmt = db.prepare(`
  SELECT text FROM messages WHERE session_id = ? AND role='user' AND kind='text' AND is_sidechain=0 ORDER BY id LIMIT 1
`);
const refsStmt = db.prepare(`SELECT kind, value, count FROM session_refs WHERE session_id = ? ORDER BY count DESC`);
const sessionStmt = db.prepare(`SELECT cwd, set_fields, repos, effort, tasks, status, archived_at, created_at, last_at FROM sessions WHERE id = ?`);
// A close is the owner typing `/close`, or Claude running the close skill itself
// when he asks for it in words ("close this out"): that is a Skill tool_use,
// with no <command-name> echo.
const closeStmt = db.prepare(`SELECT MAX(ts) AS t FROM messages WHERE session_id = ? AND (
  (role = 'user' AND kind = 'command' AND text LIKE '%<command-name>/close%')
  OR (kind = 'tool_use' AND tool_name = 'Skill' AND is_sidechain = 0 AND json_valid(tool_input) AND json_extract(tool_input, '$.skill') = 'close'))`);
const lastUserStmt = db.prepare(`SELECT MAX(ts) AS t FROM messages WHERE session_id = ? AND role = 'user' AND kind = 'text' AND is_sidechain = 0`);
const lastReplyStmt = db.prepare(`SELECT MAX(ts) AS t FROM messages WHERE session_id = ? AND role = 'assistant' AND kind = 'text' AND is_sidechain = 0`);
const writeReadState = db.prepare(`UPDATE sessions SET reply_at = ?, user_at = ? WHERE id = ?`);
const writeAgg = db.prepare(`
  UPDATE sessions SET started_at=?, last_at=?, turns=?, tool_calls=?,
    input_tokens=?, output_tokens=?, cache_read=?, cache_create=?, models=?, first_prompt=?,
    repos=?, effort=?, tasks=?, status=?, archived_at=?
  WHERE id = ?
`);


/** Recompute a session's derived columns from its rows. */
/**
 * Synthetic sessions: headless `claude -p` checks run by tooling, not work
 * (the context eval in ~/.claude/evals/context-eval tags every prompt
 * "[context-eval]"; the one-word smoke test is "Reply with the single word
 * READY."). They land archived so they never crowd the navigation.
 */
export function isSyntheticPrompt(fp: string | null): boolean {
  if (!fp) return false;
  return fp.slice(0, 400).includes("[context-eval]") || fp.trim() === "Reply with the single word READY.";
}

// First thing the owner (or a tool) typed, including a slash command and its args,
// which first_prompt leaves out: `claude -p "/deploy <prompt>"` is stored as a
// kind='command' message whose text carries the <command-args>.
const firstUserStmt = db.prepare(`
  SELECT text FROM messages WHERE session_id = ? AND role='user' AND kind IN ('text','command') AND is_sidechain=0 ORDER BY id LIMIT 1
`);
function isSyntheticSession(id: string, fp: string | null): boolean {
  if (isSyntheticPrompt(fp)) return true;
  const first = (firstUserStmt.get(id) as { text: string | null } | null)?.text ?? null;
  return isSyntheticPrompt(first);
}

/** Sweep at startup for synthetic sessions indexed before the rule existed. */
export function archiveSyntheticSessions(): number {
  const rows = db.prepare(`SELECT id, first_prompt, last_at, created_at FROM sessions WHERE status = 'active'`).all() as
    { id: string; first_prompt: string | null; last_at: number | null; created_at: number }[];
  const upd = db.prepare(`UPDATE sessions SET status = 'archived', archived_at = ? WHERE id = ?`);
  let n = 0;
  for (const r of rows) if (isSyntheticSession(r.id, r.first_prompt)) { upd.run(r.last_at ?? r.created_at ?? nowMs(), r.id); n++; }
  return n;
}

/**
 * Sessions tagged "test" (a tool or test run marks its own, the design notes)
 * are archived once they've been quiet for QUIET_TEST_MS, so they never pile
 * up in the owner's active list. Archiving is a flag; they stay searchable.
 */
const QUIET_TEST_MS = 30 * 60_000;
export function archiveQuietTestSessions(now = nowMs()): number {
  const r = db
    .prepare(
      `UPDATE sessions SET status = 'archived', archived_at = COALESCE(last_at, created_at, ?)
       WHERE status = 'active' AND COALESCE(last_at, created_at, 0) < ?
         AND EXISTS (SELECT 1 FROM json_each(sessions.tags) WHERE value = 'test')`,
    )
    .run(now, now - QUIET_TEST_MS);
  return r.changes;
}

export function refreshSession(id: string, opts: { backfill?: boolean } = {}) {
  const s = sessionStmt.get(id) as { cwd: string | null; set_fields: string; repos: string; effort: string | null; tasks: string; status: string; archived_at: number | null; created_at: number; last_at: number | null } | null;
  if (!s) return;
  const a = aggStmt.get(id) as { started_at: number | null; last_at: number | null; turns: number; tool_calls: number };
  const u = usageStmt.get(id) as { i: number; o: number; cr: number; cc: number };
  const models = (modelsStmt.all(id) as { model: string }[]).map((r) => r.model);
  const fp = (firstPromptStmt.get(id) as { text: string } | null)?.text ?? null;
  const setFields = json<string[]>(s.set_fields, []);

  const refs = refsStmt.all(id) as { kind: string; value: string; count: number }[];
  let repos = json<string[]>(s.repos, []);
  if (!setFields.includes("repos")) {
    const seen = new Set<string>();
    const cwdRepo = repoOfCwd(s.cwd);
    if (cwdRepo) seen.add(cwdRepo);
    for (const r of refs) if (r.kind === "repo_write" || r.kind === "repo_bash") seen.add(r.value);
    // A session that only read things still belongs somewhere: fall back to reads.
    if (seen.size === 0) for (const r of refs) if (r.kind === "repo_read") seen.add(r.value);
    // Real work first; meta repos (notes, dotfiles: config metaRepos) last.
    repos = [...[...seen].filter((r) => !metaRepos.has(r)), ...[...seen].filter((r) => metaRepos.has(r))].slice(0, 6);
  }
  // Task links (the design notes): task_sessions is the source, sessions.tasks
  // the denormalised copy the filters read.
  const links = deriveLinks(id, refs, setFields.includes("tasks"));
  let tasks = json<string[]>(s.tasks, []);
  if (!setFields.includes("tasks")) tasks = links.map((l) => l.ident).slice(0, 8);
  let effort = s.effort;
  if (!setFields.includes("effort")) {
    // A task the session claimed, created or was spawned for names its effort.
    // Otherwise: the effort of the first non-meta repo (config repoEfforts),
    // then of any repo.
    const primary = repos.filter((r) => !metaRepos.has(r));
    effort = effortFromLinks(links, true) ?? [...primary, ...repos].map((r) => config.repoEfforts[r]).find(Boolean) ?? effortFromLinks(links, false) ?? null;
  }

  // Status is the person's (the design notes): `/close` in the session archives it,
  // any later message of their re-activates it, and the first time a session is
  // seen stale backfilled history lands as archived.
  let status = s.status;
  let archivedAt: number | null = s.archived_at;
  const lastAt = a.last_at ?? s.last_at;
  const closedAt = (closeStmt.get(id) as { t: number | null }).t;
  const lastUserAt = (lastUserStmt.get(id) as { t: number | null }).t;
  writeReadState.run((lastReplyStmt.get(id) as { t: number | null }).t, lastUserAt, id);
  if (status === "active" && archivedAt == null && isSyntheticSession(id, fp)) {
    status = "archived";
    archivedAt = lastAt ?? nowMs();
  } else if (closedAt && (lastUserAt == null || lastUserAt < closedAt) && status === "active") {
    status = "archived";
    archivedAt = closedAt;
  } else if (status === "archived" && archivedAt != null && lastUserAt != null && lastUserAt > archivedAt) {
    status = "active";
    archivedAt = null;
  } else if (opts.backfill && s.last_at == null && lastAt != null && status === "active") {
    if (nowMs() - lastAt > config.backfillActiveDays * 86_400_000) {
      status = "archived";
      archivedAt = lastAt;
    }
  }
  writeAgg.run(
    a.started_at, lastAt, a.turns ?? 0, a.tool_calls ?? 0,
    u.i, u.o, u.cr, u.cc, JSON.stringify(models), fp ? fp.slice(0, 500) : null,
    JSON.stringify(repos), effort, JSON.stringify(tasks), status, archivedAt,
    id,
  );
}

/**
 * One-time pass for the tasks integration (the design notes): claim and
 * create evidence from messages indexed before those ref kinds existed, then
 * re-derive the touched sessions. Cheaper than a full re-index.
 */
export function backfillTaskRefs(): number {
  if (getMeta("tasks_refs_backfill") === "1") return 0;
  const sids = new Set<string>();
  const bash = db.prepare(`SELECT session_id, tool_input FROM messages WHERE kind = 'tool_use' AND tool_name = 'Bash' AND (tool_input LIKE '%veans%' OR tool_input LIKE '%--task%')`).all() as { session_id: string; tool_input: string }[];
  for (const r of bash) {
    let cmd = "";
    try {
      cmd = String((JSON.parse(r.tool_input) as { command?: string }).command ?? "");
    } catch {
      cmd = r.tool_input;
    }
    for (const n of claimsIn(cmd)) {
      upsertRef.run(r.session_id, "task_claim", n);
      sids.add(r.session_id);
    }
  }
  const creates = db.prepare(`
    SELECT r.session_id, r.text FROM messages r JOIN messages u ON u.tool_use_id = r.tool_use_id AND u.kind = 'tool_use'
    WHERE r.kind = 'tool_result' AND r.is_error = 0 AND r.text LIKE '%"identifier"%' AND u.tool_name = 'Bash'
      AND (u.tool_input LIKE '%veans create%' OR u.tool_input LIKE '%veans c %')`).all() as { session_id: string; text: string }[];
  for (const r of creates) {
    const n = r.text.match(IDENT_RE)?.[1];
    if (n) {
      upsertRef.run(r.session_id, "task_create", n);
      sids.add(r.session_id);
    }
  }
  // Every session with any task evidence gets its links derived once.
  for (const r of db.prepare(`SELECT DISTINCT session_id FROM session_refs WHERE kind = 'task'`).all() as { session_id: string }[]) sids.add(r.session_id);
  for (const id of sids) refreshSession(id);
  setMeta("tasks_refs_backfill", "1");
  return sids.size;
}
