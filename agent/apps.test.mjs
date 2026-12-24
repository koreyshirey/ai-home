// node --test agent/apps.test.mjs
// An app session gets exactly what its manifest declares, from its own
// folder, and nothing of the owner's session context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, lstatSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "aih-apps-agent-"));
process.env.AIHOME_APPS_DIR = join(HOME, ".aihome", "apps");
process.env.CODEX_HOME = join(HOME, ".codex");
mkdirSync(process.env.CODEX_HOME, { recursive: true });
writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "{}");
const { appSpawn, runDir, validApp } = await import("./apps.mjs");

// The app's own repo: prompt, a plugin with one skill, the manifest.
const repo = join(HOME, "repo", "ai");
mkdirSync(join(repo, "plugin", ".claude-plugin"), { recursive: true });
mkdirSync(join(repo, "plugin", "skills", "news"), { recursive: true });
writeFileSync(join(repo, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "desk" }));
writeFileSync(join(repo, "plugin", "skills", "news", "SKILL.md"), "---\nname: news\n---\n");
writeFileSync(join(repo, "system.md"), "You are the desk.");
writeFileSync(
  join(repo, "app.json"),
  JSON.stringify({
    systemPrompt: "system.md",
    plugins: ["plugin"],
    mcpServers: { trader: { command: "python3", args: ["-m", "trader.mcp_server"], env: { PYTHONPATH: "${manifestDir}/..", SECRET: "s" } } },
    allowedTools: ["mcp__trader__*"],
    codexApproval: "approve",
  }),
);
mkdirSync(join(process.env.AIHOME_APPS_DIR, "demo"), { recursive: true });
symlinkSync(join(repo, "app.json"), join(process.env.AIHOME_APPS_DIR, "demo", "app.json"));

test("names", () => {
  assert.equal(validApp("trader-aihome"), true);
  assert.equal(validApp("../x"), false);
  assert.equal(validApp("A"), false);
});

test("spawn: only what the manifest declares", () => {
  const r = appSpawn("demo", { home: HOME, baseEnv: { PATH: "/bin", CLAUDE_WS: "w", AIHOME_IDENTITY: "unattended", ANTHROPIC_API_KEY: "k" } });
  assert.equal(r.cwd, runDir("demo", HOME));
  assert.ok(r.cwd.endsWith("/.aihome/apps/demo/run"));
  assert.ok(existsSync(r.cwd));
  assert.equal(r.spec.systemPrompt, "You are the desk.");
  assert.deepEqual(r.spec.skills, ["desk:news"]);
  assert.deepEqual(r.spec.plugins, [join(repo, "plugin")]);
  assert.deepEqual(Object.keys(r.spec.mcpServers), ["trader"]);
  assert.deepEqual(r.spec.tools, []);
  assert.equal(r.spec.mcpServers.trader.env.PYTHONPATH, `${repo}/..`);
  assert.equal(r.env.CLAUDE_WS, undefined);
  assert.equal(r.env.AIHOME_IDENTITY, undefined);
  assert.equal(r.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(r.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  // Codex: its own home with only the app's server, the app's prompt, the owner's login linked.
  const toml = readFileSync(join(r.env.CODEX_HOME, "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\."trader"\]/);
  assert.match(toml, /default_tools_approval_mode = "approve"/);
  assert.doesNotMatch(toml, /infra/);
  assert.equal(readFileSync(join(r.env.CODEX_HOME, "AGENTS.md"), "utf8"), "You are the desk.");
  assert.ok(lstatSync(join(r.env.CODEX_HOME, "auth.json")).isSymbolicLink());
  // The admin summary names env keys, never values.
  assert.deepEqual(r.summary.mcpServers.trader.env, ["PYTHONPATH", "SECRET"]);
  assert.doesNotMatch(JSON.stringify(r.summary), /"s"/);
});

test("a private clone is brought to origin/main before the manifest is read", async () => {
  const { execFileSync } = await import("node:child_process");
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { stdio: "pipe", encoding: "utf8" }).trim();
  const origin = join(HOME, "origin");
  mkdirSync(join(origin, "ai"), { recursive: true });
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "ai", "system.md"), "v1");
  writeFileSync(join(origin, "ai", "app.json"), JSON.stringify({ systemPrompt: "system.md" }));
  git(origin, "add", ".");
  git(origin, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "v1");
  const dir = join(process.env.AIHOME_APPS_DIR, "cloned");
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["clone", "-q", origin, join(dir, "src")]);
  symlinkSync("src/ai/app.json", join(dir, "app.json"));
  writeFileSync(join(origin, "ai", "system.md"), "v2");
  git(origin, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "v2");
  const r = appSpawn("cloned", { home: HOME, baseEnv: {} });
  assert.equal(r.spec.systemPrompt, "v2");
  assert.match(r.summary.source, /^src at [0-9a-f]+$/);
});

test("no manifest: refuse, never fall back", () => {
  assert.throws(() => appSpawn("nope", { home: HOME }), /no manifest/);
});
