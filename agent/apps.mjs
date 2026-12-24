// App sessions on the session host (docs/ARCHITECTURE.md "Apps").
//
// A session the hub starts for an app (a tool such as the trading desk) runs
// from ~/.aihome/apps/<app>/run with nothing of the owner's setup: no CLAUDE.md
// or AGENTS.md, no memory, no user skills, hooks or MCP servers. The app's
// manifest, ~/.aihome/apps/<app>/app.json (the deployment links it to the file in
// the app's own repo), declares everything the session gets:
//
//   {
//     "systemPrompt": "system.md",          // the whole base prompt (path, relative to app.json)
//     "plugins": ["plugin"],                 // Claude plugin dirs; their skills are the only skills
//     "mcpServers": { "trader": { "command": "python3", "args": [...], "env": {...} } },
//     "allowedTools": ["mcp__trader__*", "Read"],   // Claude: pre-allowed; nothing else is asked
//     "tools": ["Read", "Grep"],             // Claude: built-in tools available (default: none)
//     "codexApproval": "approve"             // Codex: MCP tool approval (unattended can't answer)
//   }
//
// "${manifestDir}" in an MCP server's command, args or env is the folder the
// manifest really lives in (links resolved), so it can point into its repo.
//
// Everything here is generic; no app is named.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, basename } from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function appsRoot(home = os.homedir()) {
  return process.env.AIHOME_APPS_DIR || join(home, ".aihome", "apps");
}

export function validApp(name) {
  return typeof name === "string" && NAME.test(name);
}

/** The run folder: its project slug is how the hub files the transcripts (server/apps.ts). */
export function runDir(app, home) {
  return join(appsRoot(home), app, "run");
}

/**
 * ~/.aihome/apps/<app>/src is a private clone of the app's repo (the deployment
 * setup-ai-home-agent.yml) that nobody edits: bring it to origin/main so a
 * manifest change applies on the next session without an agent deploy. A
 * failed refresh keeps the copy it has. Returns a note for the spawn summary.
 */
export function refreshSource(app, home) {
  const src = join(appsRoot(home), app, "src");
  if (!existsSync(join(src, ".git"))) return null;
  try {
    const git = (...a) => execFileSync("git", ["-C", src, ...a], { timeout: 20_000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).trim();
    git("fetch", "-q", "origin", "main");
    git("reset", "-q", "--hard", "FETCH_HEAD");
    return `src at ${git("rev-parse", "--short", "HEAD")}`;
  } catch (e) {
    return `src refresh failed, using the copy on disk: ${String(e.message).split("\n")[0].slice(0, 200)}`;
  }
}

function readManifest(app, home) {
  const file = join(appsRoot(home), app, "app.json");
  if (!existsSync(file)) throw new Error(`app ${app}: no manifest at ${file}`);
  const real = realpathSync(file);
  const m = JSON.parse(readFileSync(real, "utf8"));
  if (!m || typeof m !== "object") throw new Error(`app ${app}: manifest is not an object`);
  return { m, base: dirname(real) };
}

const rel = (base, p) => (isAbsolute(p) ? p : resolve(base, p));

function pluginName(dir) {
  try {
    const j = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"));
    if (j?.name) return String(j.name);
  } catch {}
  return basename(dir);
}

/** Skills a plugin dir carries, plugin-qualified: the explicit allow list. */
function pluginSkills(dir) {
  const out = [];
  const name = pluginName(dir);
  try {
    for (const e of readdirSync(join(dir, "skills"), { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(dir, "skills", e.name, "SKILL.md"))) out.push(`${name}:${e.name}`);
    }
  } catch {}
  return out;
}

const tomlStr = (s) => JSON.stringify(String(s));

/** A Codex home for the app: its own config (only its MCP servers) and AGENTS.md, the owner's login. */
function codexHome(app, spec, home) {
  const dir = join(appsRoot(home), app, "codex");
  mkdirSync(dir, { recursive: true });
  const lines = [`# Written by the AI Home agent for app ${app} (agent/apps.mjs). Do not edit.`];
  for (const [name, s] of Object.entries(spec.mcpServers)) {
    lines.push("", `[mcp_servers.${JSON.stringify(name)}]`);
    if (s.url) lines.push(`url = ${tomlStr(s.url)}`);
    else {
      lines.push(`command = ${tomlStr(s.command)}`);
      lines.push(`args = [${(s.args || []).map(tomlStr).join(", ")}]`);
      const env = Object.entries(s.env || {}).map(([k, v]) => `${JSON.stringify(k)} = ${tomlStr(v)}`);
      lines.push(`env = { ${env.join(", ")} }`);
    }
    lines.push(`default_tools_approval_mode = ${tomlStr(spec.codexApproval)}`);
  }
  writeFileSync(join(dir, "config.toml"), lines.join("\n") + "\n", { mode: 0o600 });
  writeFileSync(join(dir, "AGENTS.md"), spec.systemPrompt);
  // The login is the owner's: link it, so a refresh by either side is seen by both.
  const auth = join(dir, "auth.json");
  const main = join(process.env.CODEX_HOME || join(home, ".codex"), "auth.json");
  let linked = false;
  try {
    linked = lstatSync(auth).isSymbolicLink();
  } catch {}
  if (!linked && existsSync(main)) {
    try {
      unlinkSync(auth);
    } catch {}
    symlinkSync(main, auth);
  }
  return dir;
}

/**
 * How to run a session for `app`: cwd, env and the provider options.
 * Throws with a readable reason when the app can't run here.
 */
export function appSpawn(app, { home = os.homedir(), baseEnv = process.env } = {}) {
  if (!validApp(app)) throw new Error(`bad app name: ${app}`);
  const source = refreshSource(app, home);
  const { m, base } = readManifest(app, home);
  if (!m.systemPrompt) throw new Error(`app ${app}: manifest has no systemPrompt`);
  const systemPrompt = readFileSync(rel(base, m.systemPrompt), "utf8");
  const plugins = (Array.isArray(m.plugins) ? m.plugins : []).map((p) => rel(base, String(p)));
  for (const p of plugins) if (!existsSync(p)) throw new Error(`app ${app}: plugin dir ${p} is missing`);
  const sub = (v) => String(v).split("${manifestDir}").join(base);
  const mcpServers = {};
  for (const [name, s] of Object.entries(m.mcpServers || {})) {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !s || typeof s !== "object") continue;
    mcpServers[name] = s.url ? { type: "http", url: String(s.url) } : { type: "stdio", command: sub(s.command), args: (s.args || []).map(sub), env: Object.fromEntries(Object.entries(s.env || {}).map(([k, v]) => [k, sub(v)])) };
  }
  const spec = {
    app,
    systemPrompt,
    plugins,
    skills: plugins.flatMap(pluginSkills),
    mcpServers,
    allowedTools: (Array.isArray(m.allowedTools) ? m.allowedTools : []).map(String),
    tools: (Array.isArray(m.tools) ? m.tools : []).map(String),
    codexApproval: typeof m.codexApproval === "string" ? m.codexApproval : "prompt",
  };
  const cwd = runDir(app, home);
  mkdirSync(cwd, { recursive: true });
  // Nothing of the owner's session context: no workspace, no identity for the
  // owner's MCP servers (not loaded), no auto-memory.
  const env = { ...baseEnv, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", AIHOME_APP: app };
  for (const k of ["CLAUDE_WS", "AGENT_WS", "AIHOME_IDENTITY", ...(process.env.AIHOME_IDENTITY_VARS || "").split(",").map((x) => x.trim()).filter(Boolean), "ANTHROPIC_API_KEY"]) delete env[k];
  env.CODEX_HOME = codexHome(app, spec, home);
  // What the admin view shows for the session (no secrets: env values of MCP servers are dropped).
  const summary = {
    app,
    cwd,
    source,
    promptBytes: Buffer.byteLength(systemPrompt),
    promptHead: systemPrompt.slice(0, 400),
    plugins,
    skills: spec.skills,
    mcpServers: Object.fromEntries(Object.entries(mcpServers).map(([k, s]) => [k, s.url ? { url: s.url } : { command: s.command, args: s.args, env: Object.keys(s.env || {}) }])),
    allowedTools: spec.allowedTools,
    tools: spec.tools,
    codexApproval: spec.codexApproval,
  };
  return { cwd, env, spec, summary };
}
