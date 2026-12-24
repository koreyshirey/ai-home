# AI Home

Self-hosted web app for Claude Code and Codex sessions: a hub (`server/`, Bun +
Hono, SQLite), a React PWA (`src/`) and a machine agent (`agent/`, Node).
Start with `docs/ARCHITECTURE.md`; each module opens with a comment saying
what it owns.

## Rules that bite

1. **React hooks above early returns.** One below passes `tsc` and the build,
   then blanks the page. Check UI changes in a browser at phone size too.
2. **The runtime image ships `server/`, `dist/`, `node_modules/`** (plus
   `src/schedulePolicy.ts`). A `server/` import from outside `server/` needs a
   `COPY` line in the `Dockerfile` (`.claude/rules/runtime-image.md`).
3. **Read plugin config at call time.** A save in Settings changes
   `config.vikunja`, `config.deploys`… in place; never copy them at import.
4. **Generic by default.** No person's names, hosts, paths, repos or
   conventions in code or docs. A new knob is a key in `server/config.ts` or a
   plugin field in `server/pluginSpecs.ts`, with a generic default, documented
   in `docs/CONFIGURATION.md` / `docs/PLUGINS.md` (tables there are generated
   from the specs).
5. **Settings reach every harness.** Base prompt, skills and MCP servers are
   applied per session by each provider in `agent/providers/`; a feature that
   only works for one harness says so.
6. **Restarting an agent ends the sessions it hosts.** If you are a session
   hosted by that agent, a restart kills you unless it is detached.

## Checks

`bun run typecheck` · `bun test server/<file>.test.ts` (one file per run) ·
`cd agent && node --test` · `bun run build` · `scripts/local-test.sh`
(scratch hub + agent) · `scripts/demo/screenshots.sh` (README images from
made-up data).
