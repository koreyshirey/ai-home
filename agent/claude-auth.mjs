// Claude Code login for this machine, driven from AI Home (Inspector-free:
// the machine row in the nav). When the OAuth refresh token dies ("OAuth
// session expired and could not be refreshed"), every hosted session on this
// machine fails until someone runs `claude auth login` here. This runs that
// flow in a PTY so it can be finished from a phone:
//
//   start  → `claude auth login` prints an authorize URL      → state "url"
//   code   → the code from platform.claude.com is typed in   → "submitting"
//   exit 0 → credentials rewritten by the CLI itself          → "done"
//
// The PKCE verifier never leaves this process; only the URL goes up and the
// one-time code comes down. Credentials are written by the CLI (file on
// Linux, Keychain on the Mac); this module never reads or sends a token, only
// the file's expiresAt.
//
// Hub → agent: { t: "cauth.cmd", action: "check" | "probe" | "login" | "code" | "cancel", code? }
// Agent → hub: { t: "cauth", ...state }  (whole state every time)
import { execFile } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";

// What a hosted session's failure looks like when the login is the problem.
export const AUTH_FAILURE_RE = /Failed to authenticate|OAuth session expired|could not be refreshed|OAuth token has expired|invalid_grant|authentication_error|Invalid API key|Please run \/login/i;
const URL_RE = /https:\/\/[^\s\x07\x1b"'<>]*\/oauth\/authorize\?[^\s\x07\x1b"'<>]+/;
const CODE_RE = /^[A-Za-z0-9_\-.~#]{10,512}$/;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const SUBMIT_TIMEOUT_MS = 45_000;
const RECHECK_MS = 15 * 60_000;

const strip = (s) =>
  String(s)
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");

export function createClaudeAuth({ send, log, getPty, claudeDir }) {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  // The Max login, never an API key; and not a nested-session marker.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.CLAUDECODE;

  const st = {
    loggedIn: null, // from `claude auth status`
    authMethod: null,
    subscriptionType: null,
    expiresAt: null, // access token expiry (Linux credentials file only)
    checkedAt: null,
    statusError: null,
    broken: null, // { at, error } — a real request failed on auth
    probe: null, // { at, ok, error? } — last manual end-to-end check
    login: null, // { state, url?, error?, at }
  };
  let proc = null;
  let loginTimer = null;
  let submitTimer = null;
  let out = "";

  const publish = () => {
    try {
      send({ t: "cauth", ...st });
    } catch {}
  };

  function readExpiry() {
    const f = join(claudeDir, ".credentials.json");
    if (!existsSync(f)) return null;
    try {
      const v = JSON.parse(readFileSync(f, "utf8"))?.claudeAiOauth?.expiresAt;
      return typeof v === "number" ? v : null;
    } catch {
      return null;
    }
  }

  function check() {
    return new Promise((resolve) => {
      execFile(shell, ["-lc", "claude auth status --json"], { env, timeout: 30_000 }, (err, stdout) => {
        st.checkedAt = Date.now();
        st.expiresAt = readExpiry();
        try {
          const j = JSON.parse(String(stdout).slice(String(stdout).indexOf("{")));
          st.loggedIn = !!j.loggedIn;
          st.authMethod = j.authMethod ?? null;
          st.subscriptionType = j.subscriptionType ?? null;
          st.statusError = null;
        } catch {
          st.statusError = (err?.message || "could not read `claude auth status`").slice(0, 300);
        }
        publish();
        resolve();
      });
    });
  }

  // One tiny real request: the only way to know the refresh token still works.
  async function probe() {
    st.probe = { at: Date.now(), ok: null };
    publish();
    try {
      let ok = false;
      const q = query({ prompt: "Reply with the single word ok.", options: { model: "haiku", maxTurns: 1, tools: [], allowedTools: [], cwd: os.tmpdir(), env } });
      for await (const m of q) {
        if (m.type === "result") {
          if (m.is_error || m.subtype !== "success") throw new Error(String(m.result || m.subtype));
          ok = true;
          break;
        }
      }
      if (!ok) throw new Error("no result");
      st.probe = { at: Date.now(), ok: true };
      st.broken = null;
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 400);
      st.probe = { at: Date.now(), ok: false, error: msg };
      if (AUTH_FAILURE_RE.test(msg)) st.broken = { at: Date.now(), error: msg };
    }
    await check();
  }

  function endLogin() {
    clearTimeout(loginTimer);
    clearTimeout(submitTimer);
    loginTimer = submitTimer = null;
    const p = proc;
    proc = null;
    if (p) {
      try {
        p.kill();
      } catch {}
    }
  }

  function setLogin(state, extra = {}) {
    st.login = { state, at: Date.now(), url: st.login?.url ?? null, ...extra };
    publish();
  }

  function tail() {
    return strip(out).trim().split("\n").filter(Boolean).slice(-4).join("\n").slice(-500);
  }

  function login() {
    endLogin();
    const pty = getPty();
    if (!pty) return setLogin("error", { url: null, error: "node-pty is unavailable on this machine; run `claude auth login` in a shell there" });
    out = "";
    st.login = null;
    setLogin("starting", { url: null });
    let p;
    try {
      // BROWSER=true: nothing to open on a headless box; the URL goes to the phone.
      p = pty.spawn(shell, ["-lc", "exec claude auth login"], { name: "xterm-256color", cols: 400, rows: 40, cwd: os.homedir(), env: { ...env, BROWSER: "true", TERM: "xterm-256color" } });
    } catch (e) {
      return setLogin("error", { error: String(e?.message ?? e) });
    }
    proc = p;
    log("claude auth: login started");
    p.onData((d) => {
      if (proc !== p) return;
      out = (out + d).slice(-20_000);
      if (st.login?.state === "starting") {
        const m = out.match(URL_RE);
        if (m) setLogin("url", { url: m[0] });
      }
    });
    p.onExit(({ exitCode }) => {
      if (proc !== p) return;
      proc = null;
      clearTimeout(loginTimer);
      clearTimeout(submitTimer);
      log(`claude auth: login exited ${exitCode}`);
      if (exitCode === 0 && st.login?.state === "submitting") {
        st.broken = null;
        st.probe = null;
        setLogin("done", { url: null });
        check();
      } else {
        setLogin("error", { url: null, error: tail() || `claude auth login exited ${exitCode}` });
      }
    });
    loginTimer = setTimeout(() => {
      if (proc !== p) return;
      endLogin();
      setLogin("error", { url: null, error: "timed out waiting for the code" });
    }, LOGIN_TIMEOUT_MS);
  }

  function code(raw) {
    const c = String(raw ?? "").trim();
    if (!proc || st.login?.state !== "url") return setLogin("error", { error: "no sign-in is waiting for a code; start again" });
    if (!CODE_RE.test(c)) return setLogin("url", { error: "that does not look like the code from the sign-in page" });
    out = "";
    setLogin("submitting", { error: null });
    proc.write(c + "\r");
    const p = proc;
    submitTimer = setTimeout(() => {
      if (proc !== p) return;
      const why = tail();
      endLogin();
      setLogin("error", { url: null, error: why || "the CLI did not finish after the code was entered" });
    }, SUBMIT_TIMEOUT_MS);
  }

  function cancel() {
    endLogin();
    st.login = null;
    publish();
  }

  /** A hosted session failed: if it was the login, say so (and stop guessing). */
  function sessionFailed(error) {
    if (!AUTH_FAILURE_RE.test(String(error ?? ""))) return;
    if (st.broken) return;
    st.broken = { at: Date.now(), error: String(error).slice(0, 400) };
    log("claude auth: a hosted session failed on auth; flagged for sign-in");
    check();
  }

  /** A hosted turn succeeded: the login works. */
  function sessionOk() {
    if (!st.broken) return;
    st.broken = null;
    publish();
  }

  function command(m) {
    switch (m.action) {
      case "check":
        return check();
      case "probe":
        return probe();
      case "login":
        return login();
      case "code":
        return code(m.code);
      case "cancel":
        return cancel();
    }
  }

  const timer = setInterval(() => check(), RECHECK_MS);
  timer.unref?.();

  return { command, check, publish, sessionFailed, sessionOk, close: endLogin };
}
