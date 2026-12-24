import { useEffect, useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";
import { api, ApiError } from "./api";

type Sso = { loginUrl: string; label: string } | null;

export function Login({ setup, central, oidc, onDone }: { setup: boolean; central: Sso; oidc: Sso; onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function passkey() {
    setErr("");
    try {
      const { ceremonyId, options } = await api.passkeyLoginOptions();
      const response = await startAuthentication({ optionsJSON: options as never });
      await api.passkeyLoginVerify({ ceremonyId, response });
      onDone();
    } catch (e) {
      if ((e as Error).name !== "NotAllowedError") setErr((e as Error).message);
    }
  }

  useEffect(() => {
    if (!setup) void passkey();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup]);

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setErr("");
    try {
      if (setup) await api.setup({ username, password, displayName, code });
      else await api.login({ username, password });
      onDone();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : "login failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="safe-top safe-bottom h-full flex items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-xs space-y-3">
        <div className="flex items-center gap-2 mb-6">
          <img src="/icon.svg" className="w-8 h-8" alt="" />
          <div>
            <div className="font-semibold">AI Home</div>
            <div className="text-ui text-zinc-500">{setup ? "First run: create your account" : "Sign in"}</div>
          </div>
        </div>
        {setup && (
          <>
            {/* Nobody else can claim the account: the code is in the hub's log. */}
            <input className="inp font-mono" placeholder="setup code" value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="characters" autoComplete="one-time-code" />
            <div className="text-small text-zinc-500">
              Printed in the hub's log: <code>docker logs ai-home</code>
            </div>
          </>
        )}
        <input className="inp" placeholder="username" value={username} onChange={(e) => setUsername(e.target.value)} autoCapitalize="none" />
        {setup && <input className="inp" placeholder="display name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />}
        <input className="inp" type="password" placeholder="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {err && <div className="text-ui text-red-400">{err}</div>}
        <button className="btn-primary w-full" disabled={busy}>
          {setup ? "Create account" : "Sign in"}
        </button>
        {!setup && (
          <button type="button" className="btn w-full" onClick={passkey}>
            Use passkey
          </button>
        )}
        {oidc && (
          // OpenID Connect (oidc plugin, server/oidc.ts). On first run the first
          // allowed sign-in creates the account, so no setup code is needed.
          <a className="btn w-full block text-center" href={`${oidc.loginUrl}?rd=${encodeURIComponent(location.pathname + location.search)}`}>
            {oidc.label}
          </a>
        )}
        {!setup && central && (
          // Central sign-in (when configured): an extra way in. The hub asks
          // the auth service itself (server/centralAuth.ts); this login stays regardless.
          <a className="btn w-full block text-center" href={`${central.loginUrl}/login?rd=${encodeURIComponent(location.origin + "/")}`}>
            {central.label}
          </a>
        )}
      </form>
    </div>
  );
}
