# AI Home

**Your Claude Code and Codex sessions, from any browser, on your own machines.**

You run coding agents on a workstation, a build server, a laptop. Their work is
scattered across terminals you can't reach from your phone, and a session you
closed last week is gone. AI Home puts every session from every machine in one
place: a searchable archive of everything your agents did, and a live chat
with the ones running now, from your desk or your couch.

![A session with its edits and the right pane](docs/images/session-pane.png)

**Why use it**

- **Pick up anywhere.** Start a session on the build server from your phone,
  answer its permission prompt from a laptop, read the result on the train.
- **Nothing gets lost.** Every session, including the ones you start in a
  terminal, is archived and searchable, with what it changed and committed.
- **One setup for every agent.** Write your base prompt, skills and MCP
  servers once; Claude and Codex sessions on every machine get them.
- **Know your limits.** See how much of each subscription is left, and what
  the same work would cost at API prices.
- **Fits your stack.** Plugins, off until you want them: tasks (Vikunja),
  deploys (Semaphore), git (commits, workspaces, ISL), dictation, SSO.
- **Yours.** Self-hosted, on your subscriptions and your machines. The hub
  never sees model credentials, and the archive stays on your hub.

![Usage across machines and models](docs/images/usage.png)

![Settings: one base prompt, skills and MCP servers for every harness](docs/images/settings.png)

<sub>Screenshots use made-up data (`scripts/demo/screenshots.sh`).</sub>

## Desktop and phone

- **Desktop:** any modern browser (Chrome, Edge, Firefox, Safari). A full
  layout with the session list, the chat and a right pane for files,
  artifacts, commits and a terminal; keyboard shortcuts throughout. Chrome
  and Edge can also install it as an app window.
- **Phone:** add it to your home screen (iPhone: Safari → Share → Add to Home
  Screen; Android: Chrome → Install app). It runs full-screen like a native
  app, with a layout made for one hand: swipe a session to archive it, attach
  photos from the camera, dictate (with the dictation plugin).
- **Notifications** on every device you turn them on for: a turn finished, a
  session is waiting on you (a permission prompt or a question), or a
  machine's login needs renewing. Tapping one opens that session. While AI
  Home is on screen anywhere, it stays quiet (the unread badges carry it). On iPhone they work from the home-screen
  app; everywhere they need HTTPS (or `localhost`).

<p>
  <img src="docs/images/phone-list.png" width="32%" alt="Sessions on a phone">
  <img src="docs/images/phone-session.png" width="32%" alt="A session on a phone">
  <img src="docs/images/phone-accounts.png" width="32%" alt="Signing machines in to Claude and Codex from a phone">
</p>

## How it works

You bring the subscription (Claude Pro/Max, a ChatGPT plan with Codex, or
both). A small agent on each machine runs the sessions under your own logins
and dials out to the hub; the hub keeps the archive and serves the app (it
installs as a PWA on your phone).

```mermaid
flowchart LR
  B["Browser / phone"] <-->|HTTPS| H["Hub<br/>archive · UI · settings"]
  A["Agent on each machine<br/>runs Claude Code / Codex"] -->|"WebSocket (dials out)"| H
```

## Quickstart (one server, about 5 minutes)

Needs Docker. This runs the hub and an agent side by side from the published
images (amd64 and arm64); sessions run in the agent's container.

```sh
mkdir ai-home && cd ai-home
curl -fsSLO https://raw.githubusercontent.com/koreyshirey/ai-home/main/deploy/docker-compose.yml
echo "AIHOME_AGENT_TOKEN=$(openssl rand -hex 32)" > .env
mkdir -p data && sudo chown 1000:1000 data
docker compose up -d
```

The hub listens on localhost by default. To make it reachable to another
device, set `AIHOME_BIND` to the server's specific LAN or VPN address and use
HTTPS; do not publish it on an internet-facing address.

1. Open <http://localhost:8893> and create your account with the setup code
   from `docker logs ai-home` (or set `AIHOME_ADMIN_USER` /
   `AIHOME_ADMIN_PASSWORD` in `.env` first). OpenID Connect sign-in is
   a plugin away ([SIGN-IN](docs/SIGN-IN.md#openid-connect-optional)).
2. **Settings → Accounts**: sign the `server` machine in to Claude, Codex, or
   both, and pick which one new sessions start with.
3. **New session**, type, go. Projects live in the agent's `~/projects`
   (clone into it from a session, or mount a host folder: see the compose
   file).

Want sessions to use your own laptop or workstation, its files and tools?
Run an agent there too ([INSTALL](docs/INSTALL.md#the-agent)); each machine
shows up on its own. For HTTPS and a real hostname, see
[INSTALL](docs/INSTALL.md#https-and-a-real-hostname).

## Docs

| | |
|---|---|
| [INSTALL](docs/INSTALL.md) | Hub, agent as a service, HTTPS, more machines, troubleshooting |
| [SIGN-IN](docs/SIGN-IN.md) | Signing in to AI Home; signing a machine in to Claude or Codex |
| [USING](docs/USING.md) | A tour of the app |
| [CONFIGURATION](docs/CONFIGURATION.md) · [PLUGINS](docs/PLUGINS.md) | Every setting, and the optional integrations |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | For developers: system and code map, extending, local dev |


## Security

AI Home is a single-owner service, not a multi-user or team host. Anyone who
can sign in has the same authority as the owner and can run commands on every
connected machine as that agent's user. Keep the hub on a private network
(LAN, Tailscale, WireGuard), use HTTPS and a passkey, and keep the agent token
secret. Transcripts hold whatever sessions read, so protect and back up the
hub's data directory.

## License

MIT ([LICENSE](LICENSE)).
