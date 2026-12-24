// Codex (ChatGPT) login for this machine, driven from AI Home, like
// claude-auth.mjs for Claude. Device-code flow, no PTY and nothing to paste:
//
//   login  → `codex login --device-auth` prints a link and a one-time code → "code"
//   the person opens the link, signs in, enters the code
//   exit 0 → the CLI wrote $CODEX_HOME/auth.json itself                     → "done"
//
// Status comes from `codex login status` (exit 0 = logged in). This module
// never reads or sends a token.
//
// Hub → agent: { t: "xauth.cmd", action: "check" | "login" | "cancel" }
// Agent → hub: { t: "xauth", ...state }  (whole state every time)
import { execFile, spawn } from "node:child_process";
import { codexBin } from "./providers/codex.mjs";

const LOGIN_TIMEOUT_MS = 16 * 60_000; // the code expires in 15 minutes
const RECHECK_MS = 30 * 60_000;
const URL_RE = /https:\/\/\S+\/device\S*/;
const CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/;
const strip = (s) => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");

/** Parse the device-auth output: { url, code } once both are printed. Exported for tests. */
export function parseDeviceAuth(text) {
  const t = strip(text);
  const url = t.match(URL_RE)?.[0] ?? null;
  const code = t.match(CODE_RE)?.[1] ?? null;
  return url && code ? { url, code } : null;
}

export function createCodexAuth({ send, log, onLoggedIn = () => {} }) {
  const state = { available: false, loggedIn: null, method: null, checkedAt: null, statusError: null, login: null };
  let child = null;
  let timer = null;

  const publish = () => send({ t: "xauth", ...state });

  function check() {
    const bin = codexBin();
    state.available = !!bin;
    if (!bin) return publish();
    execFile(bin, ["login", "status"], { timeout: 20_000, env: process.env }, (err, stdout, stderr) => {
      const out = strip(`${stdout}\n${stderr}`).trim();
      state.checkedAt = Date.now();
      if (err && typeof err.code !== "number") {
        state.statusError = err.message.slice(0, 200);
      } else {
        state.statusError = null;
        state.loggedIn = !err;
        state.method = !err ? (/api key/i.test(out) ? "api key" : /chatgpt/i.test(out) ? "ChatGPT" : "logged in") : null;
      }
      publish();
    });
  }

  function endLogin() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    child = null;
  }

  function setLogin(s, extra = {}) {
    state.login = { state: s, at: Date.now(), ...extra };
    publish();
  }

  function login() {
    const bin = codexBin();
    if (!bin) return setLogin("error", { error: "Codex is not installed on this machine" });
    endLogin();
    setLogin("starting");
    let buf = "";
    const c = spawn(bin, ["login", "--device-auth"], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    child = c;
    const onData = (d) => {
      buf = (buf + d.toString()).slice(-8000);
      const got = parseDeviceAuth(buf);
      if (got && state.login?.state === "starting") setLogin("code", got);
    };
    c.stdout.on("data", onData);
    c.stderr.on("data", onData);
    c.on("error", (e) => {
      if (child !== c) return;
      child = null;
      setLogin("error", { error: e.message });
    });
    c.on("exit", (code) => {
      if (child !== c) return; // cancelled or replaced
      child = null;
      if (timer) clearTimeout(timer);
      if (code === 0) {
        log("codex login: done");
        setLogin("done");
        check();
        onLoggedIn();
      } else {
        const tail = strip(buf).trim().split("\n").slice(-3).join(" ").slice(0, 300);
        setLogin("error", { error: tail || `codex login exited ${code}` });
      }
    });
    timer = setTimeout(() => {
      endLogin();
      setLogin("error", { error: "the code expired; start again" });
    }, LOGIN_TIMEOUT_MS);
  }

  function command(m) {
    if (m.action === "check") check();
    else if (m.action === "login") login();
    else if (m.action === "cancel") {
      endLogin();
      state.login = null;
      publish();
    }
  }

  setInterval(check, RECHECK_MS).unref?.();
  return { command, check, publish, close: endLogin };
}
