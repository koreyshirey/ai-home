# Model providers

AI Home hosts sessions from more than one model vendor. Claude Code is the
reference; Codex (OpenAI, through the ChatGPT login) is the second. 

## Shape

- `agent/providers/index.mjs` is the contract (header comment). The host
  (`agent/host.mjs`) owns the session: queue, state, idle stop, permission
  round-trips, workspaces. A provider owns one model process.
- **Wire format = Claude Agent SDK message shapes.** Claude passes through;
  every other provider translates into them. The hub, archive, search, usage
  and UI therefore need no per-vendor code.
- **Model values carry the provider:** `codex:gpt-…`, `codex:default`; Claude's
  stay bare (`opus`). A session keeps its provider for life (setModel across
  providers is refused); the picker lists only its own provider's models.
- The agent advertises `provider:<id>` caps in `hello`; the hub exposes
  `machine.providers`; New session offers `<id>:default`.

## Codex (`agent/providers/codex.mjs`)

- Runs `codex app-server` (JSON-RPC over stdio), not `codex exec`, so approvals
  round-trip to the browser as permission cards.
- Hub session id → Codex thread id in `~/.local/state/ai-home/codex-threads.json`.
- Writes a Claude-shaped transcript (`entrypoint: "codex"`) into
  `~/.claude/projects/<slug>/<id>.jsonl`, so the existing shipper archives it.
- Modes: default = on-request + workspace-write sandbox (network off); plan =
  read-only; auto = never ask, still workspace-write (never danger-full-access).
- Instructions: Settings' base prompt and skills index (plus an optional
  `AIHOME_CODEX_INSTRUCTIONS` file) as `developerInstructions`.
- Verified against the 0.175.0 protocol schema and a fake app-server
  (`node --test agent/providers/codex.test.mjs`); unverified until a real
  login: the header lists every guess.
- Usage prices Codex calls at OpenAI's rates and shows the ChatGPT plan's
  limits (`docs/USAGE.md`).

## What a new provider must do

- Translate its events into SDK message shapes (above).
- Round-trip approvals as permission requests, so they show as cards.
- Write a Claude-shaped transcript under `~/.claude/projects` so the shipper
  archives it (Codex is the example).
- Apply Settings per session: base prompt, skills, the MCP servers whose
  `harnesses` include it (the `settings` object the host passes in).
- Never rely on client-side hooks for safety: anything that must hold for
  every harness belongs in a server-side guard (an MCP server's own checks, a
  deploy queue), not in one CLI's hook config.
