// OpenAI Codex through `codex app-server` (JSON-RPC over stdio, one JSON
// object per line). Not `codex exec`: approvals must round-trip to the browser,
// and only the app-server sends them to the client as requests.
//
// Protocol: checked against the types generated from Codex CLI 0.175.0
// (`codex app-server generate-ts` / `generate-json-schema`, v2 API). Lifecycle:
//   initialize -> initialized (notification)
//   thread/start | thread/resume {threadId} | thread/fork {threadId}
//   turn/start {threadId, input: UserInput[]} per user message, one at a time
//   notifications: turn/started, item/started, item/agentMessage/delta,
//     item/completed, thread/tokenUsage/updated, error, turn/completed
//   server -> client requests: item/commandExecution/requestApproval,
//     item/fileChange/requestApproval, item/permissions/requestApproval,
//     item/tool/requestUserInput, mcpServer/elicitation/request; anything else
//     is answered with a JSON-RPC error at once so Codex never hangs on us.
//   turn/interrupt {threadId, turnId}; model/list for the picker.
//
// Session ids: the hub's id (a UUID) is ours, Codex assigns thread ids. The
// map hub session -> thread lives in ~/.local/state/ai-home/codex-threads.json
// (atomic write); owns() reads it so a resume with no model named finds us.
//
// Wire mapping (Claude Agent SDK shapes, see ./index.mjs):
//   thread ready        -> system/init {session_id: hub id, model: bare Codex model}
//   agentMessage        -> stream_event message_start / content_block_start /
//                          text_delta / content_block_stop, then an assistant text
//   commandExecution    -> tool_use `Bash` {command} + tool_result (output;
//                          is_error on a non-zero exit, failure or decline)
//   fileChange          -> one tool_use per file: `MultiEdit` {file_path, edits}
//                          with one edit per diff hunk (context+removed ->
//                          context+added, which is exactly what the hunk replaces,
//                          so the hub's artifact replay stays correct), `Write`
//                          {file_path, content} for an added file, `ApplyPatch`
//                          {file_path, kind, diff} for a delete or anything the
//                          hunk parser cannot read
//   mcpToolCall         -> tool_use `mcp__<server>__<tool>` with its arguments
//   webSearch           -> tool_use `WebSearch` {query}
//   dynamicToolCall     -> tool_use named after the tool; collab agents -> `Agent`
//   reasoning           -> dropped: the hub indexes thinking blocks with no text
//                          and the UI renders none, so it would only cost bytes
//   turn/completed      -> result {subtype success | error_during_execution}
//
// Usage: each thread/tokenUsage/updated inside a turn is taken as one model
// call. Content messages carry message.id = "codex-<turn>-<n>" for the call in
// progress; the notification closes call n with an assistant message whose only
// block is an empty `thinking` block and whose message.usage holds that call's
// `last` breakdown (the hub keeps MAX(usage) per message id and renders no
// thinking row, so the call counts once and shows nothing). OpenAI counts
// cached tokens inside inputTokens, Claude does not, so input_tokens =
// inputTokens - cachedInputTokens and cache_read_input_tokens = cachedInputTokens.
//
// Archive: every translated assistant/user message, and the human's prompts, is
// appended to ~/.claude/projects/<slug>/<hub session id>.jsonl as a Claude
// transcript line with entrypoint "codex" (slug = cwd with every
// non-alphanumeric char -> "-", as agent.mjs does), so the agent ships it and
// archive, search and usage work unchanged. Wire messages carry the same uuid
// as their transcript line, so the UI's ephemeral rows dedupe once indexed.
//
// Permission modes (Claude names in, Codex policy out). "Escalation" = a
// command, file change or permission request Codex wants approved:
//   default            approvalPolicy on-request, sandbox workspace-write; ask
//   acceptEdits        same; file changes whose paths are all inside cwd are
//                      accepted without asking, everything else asks
//   plan               on-request, read-only; every escalation declined
//   auto, bypassPermissions  approvalPolicy never, workspace-write (never
//                      danger-full-access); a stray escalation is declined
//   dontAsk            on-request, workspace-write; every request declined
// Sandbox network stays off: network work goes through MCP tools. MCP
// elicitations and request_user_input questions still ask (they are questions,
// not escalations) except in dontAsk. A mode change applies its Codex policy
// from the next turn (turn/start carries approvalPolicy + sandboxPolicy); the
// local accept/decline rules apply at once.
//
// Base instructions: ~/.claude/AGENTS.md goes in as `developerInstructions`,
// not `baseInstructions`, because baseInstructions replaces Codex's own system
// prompt (its tool and patch rules) and developerInstructions adds to it.
// Codex also loads $CODEX_HOME/AGENTS.md (~/.codex/AGENTS.md) on its own; when
// that resolves to the same file we skip ours so the rules are not sent twice.
//
// Unverified without a real login (only initialize, model/list and
// thread/start were run, logged out, against 0.175.0): whether
// thread/tokenUsage/updated fires once per model call; whether `last` is per
// call and outputTokens includes reasoning; whether a command approval arrives
// before or after its item/started (both handled); whether a declined command
// still gets item/completed (an open tool_use is closed at turn end either
// way); what an added file's `diff` holds (unified diff or raw content, both
// handled); whether an empty writableRoots in a turn's sandboxPolicy keeps cwd
// writable; that developerInstructions on resume/fork replaces rather than
// stacks; the exact shape of MCP tool-approval elicitations.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { createInterface } from "node:readline";
import { skillsIndex } from "../settings.mjs";
import { fileURLToPath } from "node:url";

export const id = "codex";
export const label = "Codex";

const CLIENT = { name: "ai-home", title: "AI Home", version: "0.1.0" };

// ── binary and state ─────────────────────────────────────────────────────

function isExec(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The agent's own pinned copy (package.json dependency @openai/codex), so the
// version Codex runs is the one this adapter was checked against.
const BUNDLED = fileURLToPath(new URL("../node_modules/.bin/codex", import.meta.url));

/** CODEX_BIN, else the agent's pinned copy, else `codex` on PATH; null when none is there. */
export function codexBin(env = process.env) {
  if (env.CODEX_BIN) return isExec(env.CODEX_BIN) ? env.CODEX_BIN : null;
  if (isExec(BUNDLED)) return BUNDLED;
  for (const dir of String(env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, "codex");
    if (isExec(p)) return p;
  }
  return null;
}

/** "default" (the New session picker's `codex:default`) or nothing = let Codex pick; it rejects the literal name. */
function pickModel(m) {
  return m && m !== "default" ? m : null;
}

/**
 * The models this login can use, from a short-lived `codex app-server`
 * (`model/list`, hidden ones dropped). For the New session picker, before any
 * Codex session exists. [] when Codex is missing, logged out or slow.
 */
export function listModels({ timeoutMs = 20_000 } = {}) {
  const bin = codexBin();
  if (!bin) return Promise.resolve([]);
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    const child = spawn(bin, ["app-server"], { cwd: homedir(), env, stdio: ["pipe", "pipe", "ignore"] });
    const list = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {}
      resolve(list);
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
        send({ id: 2, method: "model/list", params: {} });
      } else if (typeof m.id === "number" && m.id >= 2 && !m.method) {
        if (m.error) return finish();
        for (const x of m.result?.data || []) if (!x.hidden) list.push({ value: x.model || x.id, name: x.displayName || x.model || x.id, resolved: x.model || null });
        if (m.result?.nextCursor) send({ id: m.id + 1, method: "model/list", params: { cursor: m.result.nextCursor } });
        else finish();
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: CLIENT, capabilities: { experimentalApi: false, requestAttestation: false } } });
  });
}

export function available() {
  return !!codexBin();
}

export function threadsFile() {
  return join(homedir(), ".local", "state", "ai-home", "codex-threads.json");
}

export function readThreads() {
  try {
    const d = JSON.parse(readFileSync(threadsFile(), "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function saveThread(sessionId, threadId) {
  const file = threadsFile();
  mkdirSync(dirname(file), { recursive: true });
  const map = readThreads();
  map[sessionId] = threadId;
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(map, null, 1) + "\n");
  renameSync(tmp, file);
}

export function owns(sessionId) {
  return Object.prototype.hasOwnProperty.call(readThreads(), sessionId);
}

export function transcriptPath(cwd, sessionId, env = process.env) {
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(claudeDir, "projects", String(cwd).replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}

function lastUuidOf(file) {
  if (!existsSync(file)) return null;
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString("utf8").split("\n").filter((l) => l.startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const d = JSON.parse(lines[i]);
        if (typeof d.uuid === "string") return d.uuid;
      } catch {}
    }
  } finally {
    closeSync(fd);
  }
  return null;
}

/** A fork starts with the source's history, like the SDK's forkSession: copy its lines under the new id. */
function copyTranscript(from, to, sessionId) {
  if (!existsSync(from) || existsSync(to)) return;
  const out = readFileSync(from, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.stringify({ ...JSON.parse(l), sessionId });
      } catch {
        return l;
      }
    });
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, out.join("\n") + "\n");
}

/** The machine's instructions file, Settings' base prompt, and a skills index, in that order. Exported for tests. */
export function composeInstructions(machine, settings) {
  return [machine, settings?.basePrompt, skillsIndex(settings?.skills ?? [])].filter((x) => x && String(x).trim()).join("\n\n") || null;
}

/**
 * Settings MCP servers as Codex mcp_servers config. stdio: command/args/env.
 * http and sse both become a streamable-HTTP `url` (Codex has no separate
 * SSE transport); headers go in `http_headers`. Exported for tests.
 */
export function codexMcpConfig(servers = {}) {
  const out = {};
  for (const [name, s] of Object.entries(servers ?? {})) {
    if (s?.type === "stdio" && s.command) out[name] = { command: s.command, args: s.args ?? [], ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}) };
    else if ((s?.type === "http" || s?.type === "sse") && s.url) out[name] = { url: s.url, ...(s.headers && Object.keys(s.headers).length ? { http_headers: s.headers } : {}) };
  }
  return out;
}

function developerInstructions(env) {
  // Optional shared instructions file (AIHOME_CODEX_INSTRUCTIONS, e.g. one
  // AGENTS.md every harness reads); off by default.
  const mine = (env.AIHOME_CODEX_INSTRUCTIONS || process.env.AIHOME_CODEX_INSTRUCTIONS || "").replace(/^~(?=\/|$)/, homedir());
  if (!mine || !existsSync(mine)) return null;
  const codexHome = env.CODEX_HOME || join(homedir(), ".codex");
  try {
    if (realpathSync(join(codexHome, "AGENTS.md")) === realpathSync(mine)) return null; // Codex loads it itself
  } catch {}
  try {
    return readFileSync(mine, "utf8");
  } catch {
    return null;
  }
}

// ── mode policy ──────────────────────────────────────────────────────────

const WORKSPACE_WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const READ_ONLY = { type: "readOnly", networkAccess: false };

export function policyFor(mode) {
  switch (mode) {
    case "plan":
      return { approvalPolicy: "on-request", sandbox: "read-only", sandboxPolicy: READ_ONLY, escalate: "decline", ask: true };
    case "auto":
    case "bypassPermissions":
      return { approvalPolicy: "never", sandbox: "workspace-write", sandboxPolicy: WORKSPACE_WRITE, escalate: "decline", ask: true };
    case "dontAsk":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: WORKSPACE_WRITE, escalate: "decline", ask: false };
    case "acceptEdits":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: WORKSPACE_WRITE, escalate: "ask", editsInCwd: true, ask: true };
    default:
      return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: WORKSPACE_WRITE, escalate: "ask", ask: true };
  }
}

// ── translation helpers ──────────────────────────────────────────────────

/** A unified diff's hunks as Edit pairs; null when it is not a unified diff. */
export function hunksOf(diff) {
  const lines = String(diff ?? "").split("\n");
  if (!lines.some((l) => l.startsWith("@@"))) return null;
  const edits = [];
  let cur = null;
  for (const l of lines) {
    if (l.startsWith("@@")) {
      cur = { old: [], new: [] };
      edits.push(cur);
    } else if (!cur || l.startsWith("---") || l.startsWith("+++") || l.startsWith("\\")) continue;
    else if (l.startsWith("-")) cur.old.push(l.slice(1));
    else if (l.startsWith("+")) cur.new.push(l.slice(1));
    else if (l.startsWith(" ") || l === "") {
      cur.old.push(l.slice(1));
      cur.new.push(l.slice(1));
    }
  }
  // A trailing "" from the final newline adds a phantom context line: trim matching tails.
  for (const e of edits) {
    while (e.old.length && e.new.length && e.old[e.old.length - 1] === "" && e.new[e.new.length - 1] === "") {
      e.old.pop();
      e.new.pop();
    }
  }
  return edits.map((e) => ({ old_string: e.old.join("\n"), new_string: e.new.join("\n") }));
}

/** One file change -> [toolName, input] that Conversation.tsx and PermissionCard.tsx render. */
export function fileChangeTool(change, cwd) {
  const p = String(change?.path ?? "");
  const file_path = p && !isAbsolute(p) ? resolvePath(cwd, p) : p;
  const kind = change?.kind?.type;
  const diff = String(change?.diff ?? "");
  if (kind === "add") {
    const h = hunksOf(diff);
    return ["Write", { file_path, content: h ? h.map((e) => e.new_string).join("\n") : diff }];
  }
  if (kind === "update") {
    const h = hunksOf(diff);
    const move = change.kind.move_path ? { move_path: change.kind.move_path } : {};
    if (h && h.length === 1) return ["Edit", { file_path, old_string: h[0].old_string, new_string: h[0].new_string, ...move }];
    if (h && h.length > 1) return ["MultiEdit", { file_path, edits: h, ...move }];
  }
  return ["ApplyPatch", { file_path, kind: kind ?? "unknown", diff }];
}

function mcpResultText(r) {
  if (!r) return "";
  const parts = Array.isArray(r.content) ? r.content.map((c) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : JSON.stringify(c))) : [];
  if (!parts.length && r.structuredContent != null) parts.push(JSON.stringify(r.structuredContent));
  return parts.join("\n");
}

function usageOf(b) {
  const cached = Number(b?.cachedInputTokens ?? 0);
  return {
    input_tokens: Math.max(0, Number(b?.inputTokens ?? 0) - cached),
    output_tokens: Number(b?.outputTokens ?? 0),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: Number(b?.cacheWriteInputTokens ?? 0),
  };
}

function addUsage(a, b) {
  for (const k of Object.keys(b)) a[k] = (a[k] ?? 0) + b[k];
  return a;
}

function inside(cwd, p) {
  const abs = isAbsolute(p) ? p : resolvePath(cwd, p);
  const root = cwd.endsWith(sep) ? cwd : cwd + sep;
  return abs === cwd || abs.startsWith(root);
}

function channel(onReturn) {
  const items = [];
  let waiter = null;
  let done = false;
  let error = null;
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  return {
    push(v) {
      if (done) return;
      items.push(v);
      wake();
    },
    end() {
      done = true;
      wake();
    },
    fail(e) {
      if (done) return;
      error = e;
      done = true;
      wake();
    },
    get done() {
      return done;
    },
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          while (!items.length && !done) await new Promise((r) => (waiter = r));
          if (items.length) return { value: items.shift(), done: false };
          if (error) {
            const e = error;
            error = null;
            throw e;
          }
          return { value: undefined, done: true };
        },
        return: async () => {
          onReturn?.();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

// ── the run ──────────────────────────────────────────────────────────────

/** @param {import("./index.mjs").OpenOpts} o */
export function open(o) {
  const env = o.env || process.env;
  const bin = codexBin(env);
  if (!bin) throw new Error("codex not found: set CODEX_BIN or put codex on PATH");
  const threads = readThreads();
  const sourceId = o.fork && o.resumeFrom ? o.resumeFrom : o.sessionId;
  const sourceThread = o.isNew ? null : threads[sourceId];
  if (!o.isNew && !sourceThread) throw new Error(`no Codex thread recorded for session ${sourceId}`);

  const log = o.log || (() => {});
  const sid = o.sessionId;
  const cwd = o.cwd;
  const tpath = transcriptPath(cwd, sid, env);
  if (o.fork && o.resumeFrom) copyTranscript(transcriptPath(cwd, o.resumeFrom, env), tpath, sid);
  let lastUuid = lastUuidOf(tpath);
  let version = null;

  let mode = o.mode || "default";
  let policy = policyFor(mode);
  let policyDirty = false; // a setMode since the thread's policy was last sent
  let threadId = null;
  let threadModel = null; // what the thread started on; setModel(null) returns here
  let model = pickModel(o.model);
  let modelDirty = false;
  let turn = null;
  let turnSeq = 0;
  let closed = false;
  let shuttingDown = false;
  const stderrTail = [];
  const approvals = new Map(); // request id -> AbortController
  const pending = new Map(); // our request id -> {res, rej, method}
  let nextReq = 1;

  const out = channel(() => close());

  const childEnv = { ...env };
  delete childEnv.ANTHROPIC_API_KEY;
  const child = spawn(bin, ["app-server"], { cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });

  function write(obj) {
    if (child.stdin.destroyed || !child.stdin.writable) return;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  }
  function request(method, params) {
    const rid = nextReq++;
    return new Promise((res, rej) => {
      pending.set(rid, { res, rej, method });
      write({ id: rid, method, params });
    });
  }
  const respond = (rid, result) => write({ id: rid, result });
  const respondError = (rid, code, message) => write({ id: rid, error: { code, message } });

  function fail(err) {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.rej(err);
    pending.clear();
    for (const a of approvals.values()) a.abort();
    approvals.clear();
    turn?.finish?.();
    out.fail(err);
    try {
      child.kill("SIGTERM");
    } catch {}
  }

  child.on("error", (e) => fail(new Error(`codex app-server failed to start: ${e.message}`)));
  child.on("exit", (code, signal) => {
    if (shuttingDown || closed) {
      closed = true;
      for (const p of pending.values()) p.rej(new Error("codex app-server exited"));
      pending.clear();
      out.end();
      return;
    }
    const tail = stderrTail.slice(-5).join(" | ");
    fail(new Error(`codex app-server exited unexpectedly (${signal || `code ${code}`})${tail ? `: ${tail}` : ""}`.slice(0, 500)));
  });
  child.stdin.on("error", () => {}); // EPIPE after a crash; the exit handler reports it

  createInterface({ input: child.stderr }).on("line", (line) => {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!clean) return;
    stderrTail.push(clean.slice(0, 300));
    if (stderrTail.length > 20) stderrTail.shift();
    log(`stderr: ${clean.slice(0, 300)}`);
  });

  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      log(`unparseable line from codex: ${line.slice(0, 200)}`);
      return;
    }
    if (m.method && m.id !== undefined && m.id !== null) onServerRequest(m);
    else if (m.method) onNotification(m.method, m.params || {});
    else if (m.id !== undefined) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.rej(Object.assign(new Error(`${p.method}: ${m.error.message ?? "error"}`), { code: m.error.code }));
      else p.res(m.result);
    }
  });

  // ── transcript + wire ──

  function line(type, message, extra = {}) {
    const uuid = randomUUID();
    const rec = { parentUuid: lastUuid, isSidechain: false, type, message, uuid, timestamp: new Date().toISOString(), userType: "external", entrypoint: "codex", cwd, sessionId: sid, ...(version ? { version } : {}), ...extra };
    try {
      mkdirSync(dirname(tpath), { recursive: true });
      appendFileSync(tpath, JSON.stringify(rec) + "\n");
    } catch (e) {
      log(`transcript write failed: ${e.message}`);
    }
    lastUuid = uuid;
    return uuid;
  }

  function emitAssistant(content, { usage = null, id: msgId = null, model: m = null } = {}) {
    const message = { id: msgId ?? callId(), type: "message", role: "assistant", model: m ?? model ?? threadModel, content, stop_reason: null, stop_sequence: null };
    if (usage) message.usage = usage;
    const uuid = line("assistant", message);
    out.push({ type: "assistant", message, parent_tool_use_id: null, uuid, session_id: sid });
  }

  function emitUser(content, extra = {}) {
    const message = { role: "user", content };
    const uuid = line("user", message, extra);
    out.push({ type: "user", message, parent_tool_use_id: null, uuid, session_id: sid });
  }

  const stream = (event) => out.push({ type: "stream_event", event, parent_tool_use_id: null, uuid: randomUUID(), session_id: sid });

  const callId = () => (turn ? `codex-${turn.key}-${turn.call}` : `codex-${randomUUID()}`);

  function toolUse(useId, name, input) {
    if (!turn || turn.tools.has(useId)) return;
    turn.tools.set(useId, { done: false, name });
    emitAssistant([{ type: "tool_use", id: useId, name, input }]);
  }

  function toolResult(useId, text, isError) {
    const t = turn?.tools.get(useId);
    if (!t || t.done) return;
    t.done = true;
    emitUser([{ type: "tool_result", tool_use_id: useId, content: String(text ?? ""), is_error: !!isError }]);
  }

  // ── notifications ──

  function onNotification(method, p) {
    if (p.threadId && threadId && p.threadId !== threadId) return; // another thread (a subagent)
    switch (method) {
      case "turn/started":
        if (turn && !turn.id) turn.id = p.turn?.id ?? null;
        return;
      case "item/started":
        return turn && itemStarted(p.item || {});
      case "item/completed":
        return turn && itemCompleted(p.item || {});
      case "item/agentMessage/delta":
        if (turn && p.delta) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: String(p.delta) } });
        return;
      case "item/fileChange/patchUpdated":
        if (turn && p.itemId) turn.items.set(p.itemId, { ...(turn.items.get(p.itemId) || { type: "fileChange", id: p.itemId }), changes: p.changes || [] });
        return;
      case "thread/tokenUsage/updated": {
        if (!turn) return;
        const total = p.tokenUsage?.total?.totalTokens;
        if (total != null && total === turn.lastTotal) return; // nothing new
        turn.lastTotal = total;
        const u = usageOf(p.tokenUsage?.last);
        addUsage(turn.usage, u);
        // Closes the call in progress: the hub keeps MAX(usage) per message id.
        emitAssistant([{ type: "thinking", thinking: "", signature: "" }], { usage: u });
        turn.call++;
        return;
      }
      case "model/rerouted":
        if (p.toModel) model = p.toModel;
        return;
      case "error":
        if (turn && p.error?.message && !p.willRetry) turn.error = p.error.message;
        return;
      case "serverRequest/resolved": {
        const a = approvals.get(p.requestId);
        if (a) a.abort();
        return;
      }
      case "turn/completed":
        if (turn && (!turn.id || !p.turn?.id || p.turn.id === turn.id)) finishTurn(p.turn || {});
        return;
      default:
        return;
    }
  }

  function itemStarted(item) {
    turn.items.set(item.id, item);
    switch (item.type) {
      case "agentMessage":
        stream({ type: "message_start", message: { id: callId(), type: "message", role: "assistant", model: model ?? threadModel, content: [] } });
        stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        return;
      case "commandExecution":
        return toolUse(item.id, "Bash", { command: item.command ?? "" });
      case "fileChange":
        (item.changes || []).forEach((c, i) => {
          const [name, input] = fileChangeTool(c, cwd);
          toolUse(`${item.id}#${i}`, name, input);
        });
        return;
      case "mcpToolCall":
        return toolUse(item.id, `mcp__${item.server}__${item.tool}`, item.arguments && typeof item.arguments === "object" ? item.arguments : { arguments: item.arguments });
      case "webSearch":
        if (item.query) toolUse(item.id, "WebSearch", { query: item.query });
        return;
      case "dynamicToolCall":
        return toolUse(item.id, item.namespace ? `${item.namespace}__${item.tool}` : String(item.tool), item.arguments && typeof item.arguments === "object" ? item.arguments : {});
      case "collabAgentToolCall":
        return toolUse(item.id, "Agent", { description: String(item.tool), prompt: item.prompt ?? "" });
      default:
        return;
    }
  }

  function itemCompleted(item) {
    const prev = turn.items.get(item.id);
    turn.items.set(item.id, item);
    switch (item.type) {
      case "agentMessage": {
        stream({ type: "content_block_stop", index: 0 });
        if (item.text) {
          emitAssistant([{ type: "text", text: item.text }]);
          turn.lastText = item.text;
        }
        return;
      }
      case "commandExecution": {
        toolUse(item.id, "Bash", { command: item.command ?? "" });
        const outText = item.aggregatedOutput ?? "";
        if (item.status === "declined") return toolResult(item.id, turn.denials.get(item.id) ?? "The user declined this command.", true);
        const bad = item.status === "failed" || (item.exitCode != null && item.exitCode !== 0);
        return toolResult(item.id, bad && item.exitCode != null ? `Exit code ${item.exitCode}\n${outText}` : outText, bad);
      }
      case "fileChange": {
        const changes = item.changes?.length ? item.changes : prev?.changes || [];
        changes.forEach((c, i) => {
          const [name, input] = fileChangeTool(c, cwd);
          const useId = `${item.id}#${i}`;
          toolUse(useId, name, input);
          if (item.status === "declined") toolResult(useId, turn.denials.get(item.id) ?? "The user declined this change.", true);
          else if (item.status === "failed") toolResult(useId, `Patch failed for ${input.file_path}`, true);
          else toolResult(useId, `${name === "Write" ? "Created" : name === "ApplyPatch" && c?.kind?.type === "delete" ? "Deleted" : "Updated"} ${input.file_path}`, false);
        });
        return;
      }
      case "mcpToolCall": {
        toolUse(item.id, `mcp__${item.server}__${item.tool}`, item.arguments && typeof item.arguments === "object" ? item.arguments : { arguments: item.arguments });
        if (item.error) return toolResult(item.id, item.error.message ?? "MCP tool failed", true);
        return toolResult(item.id, mcpResultText(item.result), item.status === "failed" || !!item.result?.isError);
      }
      case "webSearch": {
        const q = item.query || item.action?.query || (item.action?.queries || []).join(" | ") || item.action?.url || "";
        toolUse(item.id, "WebSearch", { query: q });
        const n = Array.isArray(item.results) ? item.results.length : null;
        return toolResult(item.id, n == null ? "Search done." : `${n} results`, false);
      }
      case "dynamicToolCall": {
        const name = item.namespace ? `${item.namespace}__${item.tool}` : String(item.tool);
        toolUse(item.id, name, item.arguments && typeof item.arguments === "object" ? item.arguments : {});
        const text = (item.contentItems || []).map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c))).join("\n");
        return toolResult(item.id, text, item.success === false || item.status === "failed");
      }
      case "collabAgentToolCall":
        toolUse(item.id, "Agent", { description: String(item.tool), prompt: item.prompt ?? "" });
        return toolResult(item.id, `${item.status}`, item.status === "failed");
      default:
        return;
    }
  }

  function finishTurn(t) {
    if (!turn || turn.finished) return;
    turn.finished = true;
    const status = t.status || "completed";
    // Anything still open (a declined command Codex never completed, an interrupt) gets a result.
    for (const [useId, info] of turn.tools) if (!info.done) toolResult(useId, turn.denials.get(useId.split("#")[0]) ?? `(no result: turn ${status})`, true);
    const errMsg = t.error?.message || turn.error;
    if (status === "failed" && errMsg) {
      emitAssistant([{ type: "text", text: `Codex error: ${errMsg}` }], { id: `codex-err-${randomUUID()}`, model: "<synthetic>" });
    }
    const ok = status === "completed";
    out.push({
      type: "result",
      subtype: ok ? "success" : "error_during_execution",
      is_error: !ok,
      duration_ms: t.durationMs ?? Date.now() - turn.startedAt,
      duration_api_ms: t.durationMs ?? Date.now() - turn.startedAt,
      num_turns: Math.max(1, turn.call),
      result: ok ? turn.lastText : errMsg || status,
      session_id: sid,
      total_cost_usd: null, // Codex reports no price; the hub prices by model and has none for OpenAI
      usage: turn.usage,
      permission_denials: [],
      uuid: randomUUID(),
    });
    const f = turn.finish;
    turn = null;
    f?.();
  }

  // ── server requests ──

  async function onServerRequest(m) {
    const rid = m.id;
    const p = m.params || {};
    try {
      let result;
      switch (m.method) {
        case "item/commandExecution/requestApproval":
          result = await approveCommand(rid, p);
          break;
        case "item/fileChange/requestApproval":
          result = await approveFileChange(rid, p);
          break;
        case "item/permissions/requestApproval":
          result = await approvePermissions(rid, p);
          break;
        case "item/tool/requestUserInput":
          result = await askUser(rid, p);
          break;
        case "mcpServer/elicitation/request":
          result = await elicit(rid, p);
          break;
        default:
          log(`declined unhandled server request ${m.method}`);
          respondError(rid, -32601, `ai-home does not handle ${m.method}`);
          return;
      }
      respond(rid, result);
    } catch (e) {
      respondError(rid, -32603, `ai-home: ${String(e?.message ?? e).slice(0, 200)}`);
    } finally {
      approvals.delete(rid);
    }
  }

  /** canUseTool with an abort signal tied to this request; resolves {behavior, …}. */
  function ask(rid, toolName, input, ctx) {
    const ac = new AbortController();
    approvals.set(rid, ac);
    return o.canUseTool(toolName, input, { ...ctx, signal: ac.signal });
  }

  const SESSION_SUGGESTION = [{ type: "codexSession", decision: "acceptForSession" }];

  async function approveCommand(rid, p) {
    const command = p.command ?? "";
    if (turn && p.itemId && p.kind !== "writeStdin") toolUse(p.itemId, "Bash", { command });
    if (policy.escalate === "decline") {
      if (turn) turn.denials.set(p.itemId, `Declined: ${mode} mode does not allow commands that need approval.`);
      return { decision: "decline" };
    }
    const input = p.kind === "writeStdin" ? { command, description: "input to a running command" } : { command };
    const r = await ask(rid, "Bash", input, {
      title: p.kind === "writeStdin" ? "Send input to a running command?" : null,
      description: p.reason ?? null,
      decisionReason: p.networkApprovalContext ? `network: ${JSON.stringify(p.networkApprovalContext)}` : null,
      blockedPath: p.cwd && !inside(cwd, p.cwd) ? p.cwd : null,
      toolUseID: p.itemId ?? null,
      suggestions: SESSION_SUGGESTION,
    });
    if (r?.behavior === "allow") return { decision: r.always ? "acceptForSession" : "accept" };
    if (turn) turn.denials.set(p.itemId, `The user declined this command${r?.message ? `: ${r.message}` : "."}`);
    return { decision: "decline" };
  }

  async function approveFileChange(rid, p) {
    const changes = turn?.items.get(p.itemId)?.changes || [];
    const decline = (why) => {
      if (turn) turn.denials.set(p.itemId, why);
      return { decision: "decline" };
    };
    if (policy.escalate === "decline") return decline(`Declined: ${mode} mode does not allow file changes that need approval.`);
    if (policy.editsInCwd && changes.length && !p.grantRoot && changes.every((c) => inside(cwd, String(c.path ?? "")))) return { decision: "accept" };
    const [name, input] = changes.length ? fileChangeTool(changes[0], cwd) : ["Edit", { file_path: p.grantRoot ?? "(files)", old_string: "", new_string: "" }];
    const more = changes.slice(1).map((c) => c.path);
    const desc = [p.reason, more.length ? `Also changes: ${more.join(", ")}` : null].filter(Boolean).join("\n") || null;
    const r = await ask(rid, name, input, { description: desc, blockedPath: p.grantRoot ?? null, toolUseID: p.itemId ?? null, suggestions: SESSION_SUGGESTION });
    if (r?.behavior === "allow") return { decision: r.always ? "acceptForSession" : "accept" };
    return decline(`The user declined this change${r?.message ? `: ${r.message}` : "."}`);
  }

  async function approvePermissions(rid, p) {
    const none = { permissions: {}, scope: "turn" };
    if (policy.escalate === "decline") return none;
    const r = await ask(rid, "RequestPermissions", { reason: p.reason ?? "", cwd: p.cwd, permissions: p.permissions }, { title: "Codex asks for more access", description: p.reason ?? null, suggestions: SESSION_SUGGESTION });
    if (r?.behavior !== "allow") return none;
    const granted = {};
    if (p.permissions?.network) granted.network = p.permissions.network;
    if (p.permissions?.fileSystem) granted.fileSystem = p.permissions.fileSystem;
    return { permissions: granted, scope: r.always ? "session" : "turn" };
  }

  async function askUser(rid, p) {
    if (!policy.ask) return { answers: {} };
    const qs = p.questions || [];
    const input = { questions: qs.map((q) => ({ question: q.question, header: q.header, multiSelect: false, options: (q.options || []).map((x) => ({ label: x.label, description: x.description })) })) };
    const r = await ask(rid, "AskUserQuestion", input, { toolUseID: p.itemId ?? null });
    if (r?.behavior !== "allow") return { answers: {} };
    const given = r.updatedInput?.answers || {};
    const answers = {};
    for (const q of qs) if (given[q.question] != null) answers[q.id] = { answers: [String(given[q.question])] };
    return { answers };
  }

  async function elicit(rid, p) {
    const decline = { action: "decline", content: null, _meta: null };
    if (!policy.ask || p.mode === "url") return decline;
    // An approval for an MCP tool call names the call in progress on that server, if any.
    const call = turn ? [...turn.items.values()].reverse().find((i) => i.type === "mcpToolCall" && i.server === p.serverName && i.status === "inProgress") : null;
    const toolName = call ? `mcp__${call.server}__${call.tool}` : `mcp__${p.serverName}`;
    const input = call?.arguments && typeof call.arguments === "object" ? call.arguments : { message: p.message ?? "" };
    const r = await ask(rid, toolName, input, { title: p.message ?? null, description: `${p.serverName} asks`, toolUseID: call?.id ?? null });
    if (r?.behavior !== "allow") return decline;
    // Fill what a yes can fill: booleans true, declared defaults, first enum value.
    const content = {};
    for (const [k, s] of Object.entries(p.requestedSchema?.properties || {})) {
      if (s?.default !== undefined) content[k] = s.default;
      else if (s?.type === "boolean") content[k] = true;
      else if (Array.isArray(s?.enum) && s.enum.length) content[k] = s.enum[0];
    }
    return { action: "accept", content, _meta: null };
  }

  // ── turns ──

  function codexInput(content) {
    if (typeof content === "string") return [{ type: "text", text: content, text_elements: [] }];
    const items = [];
    (Array.isArray(content) ? content : []).forEach((b, i) => {
      if (b?.type === "text") items.push({ type: "text", text: String(b.text ?? ""), text_elements: [] });
      else if (b?.type === "image" && b.source?.type === "base64") {
        // UserInput `localImage` takes a path; the host already keeps uploads under cwd.
        const ext = String(b.source.media_type || "image/png").split("/")[1] || "png";
        const dir = join(cwd, ".ai-home-uploads", sid.slice(0, 8));
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `image-${Date.now()}-${i}.${ext}`);
        writeFileSync(path, Buffer.from(String(b.source.data || ""), "base64"));
        items.push({ type: "localImage", path });
      }
    });
    return items.length ? items : [{ type: "text", text: "", text_elements: [] }];
  }

  async function runTurn(msg) {
    const content = msg?.message?.content ?? "";
    line("user", { role: "user", content }, { origin: msg?.origin ?? { kind: "human" }, permissionMode: mode });
    const done = new Promise((r) => {
      turn = { key: `t${++turnSeq}-${randomUUID().slice(0, 8)}`, id: null, call: 0, startedAt: Date.now(), usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, tools: new Map(), items: new Map(), denials: new Map(), lastText: "", lastTotal: null, error: null, finished: false, finish: r };
    });
    const params = { threadId, input: codexInput(content) };
    if (policyDirty) {
      params.approvalPolicy = policy.approvalPolicy;
      params.sandboxPolicy = policy.sandboxPolicy;
      policyDirty = false;
    }
    if (modelDirty) {
      params.model = model ?? threadModel;
      modelDirty = false;
    }
    const mine = turn;
    try {
      const r = await request("turn/start", params);
      if (mine && !mine.id) mine.id = r?.turn?.id ?? null;
    } catch (e) {
      if (closed) return;
      if (turn === mine) {
        turn.error = String(e?.message ?? e);
        finishTurn({ status: "failed" });
      }
    }
    await done;
  }

  async function main() {
    const init = await request("initialize", { clientInfo: CLIENT, capabilities: { experimentalApi: false, requestAttestation: false } });
    version = /\/(\d+\.\d+\.\d+)/.exec(init?.userAgent ?? "")?.[1] ?? null;
    if (version) version = `codex-${version}`;
    write({ method: "initialized" });

    const common = { cwd, approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox };
    if (pickModel(o.model)) common.model = pickModel(o.model);
    // An app's session: its own prompt only (its CODEX_HOME holds the same
    // AGENTS.md and only its MCP servers; agent/apps.mjs).
    const dev = o.app ? o.app.systemPrompt : composeInstructions(developerInstructions(env), o.settings);
    if (dev) common.developerInstructions = dev;
    // Settings MCP servers for this session only (config overrides; ~/.codex untouched).
    const mcp = o.app ? {} : codexMcpConfig(o.settings?.mcpServers);
    if (Object.keys(mcp).length) common.config = { mcp_servers: mcp };
    let r;
    if (o.isNew) r = await request("thread/start", common);
    else if (o.fork) r = await request("thread/fork", { threadId: sourceThread, ...common, excludeTurns: true });
    else r = await request("thread/resume", { threadId: sourceThread, ...common, excludeTurns: true });
    threadId = r?.thread?.id;
    if (!threadId) throw new Error("codex returned no thread id");
    threadModel = r.model ?? r.thread?.model ?? null;
    if (!model) model = threadModel;
    if (o.isNew || o.fork) saveThread(sid, threadId);
    log(`thread ${threadId} (${o.isNew ? "new" : o.fork ? `fork of ${sourceThread}` : "resumed"}), model ${model}`);

    out.push({ type: "system", subtype: "init", session_id: sid, model, permissionMode: mode, cwd, slash_commands: [], tools: [], mcp_servers: [], apiKeySource: "none", uuid: randomUUID() });

    for await (const m of o.input) {
      if (closed) break;
      await runTurn(m);
      if (closed) break;
    }
  }

  main()
    .then(() => shutdown())
    .catch((e) => fail(e instanceof Error ? e : new Error(String(e))));

  function shutdown() {
    if (closed) return;
    shuttingDown = true;
    try {
      child.stdin.end();
    } catch {}
    const t = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, 2000);
    t.unref?.();
  }

  function close() {
    if (closed) return;
    shuttingDown = true;
    closed = true;
    for (const a of approvals.values()) a.abort();
    approvals.clear();
    for (const p of pending.values()) p.rej(new Error("closed"));
    pending.clear();
    turn?.finish?.();
    out.end();
    try {
      child.kill("SIGTERM");
    } catch {}
  }

  return {
    [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
    interrupt: async () => {
      if (!turn || !threadId || closed) return;
      const turnId = turn.id;
      if (!turnId) return;
      await request("turn/interrupt", { threadId, turnId });
    },
    setMode: async (m) => {
      mode = m || "default";
      policy = policyFor(mode);
      policyDirty = true;
    },
    setModel: async (m) => {
      model = pickModel(m) || threadModel;
      modelDirty = true;
    },
    supportedModels: async () => {
      const list = [];
      let cursor = null;
      for (let page = 0; page < 5; page++) {
        const r = await request("model/list", cursor ? { cursor } : {});
        for (const x of r?.data || []) if (!x.hidden) list.push({ value: x.model || x.id, name: x.displayName || x.model || x.id, resolved: x.model || null });
        cursor = r?.nextCursor;
        if (!cursor) break;
      }
      return list;
    },
    close,
  };
}
