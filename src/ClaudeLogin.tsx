import { useEffect, useState } from "react";
import { api, fmtAgo } from "./api";
import type { Machine } from "./types";
import { Sheet } from "./ui";

/** Open a machine's sign-in sheet from anywhere (App listens). */
export function openLogin(machine: string, harness: "claude" | "codex" = "claude") {
  window.dispatchEvent(new CustomEvent("aihome:login", { detail: { machine, harness } }));
}

/** Does this error read like a lapsed model login? (agent/claude-auth.mjs AUTH_FAILURE_RE) */
export function isAuthError(s: string | null | undefined): boolean {
  return !!s && /Failed to authenticate|OAuth session expired|could not be refreshed|OAuth token has expired|invalid_grant|authentication_error|Invalid API key|Please run \/login|codex login|Not logged in|401 Unauthorized/i.test(s);
}

/** The machine's Claude Code login needs you (signed out, or a real request failed on auth). */
export function claudeLoginBroken(m: Machine): boolean {
  return !!m.claude && (!!m.claude.broken || m.claude.loggedIn === false);
}

/**
 * Renew a machine's Claude Code login from the phone: the agent runs
 * `claude auth login` in a PTY, this sheet shows its URL, you sign in and
 * paste the code back. State lives on the agent and arrives with `machines`.
 */
export function ClaudeLogin({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const a = machine.claude ?? null;
  const login = a?.login ?? null;
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Fresh status each time the sheet opens.
  useEffect(() => {
    if (machine.online && machine.cauth) api.claudeAuth(machine.id, "check").catch(() => {});
  }, [machine.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (login?.state === "done") setCode("");
  }, [login?.state]);

  async function act(action: "check" | "probe" | "login" | "code" | "cancel", c?: string) {
    setErr(null);
    setBusy(true);
    try {
      await api.claudeAuth(machine.id, action, c);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (login && (login.state === "starting" || login.state === "url")) act("cancel");
    onClose();
  }

  const broken = claudeLoginBroken(machine);
  const inFlow = login && login.state !== "done";

  return (
    <Sheet title={<>Claude login · {machine.id}</>} onClose={close}>

        {!machine.online ? (
          <div className="text-body text-zinc-400">{machine.id} is offline.</div>
        ) : !machine.cauth ? (
          <div className="text-body text-zinc-400">
            This agent ({machine.agent_version ?? "?"}) is too old to sign in from here. Update the agent (docs/INSTALL.md), or run <code>claude auth login</code> in a terminal there.
          </div>
        ) : (
          <>
            {/* Status */}
            <div className="text-body space-y-1">
              {!a ? (
                <div className="text-zinc-500">checking…</div>
              ) : (
                <>
                  <div className={broken ? "text-red-300" : "text-emerald-300"}>
                    {a.loggedIn === false ? "Signed out" : broken ? "Login broken" : a.loggedIn ? "Signed in" : "Unknown"}
                    {a.subscriptionType && <span className="text-zinc-500"> · {a.subscriptionType}</span>}
                    {a.authMethod && <span className="text-zinc-500"> · {a.authMethod}</span>}
                  </div>
                  {a.broken && <div className="text-ui text-zinc-400 break-words">Failed {fmtAgo(a.broken.at)}: {a.broken.error}</div>}
                  {a.expiresAt && !a.broken && (
                    <div className="text-ui text-zinc-500">
                      access token {a.expiresAt > Date.now() ? "renews" : "expired"} {new Date(a.expiresAt).toLocaleString()} (refreshes on its own while the login is good)
                    </div>
                  )}
                  {a.probe && (
                    <div className={`text-ui ${a.probe.ok === null ? "text-zinc-500" : a.probe.ok ? "text-emerald-400/80" : "text-red-300"}`}>
                      test request {a.probe.ok === null ? "running…" : a.probe.ok ? `ok ${fmtAgo(a.probe.at)}` : `failed: ${a.probe.error}`}
                    </div>
                  )}
                  {a.statusError && <div className="text-ui text-amber-300">{a.statusError}</div>}
                </>
              )}
            </div>

            {/* Sign-in flow */}
            {login?.state === "starting" && <div className="text-body text-zinc-400">Starting claude auth login…</div>}
            {login?.state === "url" && login.url && (
              <div className="space-y-2">
                <div className="text-body text-zinc-300">1. Sign in with your Claude account (the subscription this machine should use), then copy the code it shows.</div>
                <a href={login.url} target="_blank" rel="noreferrer" className="btn-primary text-body inline-block">
                  Open sign-in page ↗
                </a>
                <div className="text-body text-zinc-300 pt-1">2. Paste the code here.</div>
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (code.trim()) act("code", code.trim());
                  }}
                >
                  <input className="inp flex-1 font-mono text-ui" value={code} onChange={(e) => setCode(e.target.value)} placeholder="code#state" autoComplete="off" autoCapitalize="off" spellCheck={false} />
                  <button type="submit" className="btn-primary text-body" disabled={busy || !code.trim()}>
                    Submit
                  </button>
                </form>
                {login.error && <div className="text-ui text-red-300">{login.error}</div>}
              </div>
            )}
            {login?.state === "submitting" && <div className="text-body text-zinc-400">Finishing sign-in…</div>}
            {login?.state === "done" && <div className="text-body text-emerald-300">Signed in. New and resumed sessions on {machine.id} use the new login.</div>}
            {login?.state === "error" && <div className="text-ui text-red-300 whitespace-pre-wrap break-words">Sign-in failed: {login.error}</div>}
            {err && <div className="text-ui text-red-300">{err}</div>}

            <div className="flex flex-wrap gap-2 pt-1">
              {!inFlow || login?.state === "error" ? (
                <button type="button" className={broken ? "btn-primary text-body" : "btn text-body"} disabled={busy} onClick={() => act("login")}>
                  {broken ? "Sign in again" : "Re-sign in"}
                </button>
              ) : (
                <button type="button" className="btn text-body" disabled={busy} onClick={() => act("cancel")}>
                  Cancel sign-in
                </button>
              )}
              <button type="button" className="btn text-body" disabled={busy || a?.probe?.ok === null} onClick={() => act("probe")} title="one tiny Haiku request: proves the login (and its refresh) actually works">
                Test login
              </button>
            </div>
          </>
        )}
    </Sheet>
  );
}
