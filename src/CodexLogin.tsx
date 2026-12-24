import { useEffect, useState } from "react";
import { api, fmtAgo } from "./api";
import type { Machine } from "./types";
import { Sheet } from "./ui";

/**
 * Sign a machine in to Codex (ChatGPT) from the app: the agent runs
 * `codex login --device-auth`; this sheet shows the link and the one-time
 * code, and finishes on its own once you approve in the browser. State lives
 * on the agent and arrives with `machines` (agent/codex-auth.mjs).
 */
export function CodexLogin({ machine, onClose }: { machine: Machine; onClose: () => void }) {
  const a = machine.codex ?? null;
  const login = a?.login ?? null;
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (machine.online && machine.xauth) api.codexAuth(machine.id, "check").catch(() => {});
  }, [machine.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(action: "check" | "login" | "cancel") {
    setErr(null);
    try {
      await api.codexAuth(machine.id, action);
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  function close() {
    if (login && (login.state === "starting" || login.state === "code")) act("cancel");
    onClose();
  }

  return (
    <Sheet title={<>Codex login · {machine.id}</>} onClose={close}>
      {!machine.online ? (
        <div className="text-body text-zinc-400">{machine.id} is offline.</div>
      ) : !machine.xauth ? (
        <div className="text-body text-zinc-400">
          This agent ({machine.agent_version ?? "?"}) is too old to sign in to Codex from here. Update the agent (docs/INSTALL.md), or run <code>codex login --device-auth</code> in a terminal there.
        </div>
      ) : a && !a.available ? (
        <div className="text-body text-zinc-400">Codex is not installed on {machine.id}.</div>
      ) : (
        <div className="space-y-3 text-body">
          <div className="text-zinc-300">
            {a?.loggedIn ? <>Signed in{a.method ? ` (${a.method})` : ""}.</> : a?.loggedIn === false ? <>Not signed in.</> : <>Checking…</>}
            {a?.checkedAt ? <span className="text-small text-zinc-500"> · checked {fmtAgo(a.checkedAt)}</span> : null}
          </div>

          {login?.state === "code" ? (
            <div className="space-y-2">
              <div>
                1. Open{" "}
                <a className="text-sky-300 underline break-all" href={login.url} target="_blank" rel="noreferrer">
                  {login.url}
                </a>{" "}
                and sign in with your ChatGPT account.
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                2. Enter <code className="text-lg tracking-widest text-amber-200">{login.code}</code>
                <button
                  type="button"
                  className="btn !py-0.5 !px-2 text-small"
                  onClick={() => navigator.clipboard?.writeText(login.code ?? "").then(() => setCopied(true)).catch(() => {})}
                >
                  {copied ? "copied" : "copy"}
                </button>
              </div>
              <div className="text-small text-zinc-500">This finishes by itself once you approve it. The code expires in 15 minutes.</div>
              <button type="button" className="btn" onClick={() => act("cancel")}>Cancel</button>
            </div>
          ) : login?.state === "starting" ? (
            <div className="text-zinc-400">Starting…</div>
          ) : (
            <>
              {login?.state === "done" && <div className="text-emerald-300">Signed in. New Codex sessions on {machine.id} use this login.</div>}
              {login?.state === "error" && <div className="text-red-300">{login.error}</div>}
              <button type="button" className="btn-primary" onClick={() => act("login")}>
                {a?.loggedIn ? "Sign in again" : "Sign in with ChatGPT"}
              </button>
            </>
          )}
          {err && <div className="text-red-300">{err}</div>}
        </div>
      )}
    </Sheet>
  );
}
