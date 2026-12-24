# Configuration

AI Home is configured in three places:

| Where | What goes there |
|---|---|
| Hub environment (`AIHOME_*`, e.g. in `deploy/docker-compose.yml`) | Secrets, ports, hostnames, URLs |
| Hub config file (JSON, `AIHOME_CONFIG`, default `<data dir>/config.json`) | Your names, folder layout, effort labels, the optional integrations |
| Agent environment (`~/.config/ai-home/agent.env`) | The hub URL, the token, per-machine settings |

For a setting that exists in both, **the environment wins** over the file.
Everything is optional except `AIHOME_AGENT_TOKEN` (hub and agents) and
`AIHOME_HUB_URL` (agents). With no config file the hub runs with the defaults
below and every optional integration off. Restart the hub after changing
either; a file that does not parse is logged (`[config] …; running with
defaults`) and ignored.

[`config.example.json`](../config.example.json) has every file key.

## Hub: core

| Env | File key | Default | Meaning |
|---|---|---|---|
| `AIHOME_AGENT_TOKEN` | | *(empty)* | Shared secret every agent presents on `/ws/agent`. Empty = no agent can connect. Make one with `openssl rand -hex 32`. |
| `AIHOME_ADMIN_USER`, `AIHOME_ADMIN_PASSWORD` (or `AIHOME_ADMIN_PASSWORD_FILE`), `AIHOME_ADMIN_NAME` | | *(empty)* | Create the account at first start instead of the setup page. |
| `AIHOME_SETUP_CODE` | | random, in the log | The first-run setup code. Leave unset: the hub makes one and prints it. |
| `AIHOME_PORT` | | `8893` | Port the hub listens on. |
| `AIHOME_DATA_DIR` | | `/appdata` | Accounts, passkeys, the SQLite archive, transcripts, push keys. Back it up. |
| `AIHOME_CONFIG` | | `<data dir>/config.json` | The config file. If you set this and the file is missing, the hub logs it. |
| `AIHOME_RP_ID` | `rpId` | `localhost` | The hostname in the browser's address bar. Passkeys are bound to it. |
| `AIHOME_ORIGIN` | `origin` | `https://<rpId>`, or `http://localhost:<port>` on localhost | The exact URL browsers use. Set it when there is a port or plain http. |
| `AIHOME_TZ` (or `TZ`) | `timeZone` | `UTC` | Day boundaries on the Usage page, dates in summaries and briefs; the app shows times in it. An IANA name like `America/New_York`. |
| `AIHOME_GIT_DIR` | | `/git` | A folder of bare git repos, read-only, for the Commits page. Optional. |
| `AIHOME_SESSION_DAYS` | | `90` | How long a sign-in lasts on a device. |
| `AIHOME_RETENTION_DAYS` | | `365` | Transcript bodies are pruned this many days after a session's last activity; the session row and a summary stay. |
| `AIHOME_APP_RETENTION_DAYS` | | `365` | The same for app sessions ([ARCHITECTURE.md](ARCHITECTURE.md#apps)). |
| `AIHOME_BACKFILL_ACTIVE_DAYS` | | `7` | When an agent first uploads existing sessions, those idle longer than this land in the archive instead of the active list. |
| `AIHOME_AGENT_TIMEOUT_MS` | | `45000` | How long an agent may be silent before its machine shows offline. |

## Hub: who and where

| Env | File key | Default | Meaning |
|---|---|---|---|
| | `owner` | first account's display name | How AI Home names you in text it writes into sessions ("From Sam: …") and in the UI. |
| | `defaultMachine` | first machine online | Machine preselected for new sessions and other hub-started sessions. |
| `AIHOME_PROJECTS_DIR` | `projectsDir` | `projects` | The folder under `$HOME` where sessions start; each subfolder is a "repo" in filters and stats. Keep it equal to the agents' `AIHOME_SESSION_CWD`. |
| | `pathRepos` | `{}` | Other folders under `$HOME` that count as a repo when a session touches them: `{"notes": "notes"}`. |
| | `metaRepos` | `[]` | Repos that never become a session's main repo (notes, dotfiles), so a session that also edits your notes is still filed under its project. |
| | `ownHosts` | `[]` | Host names (or suffixes) that are yours: the right pane shows those pages live instead of in the reader. Private addresses (10.x, 192.168.x, localhost) always count. |

## Hub: efforts (optional)

An *effort* is a label that groups sessions across repos ("Online shop"
covering `shop` and `shop-api`). You can always set one by hand on a session;
these maps set defaults.

| File key | Default | Meaning |
|---|---|---|
| `repoEfforts` | `{}` | `{"<repo>": "<effort>"}`: a session whose main repo is listed gets that effort. |
| `labelEfforts` | `{}` | Tasks integration: task labels `veans:<slug>` whose slug is not simply the effort name in lower-case-with-dashes. |
| `effortSkills` | `{}` | `{"<effort>": "/<skill>"}`: the skill a task brief tells the session to load first. |
| `areaSkills` | `{}` | The same, keyed by a task's area label. |

## Hub: plugins

The optional integrations (tasks, deploys, git, dictation, central sign-in)
are plugins: switch them on and fill them in under **Settings → Plugins**, or
in the config file's `plugins` section, or with environment variables. Every
field, its env variable and default: [PLUGINS.md](PLUGINS.md).

```json
"plugins": {
  "git": { "enabled": true, "islHost": "isl.example.com" },
  "dictation": { "enabled": true, "host": "127.0.0.1", "port": 10300 }
}
```

## Hub: apps



Other tools can drive their own sessions through a central sign-in service
token, stored and listed apart from yours ([ARCHITECTURE.md](ARCHITECTURE.md#apps)).

| Env | Default | Meaning |
|---|---|---|
| `AIHOME_APP_ADOPT` | *(empty)* | One-time migration: `<app>=<session name prefix>` moves matching older sessions into that app's store. |

## Agent

| Env | Default | Meaning |
|---|---|---|
| `AIHOME_HUB_URL` | *(required)* | The hub's agent socket: `ws://localhost:8893/ws/agent`, or `wss://ai.example.com/ws/agent` behind HTTPS. |
| `AIHOME_AGENT_TOKEN` | *(required)* | Same value as the hub's. |
| `AIHOME_AGENT_TOKEN_FILE` | | Read the token from this file instead. |
| `AIHOME_MACHINE` | short hostname | The machine's name in the app (lower-case letters, digits, dashes). |
| `AIHOME_SESSION_CWD` | `~/projects` | Where hosted sessions start. Match the hub's `projectsDir`. |
| `AIHOME_IDLE_MINUTES` | `20` | Stop an idle session's process after this long; the next message resumes it. |
| `AIHOME_EXTRA_REPOS` | *(empty)* | More git folders whose status the machine reports, `name=path,…`; a relative path is under `$HOME`. |
| `AIHOME_IDENTITY_VARS` | *(empty)* | Extra variable names set to `unattended` in sessions the task queue starts (on top of `AIHOME_IDENTITY`), so your own tools can treat them more strictly. |
| `AIHOME_APPS_DIR` | `~/.aihome/apps` | Where app sessions keep their manifests and private working folders ([ARCHITECTURE.md](ARCHITECTURE.md#apps)). |
| `AIHOME_ISL_PORT` | `3011` | Local port for Sapling ISL. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's folder: where transcripts are read from and the login lives. |
| `CODEX_BIN` | the agent's bundled Codex, then `codex` on `PATH` | Which Codex binary to run. |
| `CODEX_HOME` | `~/.codex` | Codex's folder (login, config). |
| `AIHOME_CODEX_INSTRUCTIONS` | *(empty)* | A file whose text Codex sessions get as extra instructions (say, one `AGENTS.md` that all your tools read). Skipped when `CODEX_HOME/AGENTS.md` is the same file, since Codex already loads that itself. |

The agent never passes `ANTHROPIC_API_KEY` to Claude sessions: they always use
the machine's Claude subscription login ([SIGN-IN.md](SIGN-IN.md)).
