// node --test agent/providers/codex.test.mjs
//
// Drives the Codex provider against testdata/fake-codex.mjs (a scripted
// `codex app-server`) and checks the wire messages, the approval round-trip,
// the hub session -> thread map and the archived transcript lines.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const FAKE = fileURLToPath(new URL("./testdata/fake-codex.mjs", import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), "codex-provider-test-"));
const CWD = join(HOME, "projects");
const LOG = join(HOME, "fake-codex.log");

// Everything the provider touches lives under the temp HOME.
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
process.env.CODEX_BIN = FAKE;
// Bun's os.homedir() ignores a runtime $HOME change, so under `bun test` the
// provider wrote its fake transcripts into the real ~/.claude/projects and the
// agent archived them as live sessions ("hello", "one", "stop me": #594).
if (homedir() !== HOME) throw new Error(`run this with node --test: homedir() is ${homedir()}, not the temp HOME`);

const codex = await import("./codex.mjs");

before(() => {
  chmodSync(FAKE, 0o755);
  mkdirSync(CWD, { recursive: true });
  mkdirSync(join(HOME, ".claude"), { recursive: true });
  writeFileSync(join(HOME, ".claude", "AGENTS.md"), "# house rules for test\n");
  process.env.AIHOME_CODEX_INSTRUCTIONS = join(HOME, ".claude", "AGENTS.md");
});

function inputQueue() {
  const items = [];
  let wake = null;
  let ended = false;
  return {
    push(text) {
      items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, origin: { kind: "human" } });
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!items.length && !ended) await new Promise((r) => (wake = r));
        if (items.length) yield items.shift();
        else return;
      }
    },
  };
}

function received() {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Run one session: send `prompts` one turn at a time, answer approvals with `answer`, collect the wire. */
async function session({ sessionId, isNew = true, fork = false, resumeFrom = null, mode = "default", prompts = ["hello"], answer = { behavior: "allow" }, env = {} }) {
  writeFileSync(LOG, "");
  const input = inputQueue();
  const perms = [];
  const wire = [];
  const run = codex.open({
    sessionId,
    isNew,
    fork,
    resumeFrom,
    mode,
    model: null,
    cwd: CWD,
    env: { ...process.env, FAKE_CODEX_LOG: LOG, ...env },
    input,
    canUseTool: async (toolName, inp, ctx) => {
      perms.push({ toolName, input: inp, ctx });
      return answer;
    },
    log: () => {},
  });
  let i = 0;
  input.push(prompts[i++]);
  let error = null;
  try {
    for await (const m of run) {
      wire.push(m);
      if (m.type === "result") {
        if (i < prompts.length) input.push(prompts[i++]);
        else input.end();
      }
    }
  } catch (e) {
    error = e;
  }
  return { run, wire, perms, error };
}

test("new session: wire, approval round-trip, thread map, transcript", async () => {
  const sid = randomUUID();
  const { wire, perms, error } = await session({ sessionId: sid });
  assert.equal(error, null);

  // system/init first, with the hub's id and the bare model.
  assert.equal(wire[0].type, "system");
  assert.equal(wire[0].subtype, "init");
  assert.equal(wire[0].session_id, sid);
  assert.equal(wire[0].model, "gpt-fake");
  assert.equal(wire[0].permissionMode, "default");

  // Text deltas as the UI reads them.
  const deltas = wire.filter((m) => m.type === "stream_event" && m.event.type === "content_block_delta").map((m) => m.event.delta);
  assert.deepEqual(deltas.slice(0, 2), [{ type: "text_delta", text: "Let me " }, { type: "text_delta", text: "check." }]);
  assert.ok(wire.some((m) => m.type === "stream_event" && m.event.type === "content_block_start" && m.event.content_block.type === "text"));

  const assistants = wire.filter((m) => m.type === "assistant");
  const texts = assistants.flatMap((m) => m.message.content.filter((b) => b.type === "text").map((b) => b.text));
  assert.deepEqual(texts, ["Let me check.", "Done: hello"]);
  for (const a of assistants) {
    assert.equal(typeof a.uuid, "string");
    assert.equal(typeof a.message.id, "string");
    assert.equal(a.session_id, sid);
  }

  // Command -> Bash tool_use + tool_result.
  const tu = assistants.flatMap((m) => m.message.content).find((b) => b.type === "tool_use");
  assert.equal(tu.name, "Bash");
  assert.equal(tu.input.command, "ls -la /etc");
  const tr = wire.filter((m) => m.type === "user").flatMap((m) => m.message.content).find((b) => b.type === "tool_result");
  assert.equal(tr.tool_use_id, tu.id);
  assert.equal(tr.content, "hosts\npasswd\n");
  assert.equal(tr.is_error, false);

  // The approval reached canUseTool as a Bash card and went back as "accept".
  assert.equal(perms.length, 1);
  assert.equal(perms[0].toolName, "Bash");
  assert.equal(perms[0].input.command, "ls -la /etc");
  assert.equal(perms[0].ctx.description, "needs to read outside the workspace");
  assert.equal(perms[0].ctx.blockedPath, "/etc");
  const got = received();
  assert.deepEqual(got.find((m) => m.approvalDecision).approvalDecision.result, { decision: "accept" });

  // What the provider sent: initialize, then thread/start with the mode's policy and AGENTS.md.
  const start = got.find((m) => m.method === "thread/start");
  assert.equal(start.params.approvalPolicy, "on-request");
  assert.equal(start.params.sandbox, "workspace-write");
  assert.equal(start.params.cwd, CWD);
  assert.equal(start.params.developerInstructions, "# house rules for test\n");
  assert.ok(got.findIndex((m) => m.method === "initialize") < got.findIndex((m) => m.method === "initialized"));
  const ts = got.find((m) => m.method === "turn/start");
  assert.deepEqual(ts.params.input, [{ type: "text", text: "hello", text_elements: [] }]);

  // Usage: one message per model call, input excludes cached tokens.
  const usageMsgs = assistants.filter((m) => m.message.usage);
  assert.equal(usageMsgs.length, 2);
  assert.deepEqual(usageMsgs[0].message.usage, { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 });
  assert.equal(new Set(usageMsgs.map((m) => m.message.id)).size, 2);
  // The first call's text shares its message id with its usage message.
  const firstText = assistants.find((m) => m.message.content[0]?.text === "Let me check.");
  assert.equal(firstText.message.id, usageMsgs[0].message.id);

  // result
  const result = wire.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.subtype, "success");
  assert.equal(result.is_error, false);
  assert.equal(result.duration_ms, 42);
  assert.equal(result.num_turns, 2);
  assert.deepEqual(result.usage, { input_tokens: 400, output_tokens: 80, cache_read_input_tokens: 1800, cache_creation_input_tokens: 0 });

  // Thread map.
  assert.equal(codex.readThreads()[sid], "thr-new-1");
  assert.equal(codex.owns(sid), true);
  assert.equal(codex.owns(randomUUID()), false);

  // Transcript: Claude-shaped lines, entrypoint codex, the human prompt first, a parent chain.
  const tpath = join(HOME, ".claude", "projects", CWD.replace(/[^A-Za-z0-9]/g, "-"), `${sid}.jsonl`);
  const lines = readFileSync(tpath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "user");
  assert.equal(lines[0].message.content, "hello");
  assert.equal(lines[0].parentUuid, null);
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    assert.equal(l.entrypoint, "codex");
    assert.equal(l.sessionId, sid);
    assert.equal(l.cwd, CWD);
    assert.equal(l.version, "codex-0.175.0");
    assert.ok(typeof l.timestamp === "string" && typeof l.uuid === "string");
    if (k) assert.equal(l.parentUuid, lines[k - 1].uuid);
  }
  // Every wire assistant/user message is a transcript line with the same uuid.
  const lineUuids = new Set(lines.map((l) => l.uuid));
  for (const m of wire.filter((m) => m.type === "assistant" || m.type === "user")) assert.ok(lineUuids.has(m.uuid));
  assert.ok(lines.some((l) => l.type === "user" && Array.isArray(l.message.content) && l.message.content[0].type === "tool_result"));
  assert.ok(lines.some((l) => l.type === "assistant" && l.message.usage?.cache_read_input_tokens === 800 && l.message.model === "gpt-fake"));

  // Resume: thread/resume with the mapped id; a deny goes back as "decline" and the result is an error row.
  const r2 = await session({ sessionId: sid, isNew: false, prompts: ["again"], answer: { behavior: "deny", message: "not now" } });
  assert.equal(r2.error, null);
  const got2 = received();
  assert.equal(got2.find((m) => m.method === "thread/resume").params.threadId, "thr-new-1");
  assert.deepEqual(got2.find((m) => m.approvalDecision).approvalDecision.result, { decision: "decline" });
  const tr2 = r2.wire.filter((m) => m.type === "user").flatMap((m) => m.message.content).find((b) => b.type === "tool_result");
  assert.equal(tr2.is_error, true);
  assert.match(tr2.content, /declined.*not now/);
  // The resumed transcript continues the parent chain.
  const lines2 = readFileSync(tpath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines2[lines.length].parentUuid, lines.at(-1).uuid);
  assert.equal(lines2[lines.length].message.content, "again");

  // Fork: thread/fork from the source's thread, mapped under the new id, history copied.
  const fid = randomUUID();
  const r3 = await session({ sessionId: fid, isNew: false, fork: true, resumeFrom: sid, prompts: ["fork"] });
  assert.equal(r3.error, null);
  assert.equal(received().find((m) => m.method === "thread/fork").params.threadId, "thr-new-1");
  assert.equal(codex.readThreads()[fid], "thr-new-1-fork");
  const flines = readFileSync(join(HOME, ".claude", "projects", CWD.replace(/[^A-Za-z0-9]/g, "-"), `${fid}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(flines[0].message.content, "hello");
  assert.ok(flines.every((l) => l.sessionId === fid));
});

test("modes: dontAsk declines without asking; plan starts read-only", async () => {
  const { perms, wire } = await session({ sessionId: randomUUID(), mode: "dontAsk" });
  assert.equal(perms.length, 0);
  assert.deepEqual(received().find((m) => m.approvalDecision).approvalDecision.result, { decision: "decline" });
  assert.equal(wire.at(-1).subtype, "success");

  await session({ sessionId: randomUUID(), mode: "plan" });
  const start = received().find((m) => m.method === "thread/start");
  assert.equal(start.params.sandbox, "read-only");

  await session({ sessionId: randomUUID(), mode: "bypassPermissions" });
  const s2 = received().find((m) => m.method === "thread/start");
  assert.equal(s2.params.approvalPolicy, "never");
  assert.equal(s2.params.sandbox, "workspace-write");
});

test("setMode and setModel ride on the next turn/start; supportedModels hides hidden models", async () => {
  writeFileSync(LOG, "");
  const input = inputQueue();
  const run = codex.open({ sessionId: randomUUID(), isNew: true, fork: false, resumeFrom: null, mode: "default", model: null, cwd: CWD, env: { ...process.env, FAKE_CODEX_LOG: LOG }, input, canUseTool: async () => ({ behavior: "allow" }), log: () => {} });
  let results = 0;
  for await (const m of run) {
    if (m.type === "system") {
      assert.deepEqual(await run.supportedModels(), [{ value: "gpt-fake", name: "GPT Fake", resolved: "gpt-fake" }]);
      await run.setMode("plan");
      await run.setModel("gpt-other");
      input.push("one"); // after the change: a turn already queued keeps the policy it started with
    }
    if (m.type === "result" && ++results === 1) input.push("two");
    else if (m.type === "result") input.end();
  }
  const starts = received().filter((m) => m.method === "turn/start");
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0].params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(starts[0].params.model, "gpt-other");
  assert.equal(starts[1].params.sandboxPolicy, undefined);
});

test("interrupt during a pending approval: card cancelled, turn ends interrupted", async () => {
  writeFileSync(LOG, "");
  const input = inputQueue();
  let run;
  let cancelled = false;
  run = codex.open({
    sessionId: randomUUID(), isNew: true, fork: false, resumeFrom: null, mode: "default", model: null, cwd: CWD, env: { ...process.env, FAKE_CODEX_LOG: LOG }, input,
    canUseTool: (toolName, inp, ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          cancelled = true;
          resolve({ behavior: "deny", message: "cancelled" });
        });
        setTimeout(() => run.interrupt(), 10);
      }),
    log: () => {},
  });
  input.push("stop me");
  const wire = [];
  for await (const m of run) {
    wire.push(m);
    if (m.type === "result") input.end();
  }
  assert.equal(cancelled, true);
  assert.ok(received().some((m) => m.method === "turn/interrupt" && m.params.turnId === "turn-1"));
  const result = wire.at(-1);
  assert.equal(result.subtype, "error_during_execution");
  // The Bash call opened by the approval still gets a result row.
  const tr = wire.filter((m) => m.type === "user").flatMap((m) => m.message.content).find((b) => b.type === "tool_result");
  assert.equal(tr.is_error, true);
});

test("a crashed app-server ends the iterator with an error", async () => {
  const { error, wire } = await session({ sessionId: randomUUID(), env: { FAKE_CODEX_CRASH: "1" } });
  assert.ok(error, "expected an error");
  assert.match(error.message, /exited unexpectedly \(code 3\).*boom/);
  assert.doesNotMatch(error.message, /interrupt/i); // host.mjs treats /interrupt/ as a quiet stop
  assert.equal(wire[0].subtype, "init");
});

test("resume of an unknown session throws at open; missing binary is unavailable", () => {
  assert.throws(() => codex.open({ sessionId: randomUUID(), isNew: false, fork: false, resumeFrom: null, mode: "default", model: null, cwd: CWD, env: process.env, input: inputQueue(), canUseTool: async () => ({}), log: () => {} }), /no Codex thread/);
  assert.equal(codex.codexBin({ CODEX_BIN: join(HOME, "nope") }), null);
  // With no PATH hit it falls back to the agent's bundled copy, if installed.
  const bundled = fileURLToPath(new URL("../node_modules/.bin/codex", import.meta.url));
  assert.equal(codex.codexBin({ PATH: join(HOME, "empty") }), existsSync(bundled) ? bundled : null);
  assert.equal(codex.available(), true);
});

test("file changes render as Edit / MultiEdit / Write", () => {
  const diff = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n";
  assert.deepEqual(codex.fileChangeTool({ path: "x.txt", kind: { type: "update", move_path: null }, diff }, CWD), ["Edit", { file_path: join(CWD, "x.txt"), old_string: "a\nb\nc", new_string: "a\nB\nc" }]);
  const two = diff + "@@ -10,2 +10,2 @@\n-y\n+Y\n z\n";
  assert.equal(codex.fileChangeTool({ path: "/abs/x", kind: { type: "update", move_path: null }, diff: two }, CWD)[0], "MultiEdit");
  assert.deepEqual(codex.fileChangeTool({ path: "/abs/new", kind: { type: "add" }, diff: "hello\n" }, CWD), ["Write", { file_path: "/abs/new", content: "hello\n" }]);
  assert.equal(codex.fileChangeTool({ path: "/abs/gone", kind: { type: "delete" }, diff: "" }, CWD)[0], "ApplyPatch");
});
