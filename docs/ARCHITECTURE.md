# Architecture

A short map for developers. The code is the reference: every module opens with
a comment saying what it owns. Start there.

## System

```mermaid
flowchart LR
  B["Browser / phone PWA<br/>src/ (React)"] <-->|"HTTPS + WebSocket /ws"| H
  subgraph H["Hub: server/ (Bun + Hono)"]
    API["REST /api/*"] --- DB[("SQLite + FTS5<br/>data dir")]
    API --- P["Plugins<br/>tasks · deploys · git · dictation · sso"]
  end
  A1["Agent: agent/ (Node)<br/>machine 1"] -->|"WebSocket /ws/agent<br/>(dials out, shared token)"| H
  A2["Agent<br/>machine N"] --> H
  A1 --- C["Claude Agent SDK"]
  A1 --- X["codex app-server"]
  A1 --- T["~/.claude/projects<br/>transcripts"]
```

- **Hub** stores and serves. It never runs a model and has no API key.
- **Agent** runs on each machine that hosts sessions. It ships transcripts,
  hosts sessions (one provider process each), relays terminals, files and
  tunnels, and reports usage and its git state. Nothing listens on the machine.
- **Browser** talks only to the hub.

## Code

```mermaid
flowchart TB
  subgraph agent["agent/"]
    AG["agent.mjs<br/>socket, transcript shipper, settings"] --> HO["host.mjs<br/>hosted sessions"]
    HO --> PR["providers/<br/>index (contract) · claude · codex"]
    AG --> MISC["claude-auth · term · tunnel · usage · apps"]
  end
  subgraph server["server/"]
    IX["index.ts<br/>routes, auth, boot"] --> AGS["agents.ts<br/>agent protocol"]
    AGS --> ING["ingest.ts → transcript.ts<br/>raw copy → index rows"]
    AGS --> HS["hosted.ts<br/>live sessions"]
    IX --> APIT["api.ts<br/>sessions, search, files"]
    IX --> ST["settings.ts + pluginSpecs.ts<br/>prompt, skills, MCP, plugins"]
    ING --> DBT["db.ts"]
  end
  subgraph src["src/"]
    APP["App.tsx"] --> NAV["Nav · SessionView · Inspector"]
    APP --> PG["pages: Settings · Usage · Gallery<br/>Commits · Tasks · Deploys"]
    APP --> CFG["config.ts<br/>features from /api/me"]
  end
  agent <-->|"JSON frames"| AGS
  src <-->|"/api + /ws"| IX
```

| Area | Where |
|---|---|
| Transcript → archive | `agent/agent.mjs` (ship by byte offset) → `server/ingest.ts` → `server/transcript.ts` |
| Live chat | `src/SessionView.tsx` → `server/api.ts` → `server/hosted.ts` → `agent/host.mjs` → `agent/providers/*` |
| Wire format | Claude Agent SDK message shapes; other providers translate into them (`agent/providers/index.mjs`) |
| Settings for every harness | `server/settings.ts` sends `{t:"settings"}`; the agent applies it per session in the providers |
| Plugins | `server/pluginSpecs.ts` (fields), `features()` in `server/config.ts`, gated routes in `server/index.ts` |
| Config | `server/config.ts` (env + `config.json`), browser copy in `src/config.ts` |
| Auth | `server/auth.ts` (password), `server/passkeys.ts`, `server/centralAuth.ts` (sso plugin), `server/serviceAuth.ts` (apps) |

## Apps

Another tool (a bot, a scheduler) can drive its own sessions with a service
token from the sso plugin's auth service. Its sessions live in a separate
store, never in your list, and run on the machine with only what its
`app.json` manifest declares. Code: `server/serviceAuth.ts`, `server/apps.ts`,
`agent/apps.mjs`; you inspect them at `/admin/apps`.

## Extending

- **A plugin**: [PLUGINS.md](PLUGINS.md#writing-a-plugin).
- **A harness** (a new model CLI): implement the contract in
  `agent/providers/index.mjs`, translate to SDK message shapes, apply
  Settings, advertise `provider:<id>`. Codex is the worked example
  ([PROVIDERS.md](PROVIDERS.md)).
- **A setting**: a key in `server/config.ts` with a generic default, then a
  row in [CONFIGURATION.md](CONFIGURATION.md). Nothing about one deployment
  goes in code.

## Develop

```sh
bun install && (cd agent && npm install)
AIHOME_DATA_DIR=./data AIHOME_AGENT_TOKEN=dev bun run dev:api   # hub on :8893
bun run dev:web                 # UI with hot reload, proxies /api and /ws to :8893
AIHOME_HUB_URL=ws://localhost:8893/ws/agent AIHOME_AGENT_TOKEN=dev node agent/agent.mjs
```

Releases: `.github/workflows/images.yml` runs the checks, then builds both
images for amd64 and arm64 and pushes them to `ghcr.io`: `:main` on every
push, `:1.2.3` / `:1.2` / `:latest` on a `v1.2.3` tag.

Checks: `bun run typecheck`, `bun test server/<file>.test.ts` (one file per
run), `cd agent && node --test`, `bun run build`.
`scripts/local-test.sh` runs a scratch hub plus agent end to end.

Gotchas the code can't show:

- React hooks go above any early return. One below passes `tsc` and the
  build, then blanks the page.
- The runtime image ships `server/`, `dist/` and `node_modules/` only. A
  `server/` import from outside `server/` needs a `COPY` line in the
  `Dockerfile`.
- Read plugin config at call time, never at import: a save in Settings
  changes it in place.
