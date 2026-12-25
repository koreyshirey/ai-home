# Installing AI Home

Two pieces: one **hub** (stores everything, serves the app) and one **agent**
per machine that should run sessions. The hub can live on a small server or
on the same machine as an agent. Agents dial out to the hub, so the machines
running sessions need no open port.

## Before you start

- **Keep it private.** Anyone who can sign in can run commands on every
  connected machine. Put the hub on your LAN or a VPN (Tailscale, WireGuard),
  never on a public address.
- **Make the agent token** once; the hub and every agent share it:

  ```sh
  openssl rand -hex 32
  ```

- **Pick a hostname.** Passkeys (Face ID / Touch ID sign-in) are bound to the
  hostname and need HTTPS, except on `localhost`. Password sign-in works
  either way. You can start on `localhost` and move later; passkeys made for
  one hostname do not work on another.

## One server (hub + agent)

```sh
mkdir ai-home && cd ai-home
curl -fsSLO https://raw.githubusercontent.com/koreyshirey/ai-home/main/deploy/docker-compose.yml
echo "AIHOME_AGENT_TOKEN=$(openssl rand -hex 32)" > .env
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d
```

The hub runs as UID/GID 1000 and stores its state in `./data`; keep that
directory owned by 1000:1000. The published Compose file binds to localhost by
default. If another device on your LAN or VPN needs access, set
`AIHOME_BIND=<that server's LAN or VPN address>` in `.env` and put HTTPS in
front of it. Do not bind the hub to `0.0.0.0` on an internet-reachable host.

This pulls two images from GitHub Container Registry (`ghcr.io`, amd64 and
arm64): the hub, and an agent with Node, git, Claude Code and Codex. Sessions
run inside the agent's container, in `~/projects` on the `agent-home` volume,
which also keeps the logins. Mount a host folder there if you want the files
outside Docker (see the compose file). Sign the machine in from
**Settings → Accounts**.

- **Pin a version:** `AIHOME_VERSION=1.0.0` in `.env` (default `latest`, the
  newest release; `main` is the newest build).
- **Update:** `docker compose pull && docker compose up -d`. A hub update keeps
  sessions running; an agent update ends the sessions it hosts.
- **Hub only** (agents on other machines): `docker compose up -d ai-home`.
- **Build from source:** in a checkout, `docker compose -f
  deploy/docker-compose.yml -f deploy/docker-compose.build.yml --env-file
  deploy/.env up -d --build`.

## The hub

### With Docker Compose (recommended)

Use the compose file from [One server](#one-server-hub--agent) and start only
the hub: `docker compose up -d ai-home`. Useful `.env` lines:

```sh
AIHOME_RP_ID=ai.example.com   # the hostname you open; see "HTTPS" below
AIHOME_TZ=Europe/Berlin
```

The hub keeps all data in `./data` (mounted at `/appdata`). The default bind is
`127.0.0.1:8893`; for a LAN/VPN reverse proxy, set `AIHOME_BIND` to the
specific address that proxy reaches. Keep `data/` owned by UID/GID 1000.

Worked if `curl -s localhost:8893/api/me` prints `{"error":"unauthorized","setup":true,…}`.
`agents DISABLED` in `docker logs ai-home` means the token did not reach the container.

### Without Docker

Needs [Bun](https://bun.sh) 1.x and git.

```sh
bun install
bun run build
mkdir -p ~/.local/share/ai-home
AIHOME_DATA_DIR=~/.local/share/ai-home AIHOME_AGENT_TOKEN=<the token> bun run server/index.ts
```

### First sign-in

Open the app and create your account with the setup code from `docker logs ai-home` (one account: you), then **add passkey**
at the bottom of the sidebar on each device. Details: [SIGN-IN.md](SIGN-IN.md).

### Configure it

Base prompt, skills, MCP servers and plugins (tasks, deploys, git, dictation,
SSO) are in **Settings** in the app. Names, folder layout and effort labels go
in `data/config.json` next to the compose file (start from
[`config.example.json`](../config.example.json); keys in
[CONFIGURATION.md](CONFIGURATION.md); restart after editing). The git plugin
needs bare repos mounted read-only at `/git` (`- /srv/git:/git:ro`).

## HTTPS and a real hostname

Put a reverse proxy with a certificate in front of the hub and set
`AIHOME_RP_ID` to the hostname. The proxy must pass WebSocket upgrades: the
app (`/ws/…`) and the agents (`/ws/agent`) both use them, and sessions can
stay connected for hours.

The hub decides cookie security from `X-Forwarded-Proto`, so forward it.

**Caddy:** `ai.example.com { reverse_proxy 127.0.0.1:8893 }`

**nginx:**

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name ai.example.com;
    ssl_certificate     /etc/ssl/ai.example.com/fullchain.pem;
    ssl_certificate_key /etc/ssl/ai.example.com/privkey.pem;

    client_max_body_size 50m;          # attachments

    location / {
        proxy_pass http://127.0.0.1:8893;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_buffering off;
    }
}

# in the http {} block:
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
```

If the URL has a port or is not `https://<AIHOME_RP_ID>`, also set
`AIHOME_ORIGIN` to the exact URL (e.g. `https://ai.example.com:8443`), or
passkeys fail with an origin mismatch.

Agents then use `AIHOME_HUB_URL=wss://ai.example.com/ws/agent`.

## The agent

Install it on every machine that should run sessions, as the user the
sessions should run as (not root).

### 1. Prerequisites

- Node.js 20 or newer and git.
- Build tools for `node-pty` (the terminal pane and the in-app Claude
  sign-in): on Debian/Ubuntu `sudo apt install build-essential python3`; on
  macOS the Xcode command line tools (`xcode-select --install`).
- A model CLI, signed in (see [SIGN-IN.md](SIGN-IN.md)):

  ```sh
  npm i -g @anthropic-ai/claude-code   # Claude
  npm i -g @openai/codex               # Codex (optional: the agent bundles one)
  ```

  The agent runs `claude` from a login shell for sign-in and status checks,
  so `claude --version` must work in a fresh terminal.

### 2. Get the code and install

```sh
git clone https://github.com/koreyshirey/ai-home.git ~/ai-home
cd ~/ai-home/agent && npm install --omit=dev
```

Only the `agent/` folder is used on these machines.

### 3. Configure

```sh
mkdir -p ~/.config/ai-home ~/projects
cp ~/ai-home/deploy/agent.env.example ~/.config/ai-home/agent.env
chmod 600 ~/.config/ai-home/agent.env
$EDITOR ~/.config/ai-home/agent.env
```

Set at least `AIHOME_HUB_URL` and `AIHOME_AGENT_TOKEN`. Sessions start in
`~/projects` by default (`AIHOME_SESSION_CWD`); if you use another folder, set
the hub's `projectsDir` to match so it can tell which project a session
worked in.

### 4. Try it in the foreground

```sh
cd ~/ai-home/agent
set -a; . ~/.config/ai-home/agent.env; set +a
node agent.mjs
```

**Worked if** you see `connecting to … as <machine>` then
`connected; hub holds …`, and the machine appears in the sidebar with a green
dot. Any Claude Code sessions already on this machine start appearing in the
archive as the agent ships them. Stop it with Ctrl-C.

### 5. Run the agent as a service

Linux (systemd user service):

```sh
mkdir -p ~/.config/systemd/user
cp ~/ai-home/deploy/ai-home-agent.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ai-home-agent
sudo loginctl enable-linger "$USER"     # keep running when you log out
journalctl --user -u ai-home-agent -f   # watch it connect
```

The unit assumes the repo is at `~/ai-home`; edit `WorkingDirectory` if not.
It starts the agent from a login shell so `claude`, `codex`, git and your
tools are on `PATH` the same way as in your terminal.

macOS: a LaunchAgent that runs the same command from a login shell, with
`RunAtLoad` and `KeepAlive`.

**Note:** restarting the agent ends the sessions it is hosting (their
history stays; the next message resumes them). Restart it between turns.

## More machines

Repeat [The agent](#the-agent) on each one with the same token and hub URL.
Each shows up under its own name (`AIHOME_MACHINE`, default the short
hostname). New sessions can start on any online machine, and **Fork** moves a
conversation onto another one.

## Updating

```sh
docker compose pull && docker compose up -d                                   # hub (and the server's agent)
cd ~/ai-home && git pull && cd agent && npm install --omit=dev \
  && systemctl --user restart ai-home-agent                                    # each agent on another machine
```

The hub migrates its database on start. Updating the hub does not end
sessions: agents reconnect on their own. Updating an agent does end the
sessions it hosts, so do it when they are idle.

## Backups

Back up the hub's data directory (`./data/`): the database (accounts,
index, settings, plugin secrets), raw transcripts, passkeys and push keys. Use
`sqlite3 ai-home.sqlite ".backup …"` or stop the hub first. Treat it as
sensitive. Transcript bodies are pruned after 365 days
(`AIHOME_RETENTION_DAYS`); each session's row and summary stay.

## Uninstall

```sh
systemctl --user disable --now ai-home-agent && rm ~/.config/systemd/user/ai-home-agent.service
docker compose down
rm -rf data     # deletes the archive
```

Your sessions in `~/.claude/projects` and `~/.codex` on each machine are
untouched.

## Troubleshooting

**The machine never shows up / shows offline.**
Check the agent log (`journalctl --user -u ai-home-agent -e`).
- `socket error: Unexpected server response: 401`: the token differs between
  hub and agent. Copy it again; no quotes or trailing spaces.
- `ECONNREFUSED` or a timeout: wrong `AIHOME_HUB_URL`, or the port/proxy is
  not reachable from this machine. `curl http://<hub>:8893/api/me` from the
  machine should answer.
- Behind a proxy: the proxy is not passing WebSocket upgrades on `/ws/`.
- `ai-home-agent: no AIHOME_AGENT_TOKEN / AIHOME_AGENT_TOKEN_FILE`: the env
  file did not load. Check `EnvironmentFile=` in the unit.

**Passkey sign-in fails** (`Unexpected origin`, `RP ID mismatch`, or the
browser offers no passkey). `AIHOME_RP_ID` must be the exact hostname in the
address bar and `AIHOME_ORIGIN` (or `https://<AIHOME_RP_ID>`) the exact
origin, including any port. Passkeys need HTTPS except on `localhost`. Use
the password meanwhile.

**Sessions fail with an authentication error** (`OAuth session expired`,
`Please run /login`, `Not logged in`). The machine's login lapsed. Tap
**Sign in on <machine>** under the error, or use **Settings → Accounts**
([SIGN-IN.md](SIGN-IN.md)).

**The Claude sign-in says `node-pty is unavailable`** (or the terminal pane
does not open). `node-pty` did not build: install the build tools and run
`npm install --omit=dev` in `agent/` again.

**New session offers no Codex models.** Sign the machine in to Codex
(**Settings → Accounts**); the model list refreshes when it finishes.

**The project a session worked in is not detected.** The hub's
`projectsDir` and the agent's `AIHOME_SESSION_CWD` disagree.
