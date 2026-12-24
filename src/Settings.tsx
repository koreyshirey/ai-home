// Settings (docs/USING.md "Settings"): base prompt, skills and MCP servers every
// machine applies to the sessions it hosts (Claude and Codex alike), the
// optional plugins, and, read-only, what each machine already provides from
// its own ~/.claude / ~/.codex setup. /settings, sections in ?s=.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, fmtAgo } from "./api";
import type { Machine, McpItem, McpTransport, PluginField, PluginView, SettingsView, SkillItem } from "./types";
import { Chip, NavToggle, toast } from "./ui";
import { useLive } from "./useLive";
import { claudeLoginBroken, openLogin } from "./ClaudeLogin";

type Section = "accounts" | "prompt" | "skills" | "mcp" | "plugins" | "machines";
const SECTIONS: { key: Section; label: string }[] = [
  { key: "accounts", label: "Accounts" },
  { key: "prompt", label: "Base prompt" },
  { key: "skills", label: "Skills" },
  { key: "mcp", label: "MCP servers" },
  { key: "plugins", label: "Plugins" },
  { key: "machines", label: "On each machine" },
];
const MASK = "********";

function sectionFromUrl(): Section {
  const s = new URLSearchParams(location.search).get("s");
  return SECTIONS.some((x) => x.key === s) ? (s as Section) : "accounts";
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Settings({ onToggleNav, machines }: { onToggleNav: () => void; machines: Machine[] }) {
  const [section, setSection] = useState<Section>(sectionFromUrl);
  const [view, setView] = useState<SettingsView | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    api
      .settings()
      .then((v) => {
        setView(v);
        setErr("");
      })
      .catch((e) => setErr(errText(e)));
  }, []);
  useEffect(load, [load]);
  useLive((e) => {
    if (e.t === "settings" || e.t === "resync") load();
  });
  const pick = (s: Section) => {
    setSection(s);
    history.replaceState(null, "", `/settings${s === "accounts" ? "" : `?s=${s}`}`);
  };
  const old = machines.filter((m) => m.online && m.hosts && !m.settings);
  async function importFile(f: File | undefined, input: HTMLInputElement) {
    input.value = "";
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const what = [data.basePrompt ? "the base prompt" : "", `${data.skills?.length ?? 0} skills`, `${data.mcpServers?.length ?? 0} MCP servers`, data.plugins ? "plugin settings" : ""].filter(Boolean).join(", ");
      if (!window.confirm(`Import ${what} from ${f.name}?\n\nItems with the same name are replaced; everything else stays. Stored secrets are kept.`)) return;
      const r = await api.importSettings(data);
      toast(`Imported ${r.imported.join(", ")}`);
      load();
    } catch (e) {
      toast(`Import failed: ${errText(e)}`, { tone: "error" });
    }
  }

  return (
    <div className="h-full flex flex-col min-w-0">
      <header className="border-b border-zinc-800/80 px-3 sm:px-4 py-2 flex items-center gap-2 min-w-0">
        <NavToggle onClick={onToggleNav} />
        <span className="text-title font-medium">Settings</span>
        <span className="ml-auto flex items-center gap-2">
          {/* One JSON file, secrets left out: keep it in a private repo, or share it. */}
          <a className="btn !py-0.5 !px-2 text-small" href="/api/settings/export" download title="Download every setting except secrets as one JSON file">
            Export
          </a>
          <label className="btn !py-0.5 !px-2 text-small cursor-pointer" title="Load a settings file: items with the same name are replaced, others stay; stored secrets are kept">
            Import
            <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => importFile(e.target.files?.[0], e.target)} />
          </label>
          {view && <span className="text-meta text-zinc-600 font-mono hidden sm:inline" title="what the machines hold; changes with every save">rev {view.rev}</span>}
        </span>
      </header>
      <div className="px-3 sm:px-4 py-2 flex gap-1.5 flex-wrap border-b border-zinc-800/60">
        {SECTIONS.map((s) => (
          <Chip key={s.key} active={section === s.key} onClick={() => pick(s.key)}>
            {s.label}
          </Chip>
        ))}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin">
        <div className="max-w-3xl px-3 sm:px-4 py-3 space-y-3">
          {old.length > 0 && section !== "plugins" && section !== "accounts" && (
            <div className="text-small text-amber-300">
              {old.map((m) => m.id).join(", ")}: agent too old to apply Settings — update it (docs/INSTALL.md). Its sessions run without the base prompt, skills and MCP servers below.
            </div>
          )}
          {err && <div className="text-small text-red-300">{err}</div>}
          {!view ? (
            !err && <div className="text-small text-zinc-500">Loading…</div>
          ) : section === "accounts" ? (
            <AccountsSection view={view} machines={machines} onSaved={load} />
          ) : section === "prompt" ? (
            <PromptSection view={view} onSaved={load} />
          ) : section === "skills" ? (
            <SkillsSection skills={view.skills} onChanged={load} />
          ) : section === "mcp" ? (
            <McpSection servers={view.mcpServers} onChanged={load} />
          ) : section === "plugins" ? (
            <PluginsSection plugins={view.plugins} onChanged={load} />
          ) : (
            <MachinesSection view={view} machines={machines} />
          )}
        </div>
      </div>
    </div>
  );
}

function Intro({ children }: { children: ReactNode }) {
  return <p className="text-small text-zinc-500">{children}</p>;
}

function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <label className={`inline-flex items-center gap-1.5 text-ui ${disabled ? "opacity-50" : "cursor-pointer"}`}>
      <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label && <span>{label}</span>}
    </label>
  );
}

function Card({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 space-y-2">{children}</div>;
}

// ── accounts: default harness, each machine's model logins ────────────────
const HARNESS_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex (ChatGPT)" };

function AccountsSection({ view, machines, onSaved }: { view: SettingsView; machines: Machine[]; onSaved: () => void }) {
  const hosts = machines.filter((m) => m.hosts || m.online);
  const harnesses = [...new Set(["claude", ...hosts.flatMap((m) => m.providers ?? [])])];
  const cur = view.general?.defaultProvider ?? "claude";
  async function setDefault(p: string) {
    try {
      await api.saveGeneral({ defaultProvider: p });
      toast(`New sessions start with ${HARNESS_LABEL[p] ?? p}`);
      onSaved();
    } catch (e) {
      toast(errText(e), { tone: "error" });
    }
  }
  return (
    <div className="space-y-3">
      <Card>
        <label className="flex items-center gap-2 text-ui flex-wrap">
          <span>New sessions start with</span>
          <select className="inp !py-1 !w-auto" value={cur} onChange={(e) => setDefault(e.target.value)}>
            {harnesses.map((h) => (
              <option key={h} value={h}>
                {HARNESS_LABEL[h] ?? h}
              </option>
            ))}
          </select>
        </label>
        <Intro>You can still pick any model in New session. A machine that can't run the default falls back to Claude.</Intro>
      </Card>
      <Intro>
        Each machine runs sessions under its own subscription logins. Sign in or renew here; the credentials stay on the machine, and the hub never sees them.
      </Intro>
      {hosts.length === 0 && <div className="text-small text-zinc-500">No machine has connected yet (docs/INSTALL.md).</div>}
      {hosts.map((m) => (
        <Card key={m.id}>
          <div className="flex items-center gap-2">
            <span className="font-medium">{m.id}</span>
            <span className="text-small text-zinc-500">{m.online ? "online" : "offline"}</span>
          </div>
          <LoginRow
            label="Claude"
            status={!m.cauth ? "agent too old to sign in from here" : m.claude == null ? "checking…" : claudeLoginBroken(m) ? (m.claude.broken ? "login expired" : "not signed in") : `signed in${m.claude.subscriptionType ? ` · ${m.claude.subscriptionType}` : ""}${m.claude.expiresAt ? ` · renews by ${new Date(m.claude.expiresAt).toLocaleDateString()}` : ""}`}
            bad={!!m.cauth && claudeLoginBroken(m)}
            disabled={!m.online || !m.cauth}
            button={claudeLoginBroken(m) ? "Sign in" : "Sign in again"}
            onClick={() => openLogin(m.id, "claude")}
          />
          {(m.providers ?? []).includes("codex") && (
            <LoginRow
              label="Codex"
              status={!m.xauth ? "agent too old to sign in from here" : m.codex == null ? "checking…" : m.codex.loggedIn ? `signed in${m.codex.method ? ` · ${m.codex.method}` : ""}` : "not signed in"}
              bad={!!m.xauth && m.codex?.loggedIn === false}
              disabled={!m.online || !m.xauth}
              button={m.codex?.loggedIn ? "Sign in again" : "Sign in"}
              onClick={() => openLogin(m.id, "codex")}
            />
          )}
        </Card>
      ))}
    </div>
  );
}

function LoginRow({ label, status, bad, disabled, button, onClick }: { label: string; status: string; bad: boolean; disabled: boolean; button: string; onClick: () => void }) {
  return (
    <div className="flex items-center gap-2 text-ui flex-wrap">
      <span className="w-16 text-zinc-400">{label}</span>
      <span className={bad ? "text-red-300" : "text-zinc-300"}>{status}</span>
      <button type="button" className={`${bad ? "btn-primary" : "btn"} !py-0.5 !px-2 ml-auto text-small`} disabled={disabled} onClick={onClick}>
        {button}
      </button>
    </div>
  );
}

// ── base prompt ───────────────────────────────────────────────────────────
function PromptSection({ view, onSaved }: { view: SettingsView; onSaved: () => void }) {
  const [text, setText] = useState(view.prompt.text);
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(view.prompt.text), [view.prompt.text]);
  const dirty = text !== view.prompt.text;
  const save = async () => {
    setBusy(true);
    try {
      await api.savePrompt(text);
      toast("Base prompt saved");
      onSaved();
    } catch (e) {
      toast(errText(e), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <Intro>
        Added to the instructions of every session AI Home starts, on every machine and harness (Claude and Codex). It applies to sessions started after you save; it never changes the
        machines' own ~/.claude or ~/.codex files.
      </Intro>
      <textarea className="inp font-mono text-small min-h-[16rem] w-full" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Answer briefly. Never push to main without asking." />
      <div className="flex items-center gap-2">
        <button type="button" className="btn-primary" disabled={busy || !dirty} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </button>
        {dirty && (
          <button type="button" className="btn" onClick={() => setText(view.prompt.text)}>
            Revert
          </button>
        )}
        <span className="ml-auto text-meta text-zinc-500">
          {text.length.toLocaleString()} characters{view.prompt.updatedAt ? ` · saved ${fmtAgo(view.prompt.updatedAt)}` : ""}
        </span>
      </div>
    </div>
  );
}

// ── skills ────────────────────────────────────────────────────────────────
function SkillsSection({ skills, onChanged }: { skills: SkillItem[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<string | null>(null); // id, or "new"
  const run = async (p: Promise<unknown>, ok: string) => {
    try {
      await p;
      toast(ok);
      onChanged();
      return true;
    } catch (e) {
      toast(errText(e), { tone: "error" });
      return false;
    }
  };
  return (
    <div className="space-y-2">
      <Intro>
        A skill is a named set of instructions. A session sees each skill's name and description and loads the body when the task calls for it. Every hosted session gets the enabled ones,
        Claude and Codex alike.
      </Intro>
      {skills.length === 0 && editing !== "new" && <div className="text-small text-zinc-500">No skills yet.</div>}
      {skills.map((s) =>
        editing === s.id ? (
          <SkillForm key={s.id} skill={s} onCancel={() => setEditing(null)} onSave={async (b) => (await run(api.saveSkill(s.id, b), "Skill saved")) && setEditing(null)} />
        ) : (
          <Card key={s.id}>
            <div className="flex items-center gap-2 min-w-0">
              <Toggle on={s.enabled} onChange={(v) => run(api.saveSkill(s.id, { enabled: v }), v ? `${s.name} on` : `${s.name} off`)} />
              <span className="font-mono text-body truncate">{s.name}</span>
              <span className="ml-auto flex gap-2 shrink-0">
                <button type="button" className="btn !py-0.5 !px-2" onClick={() => setEditing(s.id)}>
                  Edit
                </button>
                <button type="button" className="btn !py-0.5 !px-2 text-red-300" onClick={() => confirm(`Delete the skill ${s.name}?`) && run(api.deleteSkill(s.id), "Skill deleted")}>
                  Delete
                </button>
              </span>
            </div>
            <div className="text-small text-zinc-400">{s.description}</div>
            <div className="text-meta text-zinc-600">{s.body.length.toLocaleString()} characters</div>
          </Card>
        ),
      )}
      {editing === "new" ? (
        <SkillForm onCancel={() => setEditing(null)} onSave={async (b) => (await run(api.addSkill(b), "Skill added")) && setEditing(null)} />
      ) : (
        <button type="button" className="btn" onClick={() => setEditing("new")}>
          + Add skill
        </button>
      )}
    </div>
  );
}

function SkillForm({ skill, onSave, onCancel }: { skill?: SkillItem; onSave: (b: Partial<SkillItem>) => void; onCancel: () => void }) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [body, setBody] = useState(skill?.body ?? "");
  const [enabled, setEnabled] = useState(skill?.enabled ?? true);
  return (
    <Card>
      <label className="block space-y-1">
        <span className="text-small text-zinc-400">Name</span>
        <input className="inp w-full font-mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="release-notes" />
      </label>
      <label className="block space-y-1">
        <span className="text-small text-zinc-400">Description: what it is for and when to use it</span>
        <input className="inp w-full" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Write release notes from the git log. Use when asked for a changelog." />
      </label>
      <label className="block space-y-1">
        <span className="text-small text-zinc-400">Instructions (markdown)</span>
        <textarea className="inp w-full font-mono text-small min-h-[12rem]" value={body} onChange={(e) => setBody(e.target.value)} />
      </label>
      <div className="flex items-center gap-2">
        <Toggle on={enabled} onChange={setEnabled} label="enabled" />
        <span className="ml-auto flex gap-2">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn-primary" onClick={() => onSave({ name, description, body, enabled })}>
            Save
          </button>
        </span>
      </div>
    </Card>
  );
}

// ── MCP servers ───────────────────────────────────────────────────────────
const target = (s: McpItem) => (s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url);
const harnessLabel = (h: string) => (h === "claude" ? "Claude" : h === "codex" ? "Codex" : h);

function McpSection({ servers, onChanged }: { servers: McpItem[]; onChanged: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const run = async (p: Promise<unknown>, ok: string) => {
    try {
      await p;
      toast(ok);
      onChanged();
      return true;
    } catch (e) {
      toast(errText(e), { tone: "error" });
      return false;
    }
  };
  return (
    <div className="space-y-2">
      <Intro>Tools every hosted session gets, in both Claude and Codex unless you pick one. Secret values (env, headers) are stored on the hub and shown masked.</Intro>
      {servers.length === 0 && editing !== "new" && <div className="text-small text-zinc-500">No MCP servers yet.</div>}
      {servers.map((s) =>
        editing === s.id ? (
          <McpForm key={s.id} server={s} onCancel={() => setEditing(null)} onSave={async (b) => (await run(api.saveMcp(s.id, b), "MCP server saved")) && setEditing(null)} />
        ) : (
          <Card key={s.id}>
            <div className="flex items-center gap-2 min-w-0">
              <Toggle on={s.enabled} onChange={(v) => run(api.saveMcp(s.id, { enabled: v }), v ? `${s.name} on` : `${s.name} off`)} />
              <span className="font-mono text-body truncate">{s.name}</span>
              <span className="text-meta text-zinc-500 uppercase">{s.transport}</span>
              <span className="ml-auto flex gap-2 shrink-0">
                <button type="button" className="btn !py-0.5 !px-2" onClick={() => setEditing(s.id)}>
                  Edit
                </button>
                <button type="button" className="btn !py-0.5 !px-2 text-red-300" onClick={() => confirm(`Delete the MCP server ${s.name}?`) && run(api.deleteMcp(s.id), "MCP server deleted")}>
                  Delete
                </button>
              </span>
            </div>
            <div className="text-small text-zinc-400 font-mono break-all">{target(s)}</div>
            <div className="flex gap-1.5 flex-wrap text-meta">
              {(s.harnesses.length ? s.harnesses : ["claude", "codex"]).map((h) => (
                <span key={h} className="px-1.5 rounded bg-zinc-800 text-zinc-300">
                  {harnessLabel(h)}
                </span>
              ))}
              {Object.keys(s.env).length > 0 && <span className="text-zinc-500">env: {Object.keys(s.env).join(", ")}</span>}
              {Object.keys(s.headers).length > 0 && <span className="text-zinc-500">headers: {Object.keys(s.headers).join(", ")}</span>}
            </div>
          </Card>
        ),
      )}
      {editing === "new" ? (
        <McpForm onCancel={() => setEditing(null)} onSave={async (b) => (await run(api.addMcp(b), "MCP server added")) && setEditing(null)} />
      ) : (
        <button type="button" className="btn" onClick={() => setEditing("new")}>
          + Add MCP server
        </button>
      )}
    </div>
  );
}

const toLines = (m: Record<string, string>) =>
  Object.entries(m)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
function fromLines(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of s.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1);
  }
  return out;
}

function McpForm({ server, onSave, onCancel }: { server?: McpItem; onSave: (b: Partial<McpItem>) => void; onCancel: () => void }) {
  const [name, setName] = useState(server?.name ?? "");
  const [transport, setTransport] = useState<McpTransport>(server?.transport ?? "stdio");
  const [command, setCommand] = useState(server?.command ?? "");
  const [args, setArgs] = useState((server?.args ?? []).join("\n"));
  const [url, setUrl] = useState(server?.url ?? "");
  const [env, setEnv] = useState(toLines(server?.env ?? {}));
  const [headers, setHeaders] = useState(toLines(server?.headers ?? {}));
  const [harnesses, setHarnesses] = useState<string[]>(server?.harnesses?.length ? server.harnesses : ["claude", "codex"]);
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const flip = (h: string, on: boolean) => setHarnesses((l) => (on ? [...new Set([...l, h])] : l.filter((x) => x !== h)));
  const submit = () =>
    onSave({
      name,
      transport,
      command,
      args: args.split("\n").map((a) => a.trim()).filter(Boolean),
      url,
      env: fromLines(env),
      headers: fromLines(headers),
      // Both ticked = all harnesses (also any added later).
      harnesses: harnesses.length === 2 ? [] : harnesses,
      enabled,
    });
  return (
    <Card>
      <div className="grid sm:grid-cols-2 gap-2">
        <label className="block space-y-1">
          <span className="text-small text-zinc-400">Name</span>
          <input className="inp w-full font-mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="fetch" />
        </label>
        <label className="block space-y-1">
          <span className="text-small text-zinc-400">Transport</span>
          <select className="inp w-full" value={transport} onChange={(e) => setTransport(e.target.value as McpTransport)}>
            <option value="stdio">stdio (a program on the machine)</option>
            <option value="http">http (streamable HTTP)</option>
            <option value="sse">sse</option>
          </select>
        </label>
      </div>
      {transport === "stdio" ? (
        <>
          <label className="block space-y-1">
            <span className="text-small text-zinc-400">Command (must exist on each machine)</span>
            <input className="inp w-full font-mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" />
          </label>
          <label className="block space-y-1">
            <span className="text-small text-zinc-400">Arguments, one per line</span>
            <textarea className="inp w-full font-mono text-small min-h-[4rem]" value={args} onChange={(e) => setArgs(e.target.value)} placeholder={"-y\n@modelcontextprotocol/server-everything"} />
          </label>
          <label className="block space-y-1">
            <span className="text-small text-zinc-400">Environment, KEY=value per line</span>
            <textarea className="inp w-full font-mono text-small min-h-[3rem]" value={env} onChange={(e) => setEnv(e.target.value)} placeholder="API_TOKEN=…" />
          </label>
        </>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-small text-zinc-400">URL</span>
            <input className="inp w-full font-mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" />
          </label>
          <label className="block space-y-1">
            <span className="text-small text-zinc-400">Headers, Name=value per line</span>
            <textarea className="inp w-full font-mono text-small min-h-[3rem]" value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder="Authorization=Bearer …" />
          </label>
        </>
      )}
      {(env.includes(MASK) || headers.includes(MASK)) && <div className="text-meta text-zinc-500">{MASK} keeps the stored value.</div>}
      <div className="flex items-center gap-3 flex-wrap">
        <span className="text-small text-zinc-400">Harnesses</span>
        <Toggle on={harnesses.includes("claude")} onChange={(v) => flip("claude", v)} label="Claude" />
        <Toggle on={harnesses.includes("codex")} onChange={(v) => flip("codex", v)} label="Codex" />
        <Toggle on={enabled} onChange={setEnabled} label="enabled" />
        <span className="ml-auto flex gap-2">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={!harnesses.length} onClick={submit}>
            Save
          </button>
        </span>
      </div>
    </Card>
  );
}

// ── plugins ───────────────────────────────────────────────────────────────
function PluginsSection({ plugins, onChanged }: { plugins: PluginView[]; onChanged: () => void }) {
  return (
    <div className="space-y-2">
      <Intro>
        Optional integrations, each off until you switch it on. A field set by an environment variable on the hub is read-only here; anything you save here wins over the config file.
      </Intro>
      {plugins.map((p) => (
        <PluginCard key={p.id} plugin={p} onChanged={onChanged} />
      ))}
    </div>
  );
}

function fieldText(f: PluginField): string {
  if (f.value === undefined || f.value === null) return "";
  if (f.type === "json") return JSON.stringify(f.value, null, 2);
  return String(f.value);
}

function PluginCard({ plugin: p, onChanged }: { plugin: PluginView; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Record<string, string | boolean | null>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft({}), [p]);
  const save = async (b: { enabled?: boolean; values?: Record<string, unknown> }, ok: string) => {
    setBusy(true);
    try {
      await api.savePlugin(p.id, b);
      toast(ok);
      onChanged();
    } catch (e) {
      toast(errText(e), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const status = !p.enabled ? { t: "off", c: "bg-zinc-800 text-zinc-400" } : p.active ? { t: "on", c: "bg-emerald-500/15 text-emerald-300" } : { t: p.missing.length ? `needs: ${p.missing.join(", ")}` : "not running", c: "bg-amber-500/15 text-amber-300" };
  const dirty = Object.keys(draft).length > 0;
  return (
    <Card>
      <div className="flex items-center gap-2 min-w-0">
        <Toggle on={p.enabled} disabled={busy} onChange={(v) => save({ enabled: v }, `${p.name} ${v ? "on" : "off"}`)} />
        <span className="text-body font-medium truncate">{p.name}</span>
        <span className={`text-meta px-1.5 rounded truncate ${status.c}`}>{status.t}</span>
        <button type="button" className="ml-auto btn !py-0.5 !px-2 shrink-0" onClick={() => setOpen(!open)}>
          {open ? "Close" : "Configure"}
        </button>
      </div>
      <div className="text-small text-zinc-400">{p.description}</div>
      <div className="text-meta text-zinc-600">
        Docs: <span className="font-mono">{p.docs}</span>
      </div>
      {open && (
        <div className="pt-2 space-y-2.5 border-t border-zinc-800">
          {p.fields.map((f) => (
            <PluginFieldInput
              key={f.key}
              f={f}
              value={draft[f.key]}
              onChange={(v) =>
                setDraft((d) => {
                  const n = { ...d };
                  if (v === undefined) delete n[f.key];
                  else n[f.key] = v;
                  return n;
                })
              }
            />
          ))}
          <div className="flex gap-2 justify-end">
            {dirty && (
              <button type="button" className="btn" onClick={() => setDraft({})}>
                Revert
              </button>
            )}
            <button type="button" className="btn-primary" disabled={busy || !dirty} onClick={() => save({ values: draft }, `${p.name} saved`)}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

function PluginFieldInput({ f, value, onChange }: { f: PluginField; value: string | boolean | null | undefined; onChange: (v: string | boolean | null) => void }) {
  const shown = value === undefined ? (f.type === "boolean" ? !!f.value : fieldText(f)) : value === null ? (f.type === "json" ? JSON.stringify(f.default, null, 2) : String(f.default ?? "")) : value;
  const source = value === null ? "reverts to default/file on save" : value !== undefined ? "edited" : f.source === "env" ? `set by $${f.env}` : f.source === "app" ? "saved here" : f.source === "file" ? "from the config file" : "default";
  const common = { disabled: f.locked, className: `inp w-full ${f.type === "json" || f.type === "textarea" ? "font-mono text-small min-h-[5rem]" : ""} ${f.locked ? "opacity-60" : ""}` };
  return (
    <div className="space-y-1">
      <div className="flex items-baseline gap-2">
        <span className="text-small text-zinc-300">
          {f.label}
          {f.required && <span className="text-amber-300"> *</span>}
        </span>
        <span className="text-meta text-zinc-600">{source}</span>
        {!f.locked && f.source === "app" && value === undefined && (
          <button type="button" className="ml-auto text-meta text-zinc-500 hover:text-zinc-300" onClick={() => onChange(null)} title="drop the value saved here; fall back to the config file or default">
            clear
          </button>
        )}
      </div>
      {f.type === "boolean" ? (
        <Toggle on={!!shown} disabled={f.locked} onChange={(v) => onChange(v)} />
      ) : f.type === "textarea" || f.type === "json" ? (
        <textarea {...common} value={String(shown)} onChange={(e) => onChange(e.target.value)} placeholder={f.placeholder} />
      ) : (
        <input
          {...common}
          type={f.type === "number" ? "number" : f.type === "secret" ? "password" : "text"}
          // A stored secret shows empty; typing replaces it, "clear" drops it.
          value={f.type === "secret" && value === undefined ? "" : String(shown)}
          onChange={(e) => onChange(f.type === "secret" && e.target.value === "" ? (undefined as unknown as null) : e.target.value)}
          placeholder={f.type === "secret" && f.value === MASK ? "(set; type to replace)" : f.placeholder}
          autoComplete="off"
        />
      )}
      {f.help && <div className="text-meta text-zinc-500">{f.help}</div>}
    </div>
  );
}

// ── what the machines already have ────────────────────────────────────────
function MachinesSection({ view, machines }: { view: SettingsView; machines: Machine[] }) {
  const ids = [...new Set([...machines.map((m) => m.id), ...view.machines.map((m) => m.id)])];
  return (
    <div className="space-y-3">
      <Intro>
        What each machine already provides from its own setup (~/.claude, ~/.codex). Sessions get these too, alongside the base prompt, skills and MCP servers above. Read-only: change them on
        the machine.
      </Intro>
      {ids.length === 0 && <div className="text-small text-zinc-500">No machines yet.</div>}
      {ids.map((id) => {
        const m = machines.find((x) => x.id === id);
        const ctx = view.machines.find((x) => x.id === id);
        return (
          <Card key={id}>
            <div className="flex items-center gap-2">
              <span className="text-body font-medium">Already on {id}</span>
              <span className="ml-auto text-meta text-zinc-500">{m?.online ? "online" : "offline"}</span>
            </div>
            {m && m.online && m.hosts && !m.settings && <div className="text-small text-amber-300">Agent too old to apply Settings — update it.</div>}
            {!ctx ? (
              <div className="text-small text-zinc-500">{m?.online ? "This agent does not report its setup (update it)." : "Not reported yet: shows once the machine connects."}</div>
            ) : (
              <>
                {Object.entries(ctx.harnesses).map(([h, c]) => (
                  <div key={h} className="space-y-1.5">
                    <div className="text-small text-zinc-300 font-medium">{harnessLabel(h)}</div>
                    <Group title="Base prompt files" empty="none">
                      {c.prompts.map((p) => (
                        <details key={p.path} className="text-small">
                          <summary className="cursor-pointer text-zinc-400 font-mono break-all">
                            {p.path} <span className="text-zinc-600">· {p.chars.toLocaleString()} chars</span>
                          </summary>
                          <pre className="mt-1 whitespace-pre-wrap text-meta text-zinc-500 bg-zinc-950/50 rounded p-2">{p.preview}</pre>
                        </details>
                      ))}
                    </Group>
                    <Group title={`Skills · ${c.skills.length}`} empty="none">
                      {c.skills.map((s) => (
                        <div key={s.path || s.name} className="text-small">
                          <span className="font-mono text-zinc-300">{s.name}</span> <span className="text-zinc-500">{s.description}</span>
                        </div>
                      ))}
                    </Group>
                    <Group title={`MCP servers · ${c.mcpServers.length}`} empty="none">
                      {c.mcpServers.map((s) => (
                        <div key={s.name} className="text-small break-all">
                          <span className="font-mono text-zinc-300">{s.name}</span> <span className="text-meta text-zinc-500 uppercase">{s.type}</span> <span className="text-zinc-500 font-mono">{s.target}</span>
                        </div>
                      ))}
                    </Group>
                  </div>
                ))}
                <div className="text-meta text-zinc-600">reported {fmtAgo(ctx.at)}</div>
              </>
            )}
          </Card>
        );
      })}
    </div>
  );
}

function Group({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return (
    <div className="pl-2 border-l border-zinc-800 space-y-0.5">
      <div className="text-meta text-zinc-500 uppercase tracking-wide">{title}</div>
      {children.length ? children : <div className="text-small text-zinc-600">{empty}</div>}
    </div>
  );
}
