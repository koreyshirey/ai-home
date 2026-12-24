// Settings (docs/USING.md "Settings"): what the owner edits in the app and every
// machine applies to the sessions it hosts, whatever the harness.
//
//   - base prompt   appended to each hosted session's instructions
//   - skills        SKILL.md-style instructions a session loads when relevant
//   - MCP servers   tools every hosted session gets
//   - plugins       the optional integrations (pluginSpecs.ts)
//
// Stored in the main store's meta table. The hub sends the enabled prompt,
// skills and MCP servers to each agent on connect and on every change
// ({ t: "settings" }); the agent applies them per session (Claude: system
// prompt append, a local plugin for skills, mcpServers; Codex: developer
// instructions and per-session MCP config) and never writes ~/.claude or
// ~/.codex. Agents report what their machine already provides ({ t:
// "context" }); Settings shows it read-only. App sessions get none of this.
import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import config, { features } from "./config";
import { getMeta, setMeta } from "./db";
import { PLUGINS, applyPlugins, resolveField, pluginEnabled, type Layer } from "./pluginSpecs";

// ── store ─────────────────────────────────────────────────────────────────
export interface Skill { id: string; name: string; description: string; body: string; enabled: boolean; updatedAt: number }
export type Transport = "stdio" | "http" | "sse";
export interface McpServer {
  id: string;
  name: string;
  enabled: boolean;
  transport: Transport;
  command: string;
  args: string[];
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  /** Which harnesses get it; empty = all. */
  harnesses: string[];
  updatedAt: number;
}

const K = { prompt: "settings:prompt", skills: "settings:skills", mcp: "settings:mcp", plugins: "settings:plugins", general: "settings:general" };
const read = <T>(k: string, d: T): T => {
  try {
    const v = getMeta(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
};
const write = (k: string, v: unknown) => setMeta(k, JSON.stringify(v));

export const getPrompt = () => read<{ text: string; updatedAt: number }>(K.prompt, { text: "", updatedAt: 0 });
export const getSkills = () => read<Skill[]>(K.skills, []);
export const getMcp = () => read<McpServer[]>(K.mcp, []);
/** General: the harness New session preselects ("claude", "codex", …). */
export const getGeneral = () => read<{ defaultProvider: string }>(K.general, { defaultProvider: "claude" });
const getPluginLayer = () => read<Layer>(K.plugins, {});

const MASK = "********";
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ── what the agents get ───────────────────────────────────────────────────
function mcpSpec(s: McpServer) {
  return s.transport === "stdio"
    ? { type: "stdio", command: s.command, args: s.args, env: s.env, harnesses: s.harnesses }
    : { type: s.transport, url: s.url, headers: s.headers, harnesses: s.harnesses };
}

/** The message every agent holds: only enabled items. */
export function agentSettings() {
  const body = {
    basePrompt: getPrompt().text,
    skills: getSkills().filter((s) => s.enabled).map(({ name, description, body }) => ({ name, description, body })),
    mcpServers: Object.fromEntries(getMcp().filter((s) => s.enabled).map((s) => [s.name, mcpSpec(s)])),
  };
  const rev = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 12);
  return { t: "settings", rev, ...body };
}

let pushToAgents: (msg: unknown) => void = () => {};
let notifyBrowsers: (type: string, payload: unknown) => void = () => {};
/** agents.ts wires these up (it imports this module, not the other way round). */
export function wireSettings(push: (msg: unknown) => void, browsers: (type: string, payload: unknown) => void) {
  pushToAgents = push;
  notifyBrowsers = browsers;
}
function changed() {
  pushToAgents(agentSettings());
  notifyBrowsers("settings", {});
}

// ── what each machine already has (read-only) ─────────────────────────────
export interface HarnessContext {
  prompts: { path: string; chars: number; preview: string }[];
  skills: { name: string; description: string; path: string }[];
  mcpServers: { name: string; type: string; target: string }[];
}
const contexts = new Map<string, { at: number; harnesses: Record<string, HarnessContext> }>();
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");

/** { t: "context", harnesses: { claude: {...}, codex: {...} } } from an agent. */
export function agentContextMessage(machine: string, m: Record<string, unknown>): boolean {
  if (m.t !== "context") return false;
  const out: Record<string, HarnessContext> = {};
  const hs = m.harnesses && typeof m.harnesses === "object" ? (m.harnesses as Record<string, any>) : {};
  for (const [h, c] of Object.entries(hs).slice(0, 6)) {
    out[clip(h, 20)] = {
      prompts: (Array.isArray(c?.prompts) ? c.prompts : []).slice(0, 20).map((p: any) => ({ path: clip(p?.path, 300), chars: Number(p?.chars) || 0, preview: clip(p?.preview, 400) })),
      skills: (Array.isArray(c?.skills) ? c.skills : []).slice(0, 300).map((s: any) => ({ name: clip(s?.name, 80), description: clip(s?.description, 300), path: clip(s?.path, 300) })),
      mcpServers: (Array.isArray(c?.mcpServers) ? c.mcpServers : []).slice(0, 100).map((s: any) => ({ name: clip(s?.name, 80), type: clip(s?.type, 10), target: clip(s?.target, 200) })),
    };
  }
  contexts.set(machine, { at: Date.now(), harnesses: out });
  notifyBrowsers("settings", { machine });
  return true;
}

// ── plugins ───────────────────────────────────────────────────────────────
let onPluginsApplied: () => void = () => {};
/** index.ts: start whatever a save switched on (each starter is idempotent). */
export function setPluginsAppliedHandler(fn: () => void) {
  onPluginsApplied = fn;
}

/** Re-resolve every plugin into the live config: at boot (after the db) and after a save. */
export function applyPluginSettings() {
  config.pluginsOn = applyPlugins(config, process.env, getPluginLayer(), config.filePlugins);
  onPluginsApplied();
}

function pluginView() {
  const env = process.env, app = getPluginLayer(), file = config.filePlugins;
  const f = features() as Record<string, unknown>;
  return PLUGINS.map((p) => {
    const fields = p.fields.map((fd) => {
      const r = resolveField(fd, p.id, env, app, file);
      const secret = fd.type === "secret";
      const isSet = r.value !== "" && r.value !== undefined;
      return {
        key: fd.key, label: fd.label, type: fd.type, help: fd.help ?? "", placeholder: fd.placeholder ?? "", required: !!fd.required,
        value: secret ? (isSet ? MASK : "") : r.value,
        source: r.source, locked: r.source === "env", env: fd.env ?? null, default: secret ? "" : fd.default,
      };
    });
    const enabled = pluginEnabled(p, env, app, file);
    const missing = fields.filter((x) => x.required && (x.value === "" || x.value === undefined)).map((x) => x.label);
    const active = p.id === "sso" ? !!f.centralAuth : p.id === "dictation" ? !!f.stt : !!f[p.id];
    return { id: p.id, name: p.name, description: p.description, docs: p.docs, enabled, active, missing, fields };
  });
}

// ── API (/api/settings, behind the login) ─────────────────────────────────
export const settingsApi = new Hono();
const bad = (c: any, error: string) => c.json({ error }, 400);

function cleanMap(v: unknown, old: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(k)) continue;
    out[k] = x === MASK && k in old ? old[k] : String(x ?? "");
  }
  return out;
}
const masked = (m: Record<string, string>) => Object.fromEntries(Object.keys(m).map((k) => [k, MASK]));

settingsApi.get("/", (c) => {
  const machines = [...contexts.entries()].map(([id, x]) => ({ id, at: x.at, harnesses: x.harnesses }));
  return c.json({
    prompt: getPrompt(),
    skills: getSkills(),
    mcpServers: getMcp().map((s) => ({ ...s, env: masked(s.env), headers: masked(s.headers) })),
    plugins: pluginView(),
    general: getGeneral(),
    machines,
    rev: agentSettings().rev,
  });
});

settingsApi.put("/general", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { defaultProvider?: unknown };
  const p = String(b.defaultProvider ?? "");
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(p)) return bad(c, "defaultProvider: a harness id such as claude or codex");
  write(K.general, { ...getGeneral(), defaultProvider: p });
  notifyBrowsers("config", {});
  return c.json({ ok: true, general: getGeneral() });
});

settingsApi.put("/prompt", async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { text?: unknown };
  if (typeof b.text !== "string" || b.text.length > 100_000) return bad(c, "text: a string up to 100 000 characters");
  write(K.prompt, { text: b.text, updatedAt: Date.now() });
  changed();
  return c.json({ ok: true, prompt: getPrompt() });
});

function skillFrom(b: Record<string, unknown>, old?: Skill): Skill | string {
  const name = String(b.name ?? old?.name ?? "").trim();
  if (!NAME_RE.test(name)) return "name: lower-case letters, digits, - and _, up to 64";
  const description = String(b.description ?? old?.description ?? "").trim();
  if (!description || description.length > 1024) return "description: what the skill is for and when to use it (up to 1024 characters)";
  const body = String(b.body ?? old?.body ?? "");
  if (body.length > 200_000) return "body: up to 200 000 characters";
  return { id: old?.id ?? randomUUID(), name, description, body, enabled: typeof b.enabled === "boolean" ? b.enabled : old?.enabled ?? true, updatedAt: Date.now() };
}

settingsApi.post("/skills", async (c) => {
  const s = skillFrom((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
  if (typeof s === "string") return bad(c, s);
  const list = getSkills();
  if (list.some((x) => x.name === s.name)) return bad(c, `a skill named ${s.name} exists`);
  write(K.skills, [...list, s]);
  changed();
  return c.json({ ok: true, skill: s });
});
settingsApi.put("/skills/:id", async (c) => {
  const list = getSkills();
  const i = list.findIndex((x) => x.id === c.req.param("id"));
  if (i < 0) return c.json({ error: "not found" }, 404);
  const s = skillFrom((await c.req.json().catch(() => ({}))) as Record<string, unknown>, list[i]);
  if (typeof s === "string") return bad(c, s);
  if (list.some((x, j) => j !== i && x.name === s.name)) return bad(c, `a skill named ${s.name} exists`);
  list[i] = s;
  write(K.skills, list);
  changed();
  return c.json({ ok: true, skill: s });
});
settingsApi.delete("/skills/:id", (c) => {
  write(K.skills, getSkills().filter((x) => x.id !== c.req.param("id")));
  changed();
  return c.json({ ok: true });
});

function mcpFrom(b: Record<string, unknown>, old?: McpServer): McpServer | string {
  const name = String(b.name ?? old?.name ?? "").trim();
  if (!NAME_RE.test(name)) return "name: lower-case letters, digits, - and _, up to 64";
  const transport = String(b.transport ?? old?.transport ?? "stdio") as Transport;
  if (!["stdio", "http", "sse"].includes(transport)) return "transport: stdio, http or sse";
  const command = String(b.command ?? old?.command ?? "").trim();
  const url = String(b.url ?? old?.url ?? "").trim();
  if (transport === "stdio" && !command) return "command: the program to run";
  if (transport !== "stdio" && !/^https?:\/\//.test(url)) return "url: http(s)://…";
  const args = Array.isArray(b.args) ? b.args.map(String) : old?.args ?? [];
  const harnesses = Array.isArray(b.harnesses) ? b.harnesses.map(String).filter((h) => ["claude", "codex"].includes(h)) : old?.harnesses ?? [];
  return {
    id: old?.id ?? randomUUID(), name, transport, command, args, url, harnesses,
    env: "env" in b ? cleanMap(b.env, old?.env) : old?.env ?? {},
    headers: "headers" in b ? cleanMap(b.headers, old?.headers) : old?.headers ?? {},
    enabled: typeof b.enabled === "boolean" ? b.enabled : old?.enabled ?? true,
    updatedAt: Date.now(),
  };
}

settingsApi.post("/mcp", async (c) => {
  const s = mcpFrom((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
  if (typeof s === "string") return bad(c, s);
  const list = getMcp();
  if (list.some((x) => x.name === s.name)) return bad(c, `an MCP server named ${s.name} exists`);
  write(K.mcp, [...list, s]);
  changed();
  return c.json({ ok: true });
});
settingsApi.put("/mcp/:id", async (c) => {
  const list = getMcp();
  const i = list.findIndex((x) => x.id === c.req.param("id"));
  if (i < 0) return c.json({ error: "not found" }, 404);
  const s = mcpFrom((await c.req.json().catch(() => ({}))) as Record<string, unknown>, list[i]);
  if (typeof s === "string") return bad(c, s);
  if (list.some((x, j) => j !== i && x.name === s.name)) return bad(c, `an MCP server named ${s.name} exists`);
  list[i] = s;
  write(K.mcp, list);
  changed();
  return c.json({ ok: true });
});
settingsApi.delete("/mcp/:id", (c) => {
  write(K.mcp, getMcp().filter((x) => x.id !== c.req.param("id")));
  changed();
  return c.json({ ok: true });
});

/** { enabled?: boolean, values?: { key: value | null } }: null clears the app's value; a secret left as ******** is kept. */
settingsApi.put("/plugins/:id", async (c) => {
  const spec = PLUGINS.find((p) => p.id === c.req.param("id"));
  if (!spec) return c.json({ error: "no such plugin" }, 404);
  const b = (await c.req.json().catch(() => ({}))) as { enabled?: unknown; values?: Record<string, unknown> };
  const layer = getPluginLayer();
  const cur = { ...(layer[spec.id] ?? {}) };
  if (typeof b.enabled === "boolean") cur.enabled = b.enabled;
  for (const [k, v] of Object.entries(b.values ?? {})) {
    const f = spec.fields.find((x) => x.key === k);
    if (!f || (f.env && (process.env[f.env] ?? "") !== "")) continue; // unknown or locked by env
    if (f.type === "secret" && v === MASK) continue;
    if (v === null || v === "") delete cur[k];
    else if (f.type === "number") {
      const n = Number(v);
      if (!Number.isFinite(n)) return bad(c, `${f.label}: a number`);
      cur[k] = n;
    } else if (f.type === "json") {
      try {
        const o = typeof v === "string" ? JSON.parse(v) : v;
        if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error();
        cur[k] = o;
      } catch {
        return bad(c, `${f.label}: a JSON object`);
      }
    } else cur[k] = f.type === "boolean" ? !!v : String(v);
  }
  layer[spec.id] = cur;
  write(K.plugins, layer);
  applyPluginSettings();
  notifyBrowsers("config", {});
  return c.json({ ok: true, plugin: pluginView().find((p) => p.id === spec.id) });
});

// ── export / import (Settings → Export, Import) ───────────────────────────
// One JSON file with everything but secrets: MCP env/header values and secret
// plugin fields go out empty. Import merges by name (or replaces the lists);
// an empty value never overwrites a stored secret.
const FORMAT = "ai-home-settings";

settingsApi.get("/export", (c) => {
  const layer = getPluginLayer();
  const plugins: Record<string, Record<string, unknown>> = {};
  for (const p of PLUGINS) {
    const cur = layer[p.id];
    if (!cur) continue;
    const out: Record<string, unknown> = {};
    if (typeof cur.enabled === "boolean") out.enabled = cur.enabled;
    for (const f of p.fields) if (f.key in cur && f.type !== "secret") out[f.key] = cur[f.key];
    plugins[p.id] = out;
  }
  const blank = (m: Record<string, string>) => Object.fromEntries(Object.keys(m).map((k) => [k, ""]));
  const body = {
    format: FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    general: getGeneral(),
    basePrompt: getPrompt().text,
    skills: getSkills().map(({ name, description, body, enabled }) => ({ name, description, body, enabled })),
    mcpServers: getMcp().map(({ name, transport, command, args, url, harnesses, enabled, env, headers }) => ({ name, transport, command, args, url, harnesses, enabled, env: blank(env), headers: blank(headers) })),
    plugins,
  };
  c.header("content-disposition", `attachment; filename="ai-home-settings-${body.exportedAt.slice(0, 10)}.json"`);
  return c.json(body);
});

settingsApi.post("/import", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { data?: any; mode?: string } | null;
  const d = b?.data;
  if (!d || d.format !== FORMAT) return bad(c, `not an AI Home settings file (format "${FORMAT}")`);
  const replace = b?.mode === "replace";
  const done: string[] = [];
  if (typeof d.basePrompt === "string") {
    write(K.prompt, { text: d.basePrompt.slice(0, 100_000), updatedAt: Date.now() });
    done.push("base prompt");
  }
  if (typeof d.general?.defaultProvider === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(d.general.defaultProvider)) write(K.general, { ...getGeneral(), defaultProvider: d.general.defaultProvider });
  if (Array.isArray(d.skills)) {
    const list = replace ? [] : getSkills();
    let n = 0;
    for (const raw of d.skills) {
      const old = list.find((x) => x.name === raw?.name);
      const s = skillFrom(raw ?? {}, old);
      if (typeof s === "string") return bad(c, `skill ${raw?.name ?? "?"}: ${s}`);
      if (old) list[list.indexOf(old)] = s;
      else list.push(s);
      n++;
    }
    write(K.skills, list);
    done.push(`${n} skills`);
  }
  if (Array.isArray(d.mcpServers)) {
    const list = replace ? [] : getMcp();
    const prev = getMcp();
    let n = 0;
    for (const raw of d.mcpServers) {
      const was = prev.find((x) => x.name === raw?.name);
      // Empty values in the file are "keep what is stored".
      const keep = (m: unknown, old: Record<string, string> = {}) =>
        Object.fromEntries(Object.entries((m ?? {}) as Record<string, unknown>).map(([k, v]) => [k, v === "" && k in old ? MASK : v]));
      const s = mcpFrom({ ...raw, env: keep(raw?.env, was?.env), headers: keep(raw?.headers, was?.headers) }, was ? { ...was } : undefined);
      if (typeof s === "string") return bad(c, `MCP server ${raw?.name ?? "?"}: ${s}`);
      const i = list.findIndex((x) => x.name === s.name);
      if (i >= 0) list[i] = s;
      else list.push(s);
      n++;
    }
    write(K.mcp, list);
    done.push(`${n} MCP servers`);
  }
  if (d.plugins && typeof d.plugins === "object") {
    const layer = getPluginLayer();
    for (const p of PLUGINS) {
      const src = d.plugins[p.id];
      if (!src || typeof src !== "object") continue;
      const cur = replace ? {} : { ...(layer[p.id] ?? {}) };
      for (const k of Object.keys(layer[p.id] ?? {})) if (replace && p.fields.find((f) => f.key === k)?.type === "secret") cur[k] = layer[p.id][k]; // secrets survive a replace
      if (typeof src.enabled === "boolean") cur.enabled = src.enabled;
      for (const f of p.fields) if (f.type !== "secret" && f.key in src && src[f.key] !== "") cur[f.key] = src[f.key];
      layer[p.id] = cur;
    }
    write(K.plugins, layer);
    applyPluginSettings();
    done.push("plugins");
  }
  changed();
  notifyBrowsers("config", {});
  return c.json({ ok: true, imported: done });
});
