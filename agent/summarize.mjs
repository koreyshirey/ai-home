// One Haiku call on this machine's Max login, for the hub's retention job:
// a one-paragraph archival summary of a session about to be pruned
// (the hub has no API key). No tools, one turn, nothing on disk.
import os from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";

const env = { ...process.env };
delete env.ANTHROPIC_API_KEY; // the Max login, never a key

export async function summarize(text, { model = "haiku", log = () => {} } = {}) {
  const prompt =
    "Write a one-paragraph archival summary of the Claude Code session below: what it was about, what was decided, and what it produced (files, commits, deployments). Plain prose, no headings, no lists, no preamble, at most 120 words. Past tense.\n\n" +
    "<session>\n" +
    text +
    "\n</session>";
  let out = "";
  const q = query({ prompt, options: { model, maxTurns: 1, tools: [], allowedTools: [], permissionMode: "default", cwd: os.tmpdir(), env, stderr: (l) => l && !/^\s*$/.test(l) && log(`summarize stderr: ${String(l).slice(0, 200)}`) } });
  for await (const m of q) {
    if (m.type === "assistant") for (const b of m.message?.content ?? []) if (b.type === "text") out += b.text;
    if (m.type === "result") {
      if (m.subtype !== "success" && !out) throw new Error(`summary ended: ${m.subtype}`);
      break;
    }
  }
  const s = out.trim();
  if (!s) throw new Error("empty summary");
  return s;
}
