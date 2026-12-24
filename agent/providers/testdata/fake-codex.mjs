#!/usr/bin/env node
// A stand-in for `codex app-server` (JSON-RPC over stdio, JSONL) for
// ../codex.test.mjs. Speaks the slice of the v2 protocol the provider uses and
// appends every message it receives to $FAKE_CODEX_LOG.
//
// One turn = a streamed agent message, one model call's token usage, a command
// execution that asks for approval, a second call's usage, a final answer and
// turn/completed. FAKE_CODEX_CRASH=1 exits mid-turn instead.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") {
  process.stderr.write("fake-codex: only app-server\n");
  process.exit(2);
}

const LOG = process.env.FAKE_CODEX_LOG;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const note = (o) => LOG && appendFileSync(LOG, JSON.stringify(o) + "\n");

let threadId = null;
let turnN = 0;
let srvReq = 1000;
const waiting = new Map(); // our request id -> resolve
let activeTurn = null;
let interrupted = false;

const thread = (id) => ({ id, sessionId: id, forkedFromId: null, parentThreadId: null, preview: "", ephemeral: false, modelProvider: "openai", model: "gpt-fake", status: { type: "idle" }, cwd: process.cwd(), turns: [] });
const threadResp = (id) => ({ thread: thread(id), model: "gpt-fake", modelProvider: "openai", serviceTier: null, disabledPluginIds: [], cwd: process.cwd(), instructionSources: [], approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, reasoningEffort: null });
const usage = (i, c, o) => ({ totalTokens: i + o, inputTokens: i, cachedInputTokens: c, cacheWriteInputTokens: 0, outputTokens: o, reasoningOutputTokens: 0 });
let total = { i: 0, c: 0, o: 0 };
function tokens(i, c, o) {
  total = { i: total.i + i, c: total.c + c, o: total.o + o };
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId: activeTurn, tokenUsage: { total: usage(total.i, total.c, total.o), last: usage(i, c, o), modelContextWindow: 400000 } } });
}
const serverRequest = (method, params) =>
  new Promise((res) => {
    const id = srvReq++;
    waiting.set(id, res);
    send({ id, method, params });
  });

async function runTurn(turnId, text) {
  activeTurn = turnId;
  send({ method: "turn/started", params: { threadId, turn: { id: turnId, items: [], status: "inProgress" } } });
  if (process.env.FAKE_CODEX_CRASH) {
    process.stderr.write("fake-codex: boom\n");
    process.exit(3);
  }
  const m1 = `msg-${turnId}-1`;
  send({ method: "item/started", params: { threadId, turnId, item: { type: "agentMessage", id: m1, text: "", phase: null }, startedAtMs: Date.now() } });
  for (const d of ["Let me ", "check."]) send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: m1, delta: d } });
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: m1, text: "Let me check.", phase: "commentary" }, completedAtMs: Date.now() } });
  tokens(1000, 800, 50);

  const cmd = `cmd-${turnId}`;
  const command = "ls -la /etc";
  // Approval first, then the item (Codex asks before it runs the command).
  const r = await serverRequest("item/commandExecution/requestApproval", { kind: "command", threadId, turnId, itemId: cmd, startedAtMs: Date.now(), environmentId: null, reason: "needs to read outside the workspace", command, cwd: "/etc" });
  note({ approvalDecision: r });
  if (interrupted) return complete(turnId, "interrupted");
  if (r?.result?.decision === "accept" || r?.result?.decision === "acceptForSession") {
    send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution", id: cmd, command, cwd: "/etc", processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }, startedAtMs: Date.now() } });
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "commandExecution", id: cmd, command, cwd: "/etc", processId: null, source: "agent", status: "completed", commandActions: [], aggregatedOutput: "hosts\npasswd\n", exitCode: 0, durationMs: 5 }, completedAtMs: Date.now() } });
  } else {
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "commandExecution", id: cmd, command, cwd: "/etc", processId: null, source: "agent", status: "declined", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }, completedAtMs: Date.now() } });
  }
  const m2 = `msg-${turnId}-2`;
  send({ method: "item/started", params: { threadId, turnId, item: { type: "agentMessage", id: m2, text: "", phase: null }, startedAtMs: Date.now() } });
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: m2, delta: `Done: ${text}` } });
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: m2, text: `Done: ${text}`, phase: "final_answer" }, completedAtMs: Date.now() } });
  tokens(1200, 1000, 30);
  complete(turnId, "completed");
}

function complete(turnId, status) {
  activeTurn = null;
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, items: [], status, error: null, startedAt: null, completedAt: null, durationMs: 42 } } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  note(m);
  if (m.id !== undefined && !m.method) {
    const res = waiting.get(m.id);
    waiting.delete(m.id);
    res?.(m);
    return;
  }
  const p = m.params || {};
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { userAgent: "ai-home/0.175.0 (fake)", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "linux" } });
    case "initialized":
      return;
    case "thread/start":
      threadId = "thr-new-1";
      return send({ id: m.id, result: threadResp(threadId) });
    case "thread/resume":
      threadId = p.threadId;
      return send({ id: m.id, result: threadResp(threadId) });
    case "thread/fork":
      threadId = `${p.threadId}-fork`;
      return send({ id: m.id, result: threadResp(threadId) });
    case "model/list":
      return send({ id: m.id, result: { data: [{ id: "gpt-fake", model: "gpt-fake", displayName: "GPT Fake", hidden: false }, { id: "gpt-hidden", model: "gpt-hidden", displayName: "Hidden", hidden: true }], nextCursor: null } });
    case "turn/start": {
      const turnId = `turn-${++turnN}`;
      send({ id: m.id, result: { turn: { id: turnId, items: [], status: "inProgress", error: null } } });
      const text = (p.input || []).filter((i) => i.type === "text").map((i) => i.text).join(" ");
      runTurn(turnId, text);
      return;
    }
    case "turn/interrupt":
      interrupted = true;
      send({ id: m.id, result: {} });
      for (const [id, res] of waiting) {
        waiting.delete(id);
        send({ method: "serverRequest/resolved", params: { threadId, requestId: id } });
        res(null);
      }
      return;
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `fake: no ${m.method}` } });
  }
});
