// Admin view of app sessions (the design notes): the sessions
// tools such as the trading desk run through AI Home. They live in each app's
// own store and never appear in the session list; this page is for debugging
// them. /admin/apps, /admin/apps/<app>, /admin/apps/<app>/<session id>.
import { useEffect, useState } from "react";
import { fmtAgo, fmtDateTime, fmtTokens } from "./api";
import type { Message, Session } from "./types";
import { Conversation } from "./Conversation";
import { NavToggle } from "./ui";

interface AppRow {
  app: string;
  sessions: number;
  active: number;
  lastAt: number | null;
  tokens7d: number;
  tokens30d: number;
  running: number;
  errors: { id: string; error: string | null }[];
}
interface Hosted {
  state: string;
  machine: string;
  model: string | null;
  mode: string | null;
  error: string | null;
}

async function get<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(path, { credentials: "same-origin", headers: init.body ? { "content-type": "application/json" } : undefined, ...init });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(body.error ?? r.statusText));
  return body as T;
}

function parsePath(): { app: string | null; id: string | null } {
  const m = location.pathname.match(/^\/admin\/apps(?:\/([a-z0-9-]+))?(?:\/([0-9a-f-]{36}))?\/?$/);
  return { app: m?.[1] ?? null, id: m?.[2] ?? null };
}

export function AppsAdmin({ onToggleNav }: { onToggleNav: () => void }) {
  const [where, setWhere] = useState(parsePath);
  useEffect(() => {
    const f = () => setWhere(parsePath());
    window.addEventListener("popstate", f);
    return () => window.removeEventListener("popstate", f);
  }, []);
  const go = (url: string) => {
    history.pushState(null, "", url);
    setWhere(parsePath());
  };
  return (
    <div className="h-full flex flex-col min-w-0">
      <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 flex items-center gap-2 min-w-0">
        <NavToggle onClick={onToggleNav} />
        <button type="button" className="text-title font-medium hover:text-zinc-300" onClick={() => go("/admin/apps")}>
          Apps
        </button>
        {where.app && (
          <>
            <span className="text-zinc-600">/</span>
            <button type="button" className="text-title hover:text-zinc-300 truncate" onClick={() => go(`/admin/apps/${where.app}`)}>
              {where.app}
            </button>
          </>
        )}
        {where.id && <span className="text-small text-zinc-500 truncate">/ {where.id.slice(0, 8)}</span>}
        <span className="ml-auto text-meta text-zinc-600 max-sm:hidden">app sessions, kept apart from yours</span>
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin">
        {where.app && where.id ? <AppSession app={where.app} id={where.id} /> : where.app ? <AppSessions app={where.app} onOpen={(id) => go(`/admin/apps/${where.app}/${id}`)} /> : <AppList onOpen={(a) => go(`/admin/apps/${a}`)} />}
      </div>
    </div>
  );
}

function AppList({ onOpen }: { onOpen: (app: string) => void }) {
  const [apps, setApps] = useState<AppRow[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let gone = false;
    const load = () =>
      get<{ apps: AppRow[] }>("/api/admin/apps")
        .then((r) => !gone && setApps(r.apps))
        .catch((e) => !gone && setErr(e.message));
    load();
    const t = setInterval(load, 10_000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, []);
  if (err) return <p className="p-4 text-red-400 text-small">{err}</p>;
  if (!apps) return <p className="p-4 text-zinc-500 text-small">loading…</p>;
  return (
    <div>
    {!apps.length && <p className="p-4 text-zinc-500 text-small">No app has started a session yet.</p>}
    <ul className="divide-y divide-zinc-800/80">
      {apps.map((a) => (
        <li key={a.app}>
          <button type="button" className="w-full text-left px-4 py-3 hover:bg-zinc-900/60" onClick={() => onOpen(a.app)}>
            <div className="flex items-baseline gap-2">
              <span className="font-medium">{a.app}</span>
              {a.running > 0 && <span className="text-meta text-emerald-400">{a.running} running</span>}
              {a.errors.length > 0 && <span className="text-meta text-red-400">{a.errors.length} in error</span>}
              <span className="ml-auto text-meta text-zinc-500">{a.lastAt ? fmtAgo(a.lastAt) : "never"}</span>
            </div>
            <div className="text-small text-zinc-500">
              {a.sessions} sessions ({a.active} active) · tokens {fmtTokens(a.tokens7d)} in 7 days, {fmtTokens(a.tokens30d)} in 30
            </div>
            {a.errors.map((e) => (
              <div key={e.id} className="text-meta text-red-400/80 truncate">
                {e.id.slice(0, 8)}: {e.error}
              </div>
            ))}
          </button>
        </li>
      ))}
    </ul>
    <Adopt apps={apps.map((a) => a.app)} />
    </div>
  );
}

/** Move sessions an app started before app stores existed out of the owner's archive. */
function Adopt({ apps }: { apps: string[] }) {
  const [app, setApp] = useState("");
  const [prefix, setPrefix] = useState("");
  const [found, setFound] = useState<{ id: string; name: string; last_at: number | null }[] | null>(null);
  const [note, setNote] = useState("");
  const call = (dryRun: boolean) =>
    get<{ sessions?: { id: string; name: string; last_at: number | null }[]; moved?: number }>(`/api/admin/apps/${app.trim()}/adopt`, { method: "POST", body: JSON.stringify({ prefix, dryRun }) });
  return (
    <form
      className="m-4 p-3 rounded border border-zinc-800 space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        setNote("");
        call(true)
          .then((r) => setFound(r.sessions ?? []))
          .catch((er) => setNote(er.message));
      }}
    >
      <div className="text-small text-zinc-400">Move sessions from your archive into an app (sessions a tool started before app stores existed).</div>
      <div className="flex flex-wrap gap-2">
        <input className="inp !w-48" list="aih-apps" placeholder="app (service name)" value={app} onChange={(e) => (setApp(e.target.value), setFound(null))} />
        <datalist id="aih-apps">{apps.map((a) => <option key={a} value={a} />)}</datalist>
        <input className="inp flex-1 min-w-40" placeholder="session name starts with, e.g. desk ·" value={prefix} onChange={(e) => (setPrefix(e.target.value), setFound(null))} />
        <button type="submit" className="btn" disabled={!app.trim() || prefix.trim().length < 3}>
          preview
        </button>
      </div>
      {found && (
        <div className="space-y-1">
          <div className="text-small text-zinc-400">{found.length} session(s) match:</div>
          <ul className="text-meta text-zinc-500 max-h-48 overflow-auto">
            {found.map((f) => (
              <li key={f.id} className="truncate">
                {f.name} · {fmtAgo(f.last_at)}
              </li>
            ))}
          </ul>
          {found.length > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() =>
                call(false)
                  .then((r) => (setNote(`Moved ${r.moved ?? 0} session(s) into ${app.trim()}.`), setFound(null)))
                  .catch((er) => setNote(er.message))
              }
            >
              move {found.length} into {app.trim()}
            </button>
          )}
        </div>
      )}
      {note && <div className="text-small text-amber-400">{note}</div>}
    </form>
  );
}

function AppSessions({ app, onOpen }: { app: string; onOpen: (id: string) => void }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [rows, setRows] = useState<(Session & { snippet?: string })[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let gone = false;
    const p = new URLSearchParams({ status, limit: "200" });
    if (q.trim()) p.set("q", q.trim());
    const load = () =>
      get<{ sessions: (Session & { snippet?: string })[] }>(`/api/apps/${app}/sessions?${p}`)
        .then((r) => !gone && (setRows(r.sessions), setErr("")))
        .catch((e) => !gone && setErr(e.message));
    const t0 = setTimeout(load, q ? 250 : 0);
    const t = setInterval(load, 10_000);
    return () => {
      gone = true;
      clearTimeout(t0);
      clearInterval(t);
    };
  }, [app, q, status]);
  return (
    <div>
      <div className="px-3 sm:px-4 py-2 flex gap-2 items-center border-b border-zinc-800/80">
        <input className="inp flex-1 min-w-0" placeholder={`search ${app}'s transcripts`} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="inp !w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="status">
          <option value="all">all</option>
          <option value="active">active</option>
          <option value="archived">archived</option>
        </select>
      </div>
      {err && <p className="p-4 text-red-400 text-small">{err}</p>}
      {!rows ? (
        <p className="p-4 text-zinc-500 text-small">loading…</p>
      ) : !rows.length ? (
        <p className="p-4 text-zinc-500 text-small">No sessions.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/80">
          {rows.map((s) => (
            <li key={s.id}>
              <button type="button" className="w-full text-left px-4 py-2.5 hover:bg-zinc-900/60" onClick={() => onOpen(s.id)}>
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="truncate">{s.display_name}</span>
                  {s.runtime?.startsWith("hosted") && <span className="text-meta text-emerald-400 shrink-0">{s.runtime === "hosted-running" ? "running" : "idle"}</span>}
                  <span className="ml-auto text-meta text-zinc-500 shrink-0">{fmtAgo(s.last_at)}</span>
                </div>
                <div className="text-meta text-zinc-500 truncate">
                  {s.models.join(", ") || "—"} · {s.turns} turns · {fmtTokens(s.input_tokens + s.output_tokens + s.cache_create)} tokens
                </div>
                {s.snippet && <div className="text-meta text-zinc-400 truncate" dangerouslySetInnerHTML={{ __html: s.snippet }} />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AppSession({ app, id }: { app: string; id: string }) {
  const [s, setS] = useState<Session | null>(null);
  const [hosted, setHosted] = useState<Hosted | null>(null);
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [spawn, setSpawn] = useState<Record<string, unknown> | null>(null);
  const [showSpawn, setShowSpawn] = useState(false);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const base = `/api/apps/${app}/sessions/${id}`;
  const running = hosted && hosted.state !== "stopped" && hosted.state !== "idle";

  async function load() {
    const r = await get<{ session: Session; hosted: Hosted | null }>(base);
    setS(r.session);
    setHosted(r.hosted);
    const m = await get<{ messages: Message[] }>(`${base}/messages?limit=600`);
    setMsgs(m.messages);
  }
  useEffect(() => {
    let gone = false;
    load().catch((e) => !gone && setNote(e.message));
    get<{ spawn: Record<string, unknown> | null }>(`/api/admin/apps/${app}/spawn/${id}`)
      .then((r) => !gone && setSpawn(r.spawn))
      .catch(() => {});
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app, id]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => load().catch(() => {}), 4_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, app, id]);

  async function act(path: string, body?: unknown) {
    setNote("");
    try {
      await get(`${base}/${path}`, { method: "POST", body: body ? JSON.stringify(body) : undefined });
      setTimeout(() => load().catch(() => {}), 800);
    } catch (e) {
      setNote((e as Error).message);
    }
  }

  return (
    <div className="flex flex-col min-h-full">
      <div className="px-3 sm:px-4 py-2 border-b border-zinc-800/80 space-y-1">
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="font-medium truncate">{s?.display_name ?? id.slice(0, 8)}</span>
          <span className="ml-auto text-meta text-zinc-500 shrink-0">{hosted ? hosted.state : "stopped"}</span>
        </div>
        <div className="text-meta text-zinc-500">
          {s ? `${s.machine} · ${s.models.join(", ") || "—"} · started ${fmtDateTime(s.started_at)} · last ${fmtAgo(s.last_at)} · ${s.turns} turns` : ""}
          {hosted?.mode ? ` · mode ${hosted.mode}` : ""}
        </div>
        {hosted?.error && <div className="text-small text-red-400 break-words">{hosted.error}</div>}
        <div className="flex gap-3 text-small">
          <button type="button" className="text-zinc-400 hover:text-zinc-200" onClick={() => setShowSpawn((v) => !v)}>
            {showSpawn ? "hide" : "show"} spawn config
          </button>
          {hosted && hosted.state !== "stopped" && (
            <button type="button" className="text-red-400 hover:text-red-300" onClick={() => act("stop")}>
              stop
            </button>
          )}
          <button type="button" className="text-zinc-400 hover:text-zinc-200" onClick={() => load().catch((e) => setNote(e.message))}>
            refresh
          </button>
        </div>
        {showSpawn && <pre className="text-meta text-zinc-400 whitespace-pre-wrap break-words bg-zinc-900/60 rounded p-2 max-h-80 overflow-auto">{spawn ? JSON.stringify(spawn, null, 2) : "Not recorded (started before the agent reported spawn configs)."}</pre>}
        {note && <div className="text-small text-amber-400">{note}</div>}
      </div>
      <div className="flex-1 px-1 sm:px-3 py-2">
        <Conversation messages={msgs} sessionId={id} />
      </div>
      <form
        className="sticky bottom-0 bg-zinc-950 border-t border-zinc-800/80 px-3 py-2 flex gap-2 safe-bottom"
        onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          void act("send", { text: text.trim() });
          setText("");
        }}
      >
        <input className="inp flex-1 min-w-0" placeholder="send a turn (to reproduce a fault)" value={text} onChange={(e) => setText(e.target.value)} />
        <button type="submit" className="btn" disabled={!text.trim()}>
          send
        </button>
      </form>
    </div>
  );
}
