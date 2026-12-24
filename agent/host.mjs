// Hosts agent sessions for the AI Home web chat (phase 2).
//
// One provider run per active session (./providers: Claude Code, Codex, …),
// fed by a streaming input queue so the process stays alive between turns.
// Every message the run yields (Claude Agent SDK shapes, the wire format) is
// relayed to the hub; permission prompts (canUseTool, which also carries
// AskUserQuestion and ExitPlanMode) become a request the browser answers. An
// idle process is stopped after `idleMs` and transparently resumed on the next
// message: the spike showed a fresh process on the same session id keeps full
// context.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolve as resolveProvider, prefixed } from "./providers/index.mjs";

const IDENTITY_VARS = ["AIHOME_IDENTITY", ...(process.env.AIHOME_IDENTITY_VARS || "").split(",").map((x) => x.trim()).filter(Boolean)];
import { sessionSettings } from "./settings.mjs";
import { appSpawn } from "./apps.mjs";

function makeQueue() {
  const items = [];
  let waiters = [];
  let done = false;
  return {
    push(v) {
      if (done) return;
      items.push(v);
      const w = waiters.shift();
      if (w) w();
    },
    end() {
      done = true;
      for (const w of waiters) w();
      waiters = [];
    },
    get ended() {
      return done;
    },
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          while (!items.length && !done) await new Promise((r) => waiters.push(r));
          if (items.length) return { value: items.shift(), done: false };
          return { value: undefined, done: true };
        },
      };
    },
  };
}

const CHILD_ENV = { ...process.env };

/**
 * @param {{ send: (obj: object) => void, log: (...a: unknown[]) => void, cwd: string, idleMs?: number,
 *   wsEnsure?: (w: {id: string, title: string, machine: string}) => void, wsAfterTurn?: (id: string) => void }} opts
 *   wsEnsure makes a session's workspace exist on this machine before its process starts;
 *   wsAfterTurn runs when a workspace session finishes a turn (pushes its branch).
 */
export function createHost({ send, log, cwd, idleMs = 20 * 60_000, wsEnsure = null, wsAfterTurn = null }) {
  /** @type {Map<string, any>} */
  const sessions = new Map();

  function snapshot() {
    return [...sessions.values()].map((s) => ({
      id: s.id,
      provider: s.provider,
      state: s.state,
      model: s.model,
      mode: s.mode,
      lastActivity: s.lastActivity,
      pending: s.pendingReq ? s.pendingReq.reqId : null,
      // The whole request, so a hub that lost the `perm` frame (socket blip,
      // hub restart) can still show the card.
      pendingReq: s.pendingReq ?? null,
    }));
  }

  function publish() {
    try {
      send({ t: "hosted", sessions: snapshot() });
    } catch {}
  }

  function setState(s, state, extra = {}) {
    s.state = state;
    s.lastActivity = Date.now();
    try {
      send({ t: "hstate", sessionId: s.id, state, provider: s.provider, model: s.model, mode: s.mode, ...extra });
    } catch {}
    armIdle(s);
  }

  function armIdle(s) {
    clearTimeout(s.idleTimer);
    if (s.state !== "idle") return;
    s.idleTimer = setTimeout(() => {
      if (s.state === "idle" && !s.pendingReq) {
        log(`host ${s.id.slice(0, 8)}: idle ${Math.round(idleMs / 60000)} min, stopping process (resumes on next message)`);
        stop(s.id, "idle");
      }
    }, idleMs);
  }

  /**
   * isNew: brand-new session with this id. fork + resumeFrom: new session
   * `sessionId` whose history is copied from `resumeFrom` (the SDK's
   * forkSession). Otherwise resume `sessionId` in place.
   */
  function start(sessionId, { isNew = false, fork = false, resumeFrom = null, mode, model, text, attachments, workspace = null, unattended = false, app = null } = {}) {
    if (sessions.has(sessionId)) {
      const s = sessions.get(sessionId);
      if (text || attachments?.length) sendText(sessionId, text, { attachments });
      return s;
    }
    // A fork stays with the provider that holds the history it copies.
    const { provider, model: bareModel } = resolveProvider(fork && resumeFrom ? resumeFrom : sessionId, model);
    const tag = (m) => (m && provider.id !== "claude" ? `${provider.id}:${m}` : m);
    // An app's session (docs/ARCHITECTURE.md "Apps"): its own folder and only what
    // its manifest declares. A bad manifest fails the start; it never falls
    // back to running as one of the owner's sessions.
    let appRun = null;
    if (app) {
      try {
        appRun = appSpawn(app, { baseEnv: CHILD_ENV });
      } catch (e) {
        log(`host ${sessionId.slice(0, 8)}: app ${app} can't start: ${e.message}`);
        send({ t: "hstate", sessionId, state: "error", error: String(e.message).slice(0, 500) });
        return null;
      }
      mode = provider.id === "claude" ? "dontAsk" : "auto";
      workspace = null;
    }
    const s = {
      id: sessionId,
      provider: provider.id,
      state: "starting",
      model: model ?? null,
      mode: mode ?? "default",
      lastActivity: Date.now(),
      queue: makeQueue(),
      pendingReq: null,
      pendingResolve: null,
      interrupting: false,
      // Live background tasks (Bash run_in_background, background subagents,
      // Monitor), from the SDK's background_tasks_changed level signal.
      bgTasks: [],
      idleTimer: null,
      q: null,
      slash: [],
      workspace: workspace?.id ?? null,
      app: app ?? null,
    };
    sessions.set(sessionId, s);

    // Workspace (git plugin): the session's own worktrees. CLAUDE_WS in the
    // process env is what workspace-aware tools (hooks, MCP servers)
    // read; cwd stays the session folder so memory and the project slug resolve.
    let env = appRun ? appRun.env : CHILD_ENV;
    // Started by the hub's task queue with nobody watching: the session gets
    // AIHOME_IDENTITY=unattended (and the same value in every variable named
    // by AIHOME_IDENTITY_VARS), so server-side guards such as an MCP server's
    // preflight can judge it under stricter rules (#559).
    if (unattended && !appRun) env = { ...env, ...Object.fromEntries(IDENTITY_VARS.map((k) => [k, "unattended"])) };
    if (workspace?.id) {
      try {
        wsEnsure?.(workspace);
        env = { ...env, CLAUDE_WS: workspace.id };
      } catch (e) {
        log(`host ${sessionId.slice(0, 8)}: workspace ${workspace.id} unavailable: ${e.message}`);
        send({ t: "hstate", sessionId, state: "error", error: `workspace ${workspace.id}: ${e.message}`.slice(0, 500) });
        sessions.delete(sessionId);
        return null;
      }
    }

    const canUseTool = (toolName, input, ctx) =>
      new Promise((resolve) => {
        const reqId = randomUUID();
        s.pendingReq = {
          reqId,
          toolName,
          input,
          ctx: {
            suggestions: ctx?.suggestions ?? [],
            blockedPath: ctx?.blockedPath ?? null,
            decisionReason: ctx?.decisionReason ?? null,
            title: ctx?.title ?? null,
            displayName: ctx?.displayName ?? null,
            description: ctx?.description ?? null,
            toolUseID: ctx?.toolUseID ?? null,
            agentID: ctx?.agentID ?? null,
            requiresUserInteraction: ctx?.requiresUserInteraction ?? false,
            defaultToNo: ctx?.defaultToNo ?? false,
          },
        };
        s.pendingResolve = (result) => {
          s.pendingReq = null;
          s.pendingResolve = null;
          resolve(result);
          if (s.state === "waiting") setState(s, "running");
          send({ t: "perm", sessionId: s.id, req: null });
        };
        ctx?.signal?.addEventListener("abort", () => {
          if (s.pendingResolve) s.pendingResolve({ behavior: "deny", message: "cancelled" });
        });
        setState(s, "waiting");
        send({ t: "perm", sessionId: s.id, req: s.pendingReq });
      });

    log(`host ${s.id.slice(0, 8)}: starting ${provider.id} (${isNew ? "new" : fork ? `fork of ${String(resumeFrom).slice(0, 8)}` : "resume"}, mode ${s.mode})`);
    // Tell the hub now: the ~10 s until system/init is otherwise silent.
    setState(s, "starting", appRun ? { spawn: appRun.summary } : undefined);
    try {
      s.q = provider.open({
        sessionId,
        isNew,
        fork,
        resumeFrom,
        mode: s.mode,
        model: bareModel,
        cwd: appRun ? appRun.cwd : cwd,
        env,
        app: appRun ? appRun.spec : null,
        // Settings (base prompt, skills, MCP) for this harness; an app's session gets none.
        settings: appRun ? null : sessionSettings(provider.id),
        input: s.queue,
        canUseTool,
        log: (...a) => log(`host ${s.id.slice(0, 8)} ${provider.id}:`, ...a),
      });
    } catch (e) {
      const msg = String(e?.message ?? e);
      log(`host ${s.id.slice(0, 8)}: ${provider.id} would not start: ${msg.slice(0, 300)}`);
      send({ t: "hstate", sessionId, state: "error", error: `${provider.label}: ${msg}`.slice(0, 500) });
      sessions.delete(sessionId);
      publish();
      return null;
    }
    if (text || attachments?.length) sendText(sessionId, text, { attachments });

    (async () => {
      try {
        for await (const m of s.q) {
          s.lastActivity = Date.now();
          if (m.type === "system" && m.subtype === "background_tasks_changed") s.bgTasks = (m.tasks ?? []).map((t) => t.task_id);
          if (m.type === "system" && m.subtype === "init") {
            s.model = tag(m.model) ?? s.model;
            s.mode = m.permissionMode ?? s.mode;
            s.slash = Array.isArray(m.slash_commands) ? m.slash_commands : [];
            if (m.session_id && m.session_id !== s.id) log(`host ${s.id.slice(0, 8)}: WARNING init reported session ${m.session_id}`);
            setState(s, s.queue.ended ? "stopping" : s.hasInput ? "running" : "idle", { slash: s.slash });
            // The model picker lists what this login can actually use, from
            // this session's provider only: a session cannot change provider.
            s.q
              .supportedModels()
              .then((list) => {
                s.models = prefixed(provider, list || []);
                send({ t: "hstate", sessionId: s.id, state: s.state, provider: s.provider, model: s.model, mode: s.mode, models: s.models });
              })
              .catch(() => {});
          } else if (m.type === "result") {
            s.hasInput = false;
            if (s.workspace) {
              try {
                wsAfterTurn?.(s.workspace);
              } catch {}
            }
            setState(s, "idle", { result: { subtype: m.subtype, num_turns: m.num_turns, total_cost_usd: m.total_cost_usd, duration_ms: m.duration_ms } });
            if (s.reloadAfterTurn && !s.pendingReq) {
              s.reloadAfterTurn = false;
              log(`host ${s.id.slice(0, 8)}: turn done, stopping to reload config (resumes on next message)`);
              stop(s.id, "idle");
            }
          } else if ((m.type === "assistant" || m.type === "stream_event") && !m.parent_tool_use_id && s.state !== "running" && s.state !== "waiting") {
            // Top-level frames only: a background subagent keeps streaming
            // (parent_tool_use_id set) after the turn's result, and treating
            // that as a turn left the session "running" with a Stop that had
            // no turn to interrupt.
            setState(s, "running");
          }
          send({ t: "ev", sessionId: s.id, ev: m });
        }
        log(`host ${s.id.slice(0, 8)}: process ended`);
      } catch (e) {
        const msg = String(e?.message ?? e);
        if (s.interrupting || /error_result|interrupt/i.test(msg)) {
          // An interrupt ends the turn as an error result and the SDK throws;
          // the transcript records it like a terminal interrupt. Not an error.
          log(`host ${s.id.slice(0, 8)}: interrupted`);
        } else {
          log(`host ${s.id.slice(0, 8)}: failed: ${msg.slice(0, 300)}`);
          send({ t: "hstate", sessionId: s.id, state: "error", error: msg.slice(0, 500) });
        }
      } finally {
        clearTimeout(s.idleTimer);
        if (s.pendingResolve) s.pendingResolve({ behavior: "deny", message: "session ended" });
        sessions.delete(s.id);
        try {
          send({ t: "hstate", sessionId: s.id, state: "stopped" });
        } catch {}
        publish();
      }
    })();

    publish();
    return s;
  }

  /**
   * Attachments: images become image blocks the model sees directly; any
   * other file is written under <cwd>/.ai-home-uploads/<session>/ and named
   * in the message so Claude can Read it.
   */
  function buildContent(sessionId, text, attachments) {
    if (!attachments?.length) return text;
    const content = [];
    const notes = [];
    for (const a of attachments) {
      const mime = String(a.mime || "application/octet-stream");
      const data = String(a.data || "");
      if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
        content.push({ type: "image", source: { type: "base64", media_type: mime, data } });
        continue;
      }
      try {
        const dir = join(cwd, ".ai-home-uploads", sessionId.slice(0, 8));
        mkdirSync(dir, { recursive: true });
        const safe = String(a.name || "file").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "file";
        const p = join(dir, safe);
        writeFileSync(p, Buffer.from(data, "base64"));
        notes.push(`Attached file: ${p} (${mime}, ${Buffer.byteLength(data, "base64")} bytes)`);
      } catch (e) {
        notes.push(`Attachment ${a.name} could not be saved: ${e.message}`);
      }
    }
    const body = [notes.join("\n"), text].filter(Boolean).join("\n\n");
    content.push({ type: "text", text: body || "(see attachments)" });
    return content;
  }

  function sendText(sessionId, text, opts = {}) {
    let s = sessions.get(sessionId);
    if (!s) s = start(sessionId, { model: opts.model, mode: opts.mode, workspace: opts.workspace ?? null, app: opts.app ?? null });
    if (!s) return; // its workspace could not be made ready; start() reported the error
    s.hasInput = true;
    s.queue.push({
      type: "user",
      message: { role: "user", content: buildContent(sessionId, text, opts.attachments) },
      parent_tool_use_id: null,
      origin: { kind: "human" },
    });
    if (s.state === "idle" || s.state === "starting") setState(s, s.state === "starting" ? "starting" : "running", { queued: true });
  }

  async function interrupt(sessionId) {
    const s = sessions.get(sessionId);
    if (!s || !s.q) return;
    s.interrupting = true;
    // Stop means everything: a background task left running finishes later and
    // its task_notification starts a fresh turn, so Stop looked like it did nothing.
    const bg = s.bgTasks;
    log(`host ${s.id.slice(0, 8)}: interrupt${bg.length ? ` + ${bg.length} background task(s)` : ""}`);
    try {
      await s.q.interrupt();
    } catch (e) {
      log(`host ${s.id.slice(0, 8)}: interrupt failed: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    for (const id of bg) {
      await s.q.stopTask?.(id).catch((e) => log(`host ${s.id.slice(0, 8)}: stopTask ${id} failed: ${String(e?.message ?? e).slice(0, 200)}`));
    }
    setTimeout(() => {
      if (sessions.get(sessionId) === s) s.interrupting = false;
    }, 5000);
  }

  function stop(sessionId, why = "stop") {
    const s = sessions.get(sessionId);
    if (!s) return;
    log(`host ${s.id.slice(0, 8)}: stopping (${why})`);
    s.state = "stopping";
    s.queue.end();
    if (s.pendingResolve) s.pendingResolve({ behavior: "deny", message: "session stopped" });
    // If the turn is mid-flight, interrupt it so the process can exit.
    if (why !== "idle" && s.q) s.q.interrupt().catch(() => {});
    setTimeout(() => {
      if (sessions.get(sessionId) === s) {
        try {
          s.q?.close?.();
        } catch {}
      }
    }, 15_000);
  }

  async function setMode(sessionId, mode) {
    const s = sessions.get(sessionId);
    if (!s?.q) return;
    await s.q.setMode(mode);
    s.mode = mode;
    setState(s, s.state);
  }

  async function setModel(sessionId, model) {
    const s = sessions.get(sessionId);
    if (!s?.q) return;
    const { provider, model: bare } = resolveProvider(sessionId, model);
    if (model && provider.id !== s.provider) {
      log(`host ${s.id.slice(0, 8)}: refused model ${model}: a ${s.provider} session cannot switch to ${provider.id}`);
      send({ t: "hstate", sessionId: s.id, state: s.state, provider: s.provider, model: s.model, mode: s.mode, models: s.models, notice: `A ${s.provider} session stays ${s.provider}; fork or start a new session for ${provider.label}.` });
      return;
    }
    await s.q.setModel(bare);
    s.model = model || s.model;
    send({ t: "hstate", sessionId: s.id, state: s.state, provider: s.provider, model: s.model, mode: s.mode, models: s.models });
  }

  function answerPermission(sessionId, reqId, result) {
    const s = sessions.get(sessionId);
    if (!s || !s.pendingReq || s.pendingReq.reqId !== reqId) return false;
    s.pendingResolve(result);
    return true;
  }

  function stopAll() {
    for (const id of [...sessions.keys()]) stop(id, "shutdown");
  }

  /**
   * Pick up changed settings, hooks, skills or MCP servers without losing
   * context: stop the process once it is idle, and the next message resumes
   * the same session id in a fresh process that reads the current config.
   * Never interrupts: a turn in flight (or a pending permission prompt)
   * finishes first, then the process stops.
   */
  function reload(sessionId) {
    const s = sessions.get(sessionId);
    if (!s || s.state === "stopping") return "none";
    if (s.state === "starting") return "fresh"; // reading the current config right now
    if (s.state === "idle" && !s.pendingReq) {
      stop(sessionId, "idle"); // "idle": no interrupt, nothing is running
      return "now";
    }
    s.reloadAfterTurn = true;
    return "after turn";
  }

  function reloadAll() {
    const out = {};
    for (const id of [...sessions.keys()]) out[id] = reload(id);
    return out;
  }

  return { start, sendText, interrupt, stop, setMode, setModel, answerPermission, snapshot, publish, stopAll, reload, reloadAll, sessions };
}
