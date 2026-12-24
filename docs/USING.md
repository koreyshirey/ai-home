# Using AI Home

A tour of the app once the hub is up and at least one machine is connected
([INSTALL.md](INSTALL.md)) and signed in to Claude or Codex
([SIGN-IN.md](SIGN-IN.md)).

## The sidebar

- **Machines.** Each connected machine, with a dot (green = online), its
  `login` link for Claude, and its active sessions underneath. **New
  session** under a machine starts one there.
- **Session rows** show the name, what the session is doing (working, asking
  you, idle) and how long ago it was active. Sessions waiting on you sort
  first.
- **Archive.** Everything else, newest first, with search at the top and
  filters (repo, effort, tag, machine). It folds away; the choice is
  remembered per device.
- **Footer links**: Artifacts, Commits, Usage, notifications on/off, **add
  passkey**, and pages for any optional integration you turned on.

On a phone the sidebar is the home screen; open a session and use ☰ to come
back.

## Starting a session

**New session** under a machine opens a sheet:

- **on**: the machine. It runs as the agent's user, starting in
  `~/projects` (the agent's `AIHOME_SESSION_CWD`). Name the project in your
  first message ("in ~/projects/shop, add a …").
- **mode**: how much the session may do without asking.
  - *Normal · asks*: every tool call that needs permission becomes a card
    for you to allow or deny.
  - *Accept edits*: file edits go through; other actions still ask.
  - *Plan · read-only*: the session researches and proposes a plan; you
    approve it before anything changes.
  - *Auto · approves*: no permission cards. With Claude, Claude Code's
    automatic approval decides; your own Claude Code hooks still apply. With
    Codex, it never asks but stays in its workspace-write sandbox.
- **model**: grouped by provider. *Claude · default* or a specific Claude
  model; *Codex · default* or a Codex model your plan allows. A session keeps
  its provider for life.
- **name** (optional): otherwise it is named from your first message.
- **own workspace** (git plugin, on machines that have a `ws` command on
  `PATH`): the session works in its own git worktrees so it cannot collide
  with another session.
- **First message**, with attachments (drop, paste or the attach buttons).

Send with **Cmd/Ctrl+Return** (or Shift+Return with a keyboard). On a phone,
Return is a newline and the Send button sends.

## Chatting

- Replies stream in as the model works; tool calls fold into compact rows you
  can expand.
- **Sending while it works** queues your message for the next turn. **■ Stop**
  interrupts the current turn; the stop-and-send button interrupts and sends
  what you typed at once.
- **Permission cards** appear when the session needs approval: **Allow**,
  **Allow always** (adds the suggested permission rule, when Claude offers
  one), or **Deny…** with a note for the model. Questions the model asks you
  (multiple choice) and plan approvals appear the same way. The session row
  shows *asking you* until you answer.
- **Model and mode** can be changed from the session header between turns.
- **Slash commands** from Claude Code (and your own) are offered as you
  type `/`.
- **Idle sessions** stop their process after 20 minutes
  (`AIHOME_IDLE_MINUTES`); the next message resumes it with full context.
- **Sessions from a terminal.** Claude Code sessions you run in a terminal on
  a connected machine show up too. While one is still open in the terminal
  it is read-only here; sending offers to fork a copy. Once it has exited,
  sending continues it in AI Home.
- **Fork** (session header) starts a new session from this conversation,
  on any online machine.
- **Archive** (session header, or swipe a row left on a phone) moves a
  session out of the active list. Nothing is deleted; sending a message
  brings it back.
- Click the title to **rename** a session. Tags and the effort label are in
  the session details (fold them open with Alt+H).

## Finding things

- **Search** (Cmd/Ctrl+K) is full-text over every message of every session:
  your words, the model's replies and tool output.
- Filter the archive by repo (the project folders a session worked in),
  effort, tag, task or machine. Hide a tag on one device to keep, say, automated
  sessions out of your list there.

## The right pane

Alt+I, or the pane button in a session, opens tabs for the current session:

- **Artifacts**: images, HTML, PDFs and documents the session made or opened,
  viewable in place.
- **Files**: browse the session's machine, starting at its project folder,
  and open files.
- **Commits**: Sapling's interactive smartlog for the session's repo when
  the optional ISL integration is on; otherwise a link to the Commits page.
- **Terminal**: a real login shell on the session's machine, in the
  session's folder. Several tabs are fine.
- **Info**: the session's ids, machine, paths and other details.

Web links open in the pane. Pages on private addresses and on your own hosts
(`ownHosts` in the config) can be shown live; other sites show in a reader
view fetched through the hub, with a button to open them in a new tab.

## Pages

- **Artifacts**: every artifact from every session, newest first.
- **Commits** (git plugin): commits across the bare repos the hub can read,
  linked to the sessions that made them.
- **Usage**: for each subscription signed in on any machine (Claude Pro/Max,
  ChatGPT), how much of each window is used (5-hour, weekly, per model),
  when it resets, and when it runs out at the current pace. Below: calls and
  tokens per day and per machine, and what the same work would cost at API
  prices. Days follow the hub's time zone (`AIHOME_TZ`).

## Notifications and the phone app

1. Open the app in your phone's browser and add it to the home screen
   (Safari: Share → Add to Home Screen; Chrome: Install app). On iPhone,
   notifications only work from the home-screen app.
2. Tap the notifications toggle in the sidebar footer and allow.
3. You get a notification when a turn finishes or a session waits on you, and
   when a machine's Claude login breaks. Each device subscribes separately.

Push needs HTTPS (or `localhost`).

## Keyboard shortcuts

Press **?** for this list in the app.

| Keys | Does |
|---|---|
| Cmd/Ctrl+K | Search every session |
| Alt+↑ / Alt+↓ | Previous / next session in the list |
| Alt+N | Next session to review (asking you or an unread reply) |
| / | Focus the composer |
| Alt+H | Fold or unfold the session details |
| Alt+I | Open or close the right pane |
| Esc | Close the drawer, then the right pane; leave the composer |
| T / D | Tasks / Deploys (when those plugins are on) |
| , | Settings |
| ? | The shortcuts list |

Single keys (/, T, D, `,`, ?) work when you are not typing in a field.

## Settings

**Settings** (sidebar footer, or `,`) applies to every session AI Home hosts,
on every machine, in both Claude and Codex. Changes reach sessions started
after you save; running ones keep what they started with.

- **Accounts**: each machine's Claude and Codex sign-in, and the harness new
  sessions start with ([SIGN-IN.md](SIGN-IN.md)).
- **Base prompt**: instructions appended to each session's own.
- **Skills**: a name, a one-line description and a markdown body. Sessions
  see the name and description and read the body when it is relevant.
- **MCP servers**: tools for every session (stdio command, or an http/sse
  URL), for both harnesses or just one. Env and header values are stored on
  the hub and shown masked.
- **Plugins**: switch integrations on and fill them in ([PLUGINS.md](PLUGINS.md)).
- **On each machine**: read-only, what each machine's own `~/.claude` and
  `~/.codex` already give sessions (instruction files, skills, MCP servers).
  Those keep working; Settings adds to them and never edits those folders.

Sessions you start in a terminal are not touched by Settings.

**Export** downloads every setting as one JSON file, with secrets left out (MCP
env and header values, plugin tokens). Keep it in a private repo, or share
it. **Import** loads one: items with the same name are replaced, everything
else stays, and stored secrets are kept.
