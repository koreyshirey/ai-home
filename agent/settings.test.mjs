import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applySettings, sessionSettings, skillMarkdown, skillsIndex, readContext, codexMcpServers } from "./settings.mjs";
import { claudeMcp } from "./providers/claude.mjs";
import { codexMcpConfig, composeInstructions } from "./providers/codex.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "aihome-settings-"));

test("skills become a Claude plugin; removed ones disappear", () => {
  const d = tmp(), plugin = join(d, "plugin");
  applySettings({ rev: "a", basePrompt: "Be brief.", skills: [{ name: "notes", description: "Write: notes", body: "Do it." }, { name: "Bad Name", description: "x", body: "" }], mcpServers: {} }, { stateDir: d, pluginDir: plugin });
  assert.ok(existsSync(join(plugin, ".claude-plugin", "plugin.json")));
  const md = readFileSync(join(plugin, "skills", "notes", "SKILL.md"), "utf8");
  assert.match(md, /^---\nname: notes\ndescription: "Write: notes"\n---\n\nDo it.\n$/);
  assert.ok(!existsSync(join(plugin, "skills", "Bad Name")));
  applySettings({ rev: "b", skills: [], mcpServers: {} }, { stateDir: d, pluginDir: plugin });
  assert.ok(!existsSync(join(plugin, "skills", "notes")));
  assert.equal(sessionSettings("claude", plugin).pluginDir, null);
});

test("MCP servers filtered per harness and mapped per provider", () => {
  const d = tmp();
  applySettings({ rev: "c", basePrompt: " Hi ", skills: [{ name: "s", description: "d", body: "b" }], mcpServers: {
    db: { type: "stdio", command: "pg", args: ["x"], env: { P: "1" }, harnesses: [] },
    web: { type: "http", url: "https://mcp.example.com/mcp", headers: { A: "b" }, harnesses: ["codex"] },
  } }, { stateDir: d, pluginDir: join(d, "p") });
  const c = sessionSettings("claude", join(d, "p"));
  assert.equal(c.basePrompt, "Hi");
  assert.deepEqual(Object.keys(c.mcpServers), ["db"]);
  assert.deepEqual(claudeMcp(c.mcpServers), { db: { type: "stdio", command: "pg", args: ["x"], env: { P: "1" } } });
  const x = sessionSettings("codex", join(d, "p"));
  assert.deepEqual(codexMcpConfig(x.mcpServers), { db: { command: "pg", args: ["x"], env: { P: "1" } }, web: { url: "https://mcp.example.com/mcp", http_headers: { A: "b" } } });
  const dev = composeInstructions("# machine rules", x);
  assert.match(dev, /^# machine rules\n\nHi\n\n## Skills\n/);
  assert.match(dev, /- s: d \(read .*\/skills\/s\/SKILL\.md\)/);
  assert.equal(composeInstructions(null, { basePrompt: "", skills: [] }), null);
});

test("context: harness files, skills and MCP names, never secrets", () => {
  const home = tmp();
  mkdirSync(join(home, ".claude", "skills", "ship"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "Rules here");
  writeFileSync(join(home, ".claude", "skills", "ship", "SKILL.md"), skillMarkdown({ name: "ship", description: "Release", body: "b" }));
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { gh: { command: "/usr/bin/gh-mcp", args: ["serve"], env: { TOKEN: "secret" } } } }));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.fetch]\ncommand = "uvx"\nargs = ["mcp-fetch"]\nenv = { KEY = "secret" }\n\n[profile]\nx = 1\n');
  const c = readContext({ home, claudeDir: join(home, ".claude"), codexHome: join(home, ".codex") });
  assert.equal(c.claude.prompts[0].chars, 10);
  assert.deepEqual(c.claude.skills.map((s) => [s.name, s.description]), [["ship", "Release"]]);
  assert.deepEqual(c.claude.mcpServers, [{ name: "gh", type: "stdio", target: "gh-mcp serve" }]);
  assert.deepEqual(c.codex.mcpServers, [{ name: "fetch", type: "stdio", target: "uvx mcp-fetch" }]);
  assert.ok(!JSON.stringify(c).includes("secret"));
  assert.deepEqual(codexMcpServers('[mcp_servers."docs"]\nurl = "https://x.dev/mcp?k=1"'), [{ name: "docs", type: "http", target: "https://x.dev/mcp" }]);
  assert.equal(skillsIndex([]), "");
});
