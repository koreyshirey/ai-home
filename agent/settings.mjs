// Settings from the hub (server/settings.ts): base prompt, skills, MCP servers
// applied to every session this agent hosts, whatever the harness. Per
// session only: nothing here writes ~/.claude or ~/.codex.
//
//   hub → { t: "settings", rev, basePrompt, skills: [{name, description, body}],
//           mcpServers: { name: {type: "stdio", command, args, env, harnesses}
//                               | {type: "http"|"sse", url, headers, harnesses} } }
//   agent → { t: "context", harnesses: { claude: {...}, codex: {...} } }
//           what the machine's own setup already gives sessions (read-only in
//           Settings). Names and targets only: never env or header values.
//
// Skills are written as SKILL.md files inside a generated Claude plugin
// (<state>/settings-plugin), which Claude loads as a local plugin and Codex
// is pointed at from its instructions. Sessions started after a change get it.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

const HOME = os.homedir();
const STATE = join(HOME, ".local", "state", "ai-home");
const FILE = join(STATE, "settings.json");
export const PLUGIN_DIR = join(STATE, "settings-plugin");
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const EMPTY = { rev: "", basePrompt: "", skills: [], mcpServers: {} };
let current = load();

function load() {
  try {
    return { ...EMPTY, ...JSON.parse(readFileSync(FILE, "utf8")) };
  } catch {
    return { ...EMPTY };
  }
}

/** A hub "settings" message: keep it, persist it, write the skills. Returns true when it changed. */
export function applySettings(m, { stateDir = STATE, pluginDir = PLUGIN_DIR } = {}) {
  const next = {
    rev: String(m.rev ?? ""),
    basePrompt: typeof m.basePrompt === "string" ? m.basePrompt : "",
    skills: (Array.isArray(m.skills) ? m.skills : []).filter((s) => NAME_RE.test(String(s?.name ?? ""))),
    mcpServers: m.mcpServers && typeof m.mcpServers === "object" ? m.mcpServers : {},
  };
  const same = next.rev && next.rev === current.rev && existsSync(pluginDir);
  current = next;
  if (same) return false;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "settings.json.tmp"), JSON.stringify(next), { mode: 0o600 }); // MCP env may hold secrets
  renameSync(join(stateDir, "settings.json.tmp"), join(stateDir, "settings.json"));
  writeSkills(next.skills, pluginDir);
  return true;
}

/** Frontmatter + body, the SKILL.md shape both Claude and Codex read. */
export function skillMarkdown(s) {
  const q = (v) => JSON.stringify(String(v ?? "").replace(/\s+/g, " ").trim());
  return `---\nname: ${s.name}\ndescription: ${q(s.description)}\n---\n\n${String(s.body ?? "").trim()}\n`;
}

/** The generated plugin: .claude-plugin/plugin.json + skills/<name>/SKILL.md; stale skills removed. */
export function writeSkills(skills, dir = PLUGIN_DIR) {
  const tmp = `${dir}.tmp`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, ".claude-plugin"), { recursive: true });
  writeFileSync(join(tmp, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "ai-home-settings", description: "Skills from AI Home Settings", version: "1.0.0" }, null, 2));
  for (const s of skills) {
    mkdirSync(join(tmp, "skills", s.name), { recursive: true });
    writeFileSync(join(tmp, "skills", s.name, "SKILL.md"), skillMarkdown(s));
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
}

/** What a session of `harness` gets now; null pieces are left out by the provider. */
export function sessionSettings(harness, dir = PLUGIN_DIR) {
  const mcp = Object.fromEntries(
    Object.entries(current.mcpServers).filter(([, s]) => !s?.harnesses?.length || s.harnesses.includes(harness)),
  );
  return {
    basePrompt: current.basePrompt.trim(),
    skills: current.skills.map((s) => ({ name: s.name, description: s.description, path: join(dir, "skills", s.name, "SKILL.md") })),
    pluginDir: current.skills.length ? dir : null,
    mcpServers: mcp,
  };
}

/** For Codex (no plugin loader): an instructions section listing each skill and its file. */
export function skillsIndex(skills) {
  if (!skills.length) return "";
  return [
    "## Skills",
    "Each skill below is a set of instructions in a file. When a task matches a skill's description, read that file first and follow it.",
    ...skills.map((s) => `- ${s.name}: ${s.description} (read ${s.path})`),
  ].join("\n");
}

// ── what the machine already provides ─────────────────────────────────────
function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split("\n")) {
    const kv = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

function skillsIn(dir) {
  const out = [];
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names.slice(0, 300)) {
    const f = join(dir, n, "SKILL.md");
    try {
      if (!statSync(f).isFile()) continue;
      const fm = frontmatter(readFileSync(f, "utf8").slice(0, 4000));
      out.push({ name: (fm.name || n).slice(0, 80), description: (fm.description || "").slice(0, 300), path: f });
    } catch {}
  }
  return out;
}

function promptFile(path) {
  try {
    const t = readFileSync(path, "utf8");
    return [{ path, chars: t.length, preview: t.slice(0, 400) }];
  } catch {
    return [];
  }
}

const target = (s) =>
  s?.url ? String(s.url).replace(/^(https?:\/\/[^/?#]+[^?#]*).*/, "$1").slice(0, 200) : [String(s?.command ?? "").split("/").pop(), ...(Array.isArray(s?.args) ? s.args : [])].join(" ").slice(0, 200);

/** Minimal TOML read of [mcp_servers.<name>] tables: command / args / url only. */
export function codexMcpServers(toml) {
  const out = [];
  let cur = null;
  for (const raw of String(toml).split("\n")) {
    const line = raw.trim();
    const h = /^\[mcp_servers\.("?)([^\]".]+)\1\]$/.exec(line);
    if (h) {
      cur = { name: h[2], type: "stdio", command: "", args: [], url: "" };
      out.push(cur);
      continue;
    }
    if (line.startsWith("[")) {
      cur = null;
      continue;
    }
    if (!cur) continue;
    const kv = /^(command|url|args)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    try {
      const v = JSON.parse(kv[2].replace(/'/g, '"'));
      if (kv[1] === "args" && Array.isArray(v)) cur.args = v.map(String);
      else if (kv[1] === "url") (cur.url = String(v)), (cur.type = "http");
      else cur.command = String(v);
    } catch {}
  }
  return out.map((s) => ({ name: s.name, type: s.type, target: target(s) }));
}

/** The "context" report: each harness's own instruction files, skills and MCP servers. */
export function readContext({ home = HOME, claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), codexHome = process.env.CODEX_HOME || join(home, ".codex") } = {}) {
  let claudeMcp = [];
  try {
    const j = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    claudeMcp = Object.entries(j.mcpServers ?? {}).map(([name, s]) => ({ name, type: s?.type ?? (s?.url ? "http" : "stdio"), target: target(s) }));
  } catch {}
  let codexMcp = [];
  try {
    codexMcp = codexMcpServers(readFileSync(join(codexHome, "config.toml"), "utf8"));
  } catch {}
  return {
    claude: { prompts: promptFile(join(claudeDir, "CLAUDE.md")), skills: skillsIn(join(claudeDir, "skills")), mcpServers: claudeMcp.slice(0, 100) },
    codex: { prompts: promptFile(join(codexHome, "AGENTS.md")), skills: skillsIn(join(codexHome, "skills")), mcpServers: codexMcp.slice(0, 100) },
  };
}
