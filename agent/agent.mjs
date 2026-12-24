#!/usr/bin/env node
// AI Home machine agent (phase 1): keeps the hub's copy of ~/.claude/projects
// current and tells it which interactive sessions are running here.
//
// One outbound websocket to the hub; nothing listens. Transcripts are
// append-only, so each file is a byte offset the hub acknowledges; a file that
// shrank is reset and resent. On connect the hub says what it already holds,
// so a laptop that slept catches up from where it left off.
//
// Env (docs/INSTALL.md; deploy/agent.env.example):
//   AIHOME_HUB_URL           required: ws://localhost:8893/ws/agent, wss://ai.example.com/ws/agent
//   AIHOME_AGENT_TOKEN       shared secret, or AIHOME_AGENT_TOKEN_FILE=path
//   AIHOME_MACHINE           short machine id; default: hostname
//   AIHOME_SESSION_CWD       where sessions start; default ~/projects (= hub projectsDir)
//   AIHOME_EXTRA_REPOS       more git folders to report: name=path,… (path under $HOME or absolute)
//   AIHOME_IDENTITY_VARS     extra env names set to "unattended" for queue-started sessions
//   CLAUDE_CONFIG_DIR        default ~/.claude
import { WebSocket } from "ws";
import { readdirSync, statSync, openSync, readSync, closeSync, readFileSync, existsSync, watch, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import os from "node:os";
import { createHost } from "./host.mjs";
import { createTerms, termsAvailable, getPty } from "./term.mjs";
import { createClaudeAuth } from "./claude-auth.mjs";
import { createCodexAuth } from "./codex-auth.mjs";
import { applySettings, readContext } from "./settings.mjs";
import { createTunnel } from "./tunnel.mjs";
import { summarize } from "./summarize.mjs";
import { createUsage } from "./usage.mjs";
import { availableProviders, providerModels } from "./providers/index.mjs";

// Every provider's models for the hub's New session picker. Asked once per
// process (Codex answers from its app-server in ~1.5 s) and again every 6 h,
// sent on each connect.
let modelsCache = null;
let modelsAt = 0;
function sendModels() {
  const fresh = modelsCache && Date.now() - modelsAt < 6 * 3600_000;
  const p = fresh ? Promise.resolve(modelsCache) : providerModels().then((l) => ((modelsCache = l), (modelsAt = Date.now()), l));
  p.then((providers) => {
    try {
      send({ t: "models", providers });
    } catch {}
  }).catch((e) => log(`models: ${e.message}`));
}

const VERSION = "0.9.0";
// Sapling's ISL server for this machine (one, --persist; the repo is chosen
// per connection). Reached only through the tunnel.
const ISL_PORT = Number(process.env.AIHOME_ISL_PORT || 3011);
let tunnel = null;
const getTunnel = () => (tunnel ??= createTunnel({ send, log }));
const HOME = os.homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude");
const PROJECTS = join(CLAUDE_DIR, "projects");
const SESSIONS = join(CLAUDE_DIR, "sessions");
const HUB = process.env.AIHOME_HUB_URL || "";
const MACHINE = (process.env.AIHOME_MACHINE || os.hostname().split(".")[0]).toLowerCase().replace(/[^a-z0-9-]/g, "");
const TOKEN = (process.env.AIHOME_AGENT_TOKEN || (process.env.AIHOME_AGENT_TOKEN_FILE && existsSync(process.env.AIHOME_AGENT_TOKEN_FILE) ? readFileSync(process.env.AIHOME_AGENT_TOKEN_FILE, "utf8") : "")).trim();
const RESCAN_MS = 60_000;
const PING_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
const ACK_TIMEOUT_MS = 30_000;

if (!TOKEN) {
  console.error("ai-home-agent: no AIHOME_AGENT_TOKEN / AIHOME_AGENT_TOKEN_FILE");
  process.exit(2);
}
if (!/^wss?:\/\//.test(HUB)) {
  console.error("ai-home-agent: set AIHOME_HUB_URL to the hub's agent socket, e.g. ws://localhost:8893/ws/agent");
  process.exit(2);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);

// Sessions run from one folder so auto-memory resolves (auto-memory is keyed to
// the working directory); its subfolders are the repos the hub reports.
const SESSION_CWD = (process.env.AIHOME_SESSION_CWD || join(HOME, "projects")).replace(/^~(?=\/|$)/, HOME);
// More git folders whose status goes up with the projects': "notes=notes,dots=/etc/dots".
const EXTRA_REPOS = (process.env.AIHOME_EXTRA_REPOS || "")
  .split(",")
  .map((x) => x.trim().split("="))
  .filter(([n, p]) => n && p)
  .map(([n, p]) => [n, p.startsWith("/") ? p : join(HOME, p.replace(/^~\//, ""))]);
const IDLE_MS = Number(process.env.AIHOME_IDLE_MINUTES || 20) * 60_000;
// ── workspaces (git plugin; optional, needs `ws` on PATH) ─────────────────
// `ws` (~/.claude/bin/ws, on PATH via ~/.local/bin) owns the worktrees; the
// agent only calls it. A session's workspace must exist on THIS machine before
// its process starts: new here → `ws new`; it ran elsewhere → `ws open` from
// origin (its branch and WIP were pushed by `ws save` on the other machine).
const WS_BIN = [join(HOME, ".local", "bin", "ws"), join(HOME, ".claude", "bin", "ws")].find((p) => existsSync(p)) ?? null;
const WS_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const WSX_ALLOWED = new Set(["ls", "land", "save", "rm", "title", "add", "new", "open", "which", "gc"]);

function wsEnsure(w) {
  if (!WS_BIN) throw new Error("ws is not installed on this machine (setup-claude-config)");
  if (!WS_ID_RE.test(String(w.id))) throw new Error(`bad workspace id ${w.id}`);
  if (existsSync(join(SESSION_CWD, ".ws", w.id, ".ws.json"))) return;
  const title = String(w.title || w.id).slice(0, 120);
  const run = (args) => spawnSync(WS_BIN, args, { cwd: SESSION_CWD, encoding: "utf8", timeout: 120_000 });
  if (w.machine && w.machine !== MACHINE) {
    const o = run(["open", w.id, "--title", title]);
    if (o.status === 0) return log(`workspace ${w.id}: opened from origin (was on ${w.machine})`);
    log(`workspace ${w.id}: nothing on origin to open (${(o.stderr || "").trim().slice(0, 160)}); creating it empty`);
  }
  const n = run(["new", "--id", w.id, "--title", title]);
  if (n.status !== 0) throw new Error((n.stderr || n.stdout || "ws new failed").trim().slice(0, 300));
  log(`workspace ${w.id}: created ("${title}")`);
}

// After each hosted turn: push the workspace branch if it has unlanded commits,
// so a laptop that closes its lid has its work on the git origin (dirty files are only
// saved by an explicit ws save / continue-elsewhere, not every turn).
function wsAfterTurn(id) {
  if (!WS_BIN || !WS_ID_RE.test(String(id))) return;
  execFile(WS_BIN, ["save", "--ws", id, "--commits-only", "--quiet"], { cwd: SESSION_CWD, timeout: 120_000 }, (err, _o, stderr) => {
    if (err) log(`workspace ${id}: branch push after turn failed: ${String(stderr || err.message).trim().slice(0, 200)}`);
  });
}

function wsxForHub(m) {
  const args = Array.isArray(m.args) ? m.args.map(String) : [];
  const reply = (code, stdout, stderr) => {
    try {
      send({ t: "wsx.res", reqId: m.reqId, code, stdout: String(stdout ?? "").slice(-200_000), stderr: String(stderr ?? "").slice(-20_000) });
    } catch {}
  };
  if (!WS_BIN) return reply(127, "", "ws is not installed on this machine");
  if (!WSX_ALLOWED.has(args[0])) return reply(2, "", `ws ${args[0]} is not allowed from the hub`);
  execFile(WS_BIN, args, { cwd: SESSION_CWD, timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    reply(err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr);
  });
}

const claudeAuth = createClaudeAuth({ send: (obj) => send(obj), log, getPty, claudeDir: CLAUDE_DIR });
// Codex sign-in from the app; a fresh login lists that plan's models at once.
const codexAuth = createCodexAuth({
  send: (obj) => send(obj),
  log,
  onLoggedIn: () => {
    modelsCache = null;
    sendModels();
  },
});

// What this machine's own setup gives sessions, for Settings (read-only).
let lastContext = "";
function reportContext(force = false) {
  try {
    const harnesses = readContext();
    const j = JSON.stringify(harnesses);
    if (!force && j === lastContext) return;
    lastContext = j;
    send({ t: "context", harnesses });
  } catch (e) {
    log(`context: ${e.message}`);
  }
}
// Hosted turns tell claudeAuth whether this machine's login still works.
const hostSend = (obj) => {
  if (obj?.t === "hstate") {
    if (obj.state === "error") claudeAuth.sessionFailed(obj.error);
    else if (obj.result?.subtype === "success") claudeAuth.sessionOk();
  }
  return liveSend(obj);
};
// Live frames from hosted sessions and terminals while the hub is away (a hub
// deploy restarts it) are dropped, not thrown: a throw here is uncaught in the
// SDK loop and took the whole agent down with every hosted session in it.
// The hub catches up from the transcript and the "hosted" report on reconnect.
function liveSend(obj) {
  try {
    send(obj);
    return true;
  } catch {
    return false;
  }
}
const host = createHost({ send: hostSend, log, cwd: SESSION_CWD, idleMs: IDLE_MS, wsEnsure, wsAfterTurn });
const terms = createTerms({ send: liveSend, log, defaultCwd: SESSION_CWD });
// The hub over HTTPS, for pulling transcripts it holds (materialize).
const HUB_HTTP = HUB.replace(/^ws(s?):\/\//, "http$1://").replace(/\/ws\/agent\/?$/, "");
// ~/.claude/projects/<slug> for sessions run from SESSION_CWD — where a
// transcript copied from another machine must land for --resume to find it.
// Claude Code slugifies every non-alphanumeric character, not just slashes:
// /Users/sam/projects -> -Users-sam-projects
const MY_SLUG = SESSION_CWD.replace(/[^A-Za-z0-9]/g, "-");

let ws = null;
let connected = false;
let chunkBytes = 512 * 1024;
let hubOffsets = new Map(); // path -> bytes the hub holds
const pending = new Set(); // paths with possible new bytes
let shipping = false;
let waiter = null; // { path, resolve, reject, timer } for the in-flight chunk/reset
let lastPong = Date.now();
let backoff = 2_000;
let lastSessionsJson = "";
let lastSessionsSent = 0;
let shipped = { files: 0, bytes: 0 };

// ── file discovery ────────────────────────────────────────────────────────
function* walk(dir, rel = "") {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(join(dir, e.name), r);
    else if (e.isFile()) yield r;
  }
}

function scanAll() {
  const found = [];
  for (const rel of walk(PROJECTS)) {
    try {
      const st = statSync(join(PROJECTS, rel));
      found.push({ rel, size: st.size, mtime: st.mtimeMs });
    } catch {}
  }
  // Newest first, so the sessions wanted first land first.
  found.sort((a, b) => b.mtime - a.mtime);
  let queued = 0;
  for (const f of found) {
    const have = hubOffsets.get(f.rel) ?? 0;
    if (f.size !== have) {
      pending.add(f.rel);
      queued++;
    }
  }
  return { total: found.length, queued };
}

// ── shipping ──────────────────────────────────────────────────────────────
function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("socket closed");
  ws.send(JSON.stringify(obj));
}

function awaitAck(path) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiter = null;
      reject(new Error(`ack timeout for ${path}`));
    }, ACK_TIMEOUT_MS);
    waiter = { path, resolve, reject, timer };
  });
}

function settleAck(msg) {
  if (!waiter || waiter.path !== msg.path) return;
  clearTimeout(waiter.timer);
  const w = waiter;
  waiter = null;
  w.resolve(msg);
}

function readRange(full, from, to) {
  const fd = openSync(full, "r");
  try {
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return got === buf.length ? buf : buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

async function shipPath(rel) {
  const full = join(PROJECTS, rel);
  let st;
  try {
    st = statSync(full);
  } catch {
    return; // deleted locally; the hub keeps its copy
  }
  // fs.watch also reports directories (a new project slug, a tool-results
  // folder); only files ship.
  if (!st.isFile()) return;
  let have = hubOffsets.get(rel) ?? 0;
  if (st.size < have) {
    log(`reset ${rel} (local ${st.size} < hub ${have})`);
    send({ t: "reset", path: rel });
    await awaitAck(rel);
    have = 0;
    hubOffsets.set(rel, 0);
  }
  let guard = 0;
  while (have < st.size && guard++ < 100_000) {
    const to = Math.min(have + chunkBytes, st.size);
    const buf = readRange(full, have, to);
    if (!buf.length) break;
    send({ t: "chunk", path: rel, offset: have, data: buf.toString("base64"), mtime: Math.round(st.mtimeMs) });
    const r = await awaitAck(rel);
    if (r.t === "nack") {
      // Hub holds a different length than we thought: continue from its number.
      have = r.bytes;
      hubOffsets.set(rel, have);
      if (have > st.size) {
        send({ t: "reset", path: rel });
        await awaitAck(rel);
        have = 0;
        hubOffsets.set(rel, 0);
      }
      continue;
    }
    have = r.bytes;
    hubOffsets.set(rel, have);
    shipped.bytes += buf.length;
    try {
      st = statSync(full); // it may have grown while we were sending
    } catch {
      break;
    }
  }
  shipped.files++;
}

async function shipLoop() {
  if (shipping) return;
  shipping = true;
  try {
    while (connected && pending.size) {
      const rel = pending.values().next().value;
      pending.delete(rel);
      try {
        await shipPath(rel);
      } catch (e) {
        log(`ship ${rel} failed: ${e.message}`);
        pending.add(rel);
        if (!connected) break;
        if (/socket closed|ack timeout/.test(e.message)) {
          reconnect();
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  } finally {
    shipping = false;
  }
}

// ── running sessions ──────────────────────────────────────────────────────
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function runningSessions() {
  const out = [];
  let names;
  try {
    names = readdirSync(SESSIONS).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const d = JSON.parse(readFileSync(join(SESSIONS, n), "utf8"));
      if (!d.sessionId || !d.pid || !pidAlive(d.pid)) continue;
      out.push({ sessionId: d.sessionId, pid: d.pid, cwd: d.cwd, entrypoint: d.entrypoint, kind: d.kind, status: d.status, name: d.name, startedAt: d.startedAt });
    } catch {}
  }
  out.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return out;
}

// Hosted Claude processes left behind by an earlier agent (one that crashed,
// or a service manager that does not take children down with it). They hold sessions the hub
// thinks are stopped and showed as "open in a terminal". Ours by construction:
// entrypoint sdk-ts AND the binary under this agent's own install.
function reapOrphans() {
  let names = [];
  try {
    names = readdirSync(SESSIONS).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const d = JSON.parse(readFileSync(join(SESSIONS, n), "utf8"));
      if (d.entrypoint !== "sdk-ts" || !d.pid || !pidAlive(d.pid)) continue;
      const r = spawnSync("ps", ["-o", "ppid=,command=", "-p", String(d.pid)], { encoding: "utf8", timeout: 5_000 });
      const m = String(r.stdout || "").trim().match(/^(\d+)\s+(.*)$/);
      if (!m || Number(m[1]) === process.pid || !m[2].includes("ai-home-agent")) continue;
      process.kill(d.pid, "SIGTERM");
      log(`reaped orphaned hosted process ${d.pid} (session ${String(d.sessionId).slice(0, 8)})`);
    } catch {}
  }
}
reapOrphans();

function reportSessions(force = false) {
  if (!connected) return;
  const list = runningSessions();
  const j = JSON.stringify(list);
  if (!force && j === lastSessionsJson && Date.now() - lastSessionsSent < 30_000) return;
  lastSessionsJson = j;
  lastSessionsSent = Date.now();
  try {
    send({ t: "sessions", running: list });
  } catch {}
}

// ── git state of the repos (dirty-tree warning before a session moves) ─────
let lastGitJson = "";
function gitStatus(dir) {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "status", "--porcelain=v1", "--branch"], { timeout: 10_000 }, (err, out) => {
      if (err) return resolve(null);
      const lines = String(out).split("\n").filter(Boolean);
      const head = lines.shift() || "";
      const branch = (head.match(/^## (\S+?)(?:\.\.\.|$| )/) || [])[1] || "?";
      resolve({
        branch,
        dirty: lines.length,
        ahead: Number((head.match(/ahead (\d+)/) || [])[1] || 0),
        behind: Number((head.match(/behind (\d+)/) || [])[1] || 0),
        files: lines.slice(0, 12).map((l) => l.slice(3)),
      });
    });
  });
}

async function reportGit(force = false) {
  if (!connected) return;
  const repos = {};
  let names = [];
  try {
    names = readdirSync(SESSION_CWD, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {}
  for (const name of names) {
    const dir = join(SESSION_CWD, name);
    if (!existsSync(join(dir, ".git"))) continue;
    const s = await gitStatus(dir);
    if (s) repos[name] = s;
  }
  for (const [name, dir] of EXTRA_REPOS) {
    const s = await gitStatus(dir);
    if (s) repos[name] = s;
  }
  const j = JSON.stringify(repos);
  if (force || j !== lastGitJson) {
    lastGitJson = j;
    try {
      send({ t: "git", repos });
    } catch {}
  }
}

// ── connection ────────────────────────────────────────────────────────────
function connect() {
  log(`connecting to ${HUB} as ${MACHINE}`);
  ws = new WebSocket(HUB, { headers: { authorization: `Bearer ${TOKEN}` }, perMessageDeflate: false });
  ws.on("open", () => {
    send({ t: "hello", machine: MACHINE, hostname: os.hostname(), home: HOME, os: `${os.platform()} ${os.release()}`, agentVersion: VERSION, projectsDir: PROJECTS, hosts: true, terminals: termsAvailable(), sessionCwd: SESSION_CWD, slug: MY_SLUG, caps: ["isl", "fs", "tunnel", "summarize", "cauth", "xauth", "settings", "apps", ...(WS_BIN ? ["ws"] : []), ...availableProviders().filter((p) => p.id !== "claude").map((p) => `provider:${p.id}`)] });
  });
  ws.on("message", (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (m.t) {
      case "welcome": {
        connected = true;
        backoff = 2_000;
        lastPong = Date.now();
        chunkBytes = m.chunkBytes || chunkBytes;
        hubOffsets = new Map(Object.entries(m.offsets || {}));
        const s = scanAll();
        log(`connected; hub holds ${hubOffsets.size} files, ${s.total} here, ${s.queued} to ship`);
        reportSessions(true);
        host.publish();
        sendModels();
        claudeAuth.check();
        codexAuth.check();
        reportContext(true);
        shipLoop();
        reportGit(true);
        usage.onConnect();
        break;
      }
      case "ack":
      case "nack":
        settleAck(m);
        break;
      case "pong":
        lastPong = Date.now();
        break;
      case "error":
        log(`hub error: ${m.error}`);
        break;
      // ── hosted sessions (phase 2) ───────────────────────────────────────
      case "start":
        host.start(m.sessionId, { isNew: !!m.isNew, fork: !!m.fork, resumeFrom: m.resumeFrom ?? null, mode: m.mode, model: m.model, text: m.text, attachments: m.attachments, workspace: m.workspace ?? null, unattended: m.unattended === true, app: m.app ?? null });
        break;
      case "send":
        host.sendText(m.sessionId, m.text, { model: m.model, mode: m.mode, attachments: m.attachments, workspace: m.workspace ?? null, app: m.app ?? null });
        break;
      // Browser wants a file this machine holds (an artifact the transcript
      // cannot carry: an image written to disk, a .glb, a PDF).
      case "file.read":
        readFileForHub(m);
        break;
      case "interrupt":
        host.interrupt(m.sessionId);
        break;
      case "stop":
        host.stop(m.sessionId, "stop");
        break;
      case "mode":
        host.setMode(m.sessionId, m.mode).catch((e) => log(`mode failed: ${e.message}`));
        break;
      case "model":
        host.setModel(m.sessionId, m.model).catch((e) => log(`model failed: ${e.message}`));
        break;
      case "perm_answer":
        if (!host.answerPermission(m.sessionId, m.reqId, m.result)) log(`stale permission answer for ${String(m.sessionId).slice(0, 8)}`);
        break;
      case "materialize":
        materialize(m).catch((e) => {
          log(`materialize ${String(m.sessionId).slice(0, 8)} failed: ${e.message}`);
          try {
            send({ t: "hstate", sessionId: m.sessionId, state: "error", error: `copy failed: ${e.message}` });
          } catch {}
        });
        break;
      // ── terminals ───────────────────────────────────────────────────────
      case "term.open":
        terms.open(m);
        break;
      case "term.data":
        terms.write(m);
        break;
      case "term.resize":
        terms.resize(m);
        break;
      case "term.close":
        terms.close(m);
        break;
      // ── Sapling ISL + tunnel + file explorer (phase 8) ──────────────────
      case "isl.start":
        islStart(m);
        break;
      case "http.req":
        getTunnel().httpReq(m);
        break;
      case "ws.open":
        getTunnel().wsOpen(m);
        break;
      case "ws.data":
        getTunnel().wsData(m);
        break;
      case "ws.close":
        getTunnel().wsClose(m);
        break;
      case "fs.list":
        listDirForHub(m);
        break;
      case "wsx":
        wsxForHub(m);
        break;
      case "usage.refresh":
        usage.refresh();
        break;
      case "settings":
        // Base prompt, skills, MCP servers for sessions started from now on (agent/settings.mjs).
        if (applySettings(m)) log(`settings rev ${m.rev}: ${(m.skills ?? []).length} skills, ${Object.keys(m.mcpServers ?? {}).length} MCP servers, base prompt ${m.basePrompt ? "set" : "empty"}`);
        break;
      case "xauth.cmd":
        codexAuth.command(m);
        break;
      case "cauth.cmd":
        claudeAuth.command(m);
        break;
      // Retention: one Haiku call on this machine's login for a session about to be pruned.
      case "summarize":
        summarize(String(m.text ?? ""), { log })
          .then((text) => send({ t: "summary", reqId: m.reqId, ok: true, text }))
          .catch((e) => {
            try {
              send({ t: "summary", reqId: m.reqId, ok: false, error: String(e.message ?? e) });
            } catch {}
          });
        break;
    }
  });
  ws.on("close", (code, reason) => {
    log(`disconnected (${code} ${reason})`);
    tunnel?.closeAll();
    onDisconnect();
  });
  ws.on("error", (e) => log(`socket error: ${e.message}`));
}

const FILE_READ_MAX = 25 * 1024 * 1024;
function readFileForHub(m) {
  const reqId = String(m.reqId ?? "");
  const p = String(m.path ?? "");
  const full = p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
  try {
    // Only files under the home directory, never credentials.
    if (!full.startsWith(HOME + "/") || /(^|\/)(\.ssh|\.aws|\.gnupg)(\/|$)|\.env$|_token$|\.vault_pass|\.credentials/.test(full)) throw new Error("not allowed");
    const st = statSync(full);
    if (!st.isFile()) throw new Error("not a file");
    if (st.size > FILE_READ_MAX) throw new Error(`too large (${st.size} bytes)`);
    send({ t: "file.data", reqId, path: p, size: st.size, mtime: Math.round(st.mtimeMs), data: readFileSync(full).toString("base64") });
  } catch (e) {
    send({ t: "file.error", reqId, path: p, error: String(e.message ?? e) });
  }
}

// ── Sapling ISL ─────────────────────────────────────────────────────────────
const SL_CANDIDATES = [join(HOME, ".local/share/sapling/sl"), "/opt/homebrew/bin/sl", "/usr/local/bin/sl"];
function findSl() {
  for (const p of SL_CANDIDATES) if (existsSync(p)) return p;
  return "sl";
}

/** `sl web` starts or reuses the machine's ISL server and prints its token. */
function islStart(m) {
  const reqId = String(m.reqId ?? "");
  const wanted = typeof m.cwd === "string" ? m.cwd : "";
  const cwd = wanted && existsSync(wanted) ? wanted : SESSION_CWD;
  const sl = findSl();
  const env = { ...process.env, PATH: [dirname(sl), process.env.PATH || ""].join(":") };
  execFile(sl, ["web", "--no-open", "--json", "--persist", "-p", String(ISL_PORT), "--cwd", cwd], { env, cwd, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    const reply = (o) => {
      try {
        send({ t: "isl.info", reqId, ...o });
      } catch {}
    };
    if (err) {
      log(`isl: ${err.message} ${String(stderr).trim()}`);
      return reply({ ok: false, error: /ENOENT/.test(err.message) ? "Sapling (sl) is not installed on this machine; run the agent playbook" : String(stderr || err.message).trim().slice(0, 400) });
    }
    try {
      const line = String(stdout).split("\n").find((l) => l.trim().startsWith("{")) ?? stdout;
      const j = JSON.parse(line);
      const port = Number(j.port) || ISL_PORT;
      getTunnel().allow(port);
      log(`isl: ${j.wasServerReused ? "reused" : "started"} server on :${port} for ${cwd}`);
      reply({ ok: true, port, token: String(j.token ?? ""), reused: !!j.wasServerReused, cwd });
    } catch (e) {
      reply({ ok: false, error: `could not read sl web output: ${String(stdout).slice(0, 200)}` });
    }
  });
}

// ── file explorer ───────────────────────────────────────────────────────────
function listDirForHub(m) {
  const reqId = String(m.reqId ?? "");
  const p = String(m.path ?? "") || HOME;
  const full = p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
  try {
    if (!(full === HOME || full.startsWith(HOME + "/"))) throw new Error("outside the home directory");
    const out = [];
    for (const d of readdirSync(full, { withFileTypes: true })) {
      let type = d.isDirectory() ? "dir" : d.isSymbolicLink() ? "link" : "file";
      let size = null;
      let mtime = null;
      try {
        const st = statSync(join(full, d.name));
        if (d.isSymbolicLink()) type = st.isDirectory() ? "dir" : "file";
        if (st.isFile()) size = st.size;
        mtime = Math.round(st.mtimeMs);
      } catch {}
      out.push({ name: d.name, type, size, mtime });
    }
    out.sort((a, b) => ((a.type === "dir") === (b.type === "dir") ? a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }) : a.type === "dir" ? -1 : 1));
    send({ t: "fs.entries", reqId, path: full, entries: out.slice(0, 5000) });
  } catch (e) {
    try {
      send({ t: "fs.error", reqId, path: p, error: String(e.message ?? e) });
    } catch {}
  }
}

/**
 * Pull a session's transcript files from the hub (copied from another
 * machine) into this machine's project slug, byte-for-byte, then resume it.
 * The shipping loop later sends the new copy back under this machine's name;
 * the hub de-duplicates messages by uuid.
 */
async function materialize(m) {
  const sid = String(m.sessionId);
  const source = String(m.source ?? "");
  const files = Array.isArray(m.files) ? m.files : [];
  let copied = 0;
  for (const f of files) {
    const parts = String(f.path).split("/");
    const rel = [MY_SLUG, ...parts.slice(1)].join("/");
    const dest = join(PROJECTS, rel);
    try {
      if (statSync(dest).size >= Number(f.bytes ?? 0)) continue;
    } catch {}
    const url = `${HUB_HTTP}/agent/file?machine=${encodeURIComponent(source)}&path=${encodeURIComponent(f.path)}`;
    const r = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
    if (!r.ok) throw new Error(`hub ${r.status} for ${f.path}`);
    const buf = Buffer.from(await r.arrayBuffer());
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
    // The hub holds these bytes under the source machine, not ours: ship ours.
    pending.add(rel);
    copied++;
  }
  log(`materialize ${sid.slice(0, 8)}: ${copied}/${files.length} files from ${source} into ${MY_SLUG}`);
  if (connected) shipLoop();
  // Either resume the copied session in place, or start a fork of it under a
  // new id (the source is open elsewhere, so it must not be written to).
  if (m.fork && m.forkId) host.start(String(m.forkId), { fork: true, resumeFrom: sid, text: m.text, mode: m.mode, attachments: m.attachments });
  else host.start(sid, { text: m.text, mode: m.mode, model: m.model, attachments: m.attachments, workspace: m.workspace ?? null });
}

function onDisconnect() {
  connected = false;
  terms.closeAll();
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error("socket closed"));
    waiter = null;
  }
  ws = null;
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 60_000);
}

function reconnect() {
  if (ws) {
    try {
      ws.terminate();
    } catch {}
  }
}

// ── watchers and timers ───────────────────────────────────────────────────
const debounce = new Map();
function onChange(rel) {
  if (!rel) return;
  rel = rel.split(/[\\/]/).join("/");
  clearTimeout(debounce.get(rel));
  debounce.set(
    rel,
    setTimeout(() => {
      debounce.delete(rel);
      pending.add(rel);
      if (connected) shipLoop();
    }, 400),
  );
}

try {
  watch(PROJECTS, { recursive: true }, (_ev, filename) => onChange(filename && filename.toString()));
  log(`watching ${PROJECTS}`);
} catch (e) {
  log(`fs.watch unavailable (${e.message}); relying on rescans`);
}

setInterval(() => {
  if (!connected) return;
  const s = scanAll();
  if (s.queued) shipLoop();
  reportContext();
}, RESCAN_MS);

setInterval(() => reportSessions(false), 5_000);
setInterval(() => reportGit(false), 60_000);
// Subscription limits and non-archived harness calls (agent/usage.mjs).
const usage = createUsage({ send: (o) => { try { send(o); } catch {} }, log, machine: MACHINE });
usage.start(() => connected);

setInterval(() => {
  if (!connected) return;
  if (Date.now() - lastPong > PONG_TIMEOUT_MS) {
    log("no pong; reconnecting");
    reconnect();
    return;
  }
  try {
    send({ t: "ping" });
  } catch {}
}, PING_MS);

setInterval(() => {
  if (shipped.files) log(`shipped ${shipped.files} files / ${(shipped.bytes / 1048576).toFixed(1)} MiB since last report; ${pending.size} pending`);
  shipped = { files: 0, bytes: 0 };
}, 300_000);

// SIGUSR1: reload every hosted session's config (~/.claude/bin/reload-sessions,
// the /reload skill). Idle ones stop now, busy ones after their turn; each
// resumes in place on its next message, full context, current settings/MCP.
process.on("SIGUSR1", () => {
  const r = host.reloadAll();
  log(`SIGUSR1: reload ${Object.keys(r).length} hosted session(s): ${Object.entries(r).map(([id, how]) => `${id.slice(0, 8)} ${how}`).join(", ") || "none"}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log(`${sig}: exiting`);
    terms.closeAll();
    host.stopAll();
    try {
      ws?.close(1000, "shutdown");
    } catch {}
    setTimeout(() => process.exit(0), host.sessions.size ? 3000 : 0);
  });
}

connect();
