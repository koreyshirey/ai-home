// Claude Code through the Claude Agent SDK: the reference provider.
//
// Rules: unmodified SDK, the owner's Max
// login, never ANTHROPIC_API_KEY in the child's environment, never --bare.
// Its messages ARE the wire format (see ./index.mjs), so nothing is translated.
import { query } from "@anthropic-ai/claude-agent-sdk";

export const id = "claude";
export const label = "Claude";

export function available() {
  return true;
}

/**
 * The New session picker's Claude choices (aliases Claude Code resolves to the
 * current model). A running session lists the exact ones via supportedModels().
 */
export async function listModels() {
  return [
    { value: "opus", name: "Opus", resolved: null },
    { value: "sonnet", name: "Sonnet", resolved: null },
    { value: "haiku", name: "Haiku", resolved: null },
    { value: "fable", name: "Fable", resolved: null },
    { value: "opus[1m]", name: "Opus, 1M context", resolved: null },
  ];
}

/** Settings MCP servers as SDK McpServerConfig. Exported for tests. */
export function claudeMcp(servers = {}) {
  const out = {};
  for (const [name, s] of Object.entries(servers)) {
    if (s?.type === "stdio" && s.command) out[name] = { type: "stdio", command: s.command, args: s.args ?? [], env: s.env ?? {} };
    else if ((s?.type === "http" || s?.type === "sse") && s.url) out[name] = { type: s.type, url: s.url, headers: s.headers ?? {} };
  }
  return out;
}

/** @param {import("./index.mjs").OpenOpts} o */
export function open(o) {
  const options = {
    cwd: o.cwd,
    includePartialMessages: true,
    permissionMode: o.mode,
    canUseTool: o.canUseTool,
    env: Object.fromEntries(Object.entries(o.env).filter(([k]) => k !== "ANTHROPIC_API_KEY")),
    stderr: (line) => {
      if (line && !/^\s*$/.test(line)) o.log(`stderr: ${String(line).slice(0, 300)}`);
    },
  };
  // An app's session (agent/apps.mjs, docs/ARCHITECTURE.md "Apps"): only what the
  // app declares. No settings files (so no CLAUDE.md, hooks, user MCP servers
  // or permissions), its own prompt, its plugins' skills and nothing else,
  // its MCP servers only, its tools only.
  if (o.app) {
    const a = o.app;
    options.settingSources = [];
    options.settings = { autoMemoryEnabled: false };
    options.systemPrompt = a.systemPrompt;
    options.plugins = a.plugins.map((path) => ({ type: "local", path }));
    options.skills = a.skills;
    options.mcpServers = a.mcpServers;
    options.strictMcpConfig = true;
    options.tools = a.tools;
    options.allowedTools = a.allowedTools;
    options.permissionMode = "dontAsk";
  }
  // AI Home Settings: added on top of the machine's own setup (settingSources
  // untouched, so ~/.claude still loads). The prompt is recorded per session,
  // so a change reaches sessions started after it.
  else if (o.settings) {
    const st = o.settings;
    if (st.basePrompt) options.systemPrompt = { type: "preset", preset: "claude_code", append: st.basePrompt };
    if (st.pluginDir) options.plugins = [{ type: "local", path: st.pluginDir }];
    const mcp = claudeMcp(st.mcpServers);
    if (Object.keys(mcp).length) options.mcpServers = mcp;
  }
  if (o.model) options.model = o.model;
  if (o.isNew) options.sessionId = o.sessionId;
  else if (o.fork && o.resumeFrom) {
    options.resume = o.resumeFrom;
    options.forkSession = true;
    options.sessionId = o.sessionId;
  } else {
    options.resume = o.sessionId;
  }

  const q = query({ prompt: o.input, options });
  return {
    [Symbol.asyncIterator]: () => q[Symbol.asyncIterator](),
    interrupt: () => q.interrupt(),
    stopTask: (taskId) => q.stopTask(taskId),
    setMode: (mode) => q.setPermissionMode(mode),
    setModel: (model) => q.setModel(model || undefined),
    supportedModels: async () =>
      ((await q.supportedModels()) || []).map((x) => ({ value: x.value, name: x.displayName || x.value, resolved: x.resolvedModel || null })),
    close: () => q.close?.(),
  };
}
